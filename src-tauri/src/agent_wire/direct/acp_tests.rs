//! C3a step 5 (the first half): opening, sending, answering and interrupting the conversations of Gemini
//! and Grok. A fake child on a duplex pipe plays the agent; nothing real is started.
use super::acp::AcpOpen;
use super::super::acp_child::{Job, Launch, Started};
use super::super::agents::Switches;
use super::super::slots::{ChildSlot, SlotKey};
use super::super::tree_stop::fake::{Ends, FakeProcesses};
use super::super::Trial;
use super::*;
use crate::window_registry::WindowFragment;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

const GEMINI_WAITING: &str = "trial_conversation_stop_waiting_gemini";
const LIMIT: &str = "trial_conversation_limit_acp:2";

// ---- a boot, a fake child and the agent's side of its pipe --------------------------------------

struct Room {
    _runtime: tempfile::TempDir,
    _folder: tempfile::TempDir,
    folder: PathBuf,
    coordinator: Coordinator,
    processes: Arc<FakeProcesses>,
    placement: PlacementRef,
    place: Place,
    /// The gate as the boot made it, before the test opened it.
    boot_gate: super::super::Gate,
    boot_switches: Option<Switches>,
}

fn open_gate() -> super::super::Gate {
    super::super::Gate {
        available: vec![AgentKind::Codex, AgentKind::Gemini, AgentKind::Grok],
        switches: Some(Switches { gemini: true, grok: true, claude: false, claude_codex: false }),
        blocks_real_gemini: false,
    }
}

fn room(living: &[(u32, u64, Ends)]) -> Room {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let processes = Arc::new(FakeProcesses::with(living));
    let coordinator = Coordinator::build(&trial, processes.clone()).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let canonical = dunce::canonicalize(folder.path()).unwrap();
    let place = Place { workspace_id: "sample-workspace".into(), pane_id: "sample-pane".into() };
    let (placement, boot_gate) = {
        let mut state = coordinator.lock();
        let boot_gate = state.gate.clone();
        state.gate = open_gate();
        state.screen = screen_sink::recorder();
        state.placements.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({
                "id": place.workspace_id, "name": "Sample",
                "panes": [{"pane_id": place.pane_id, "cwd": canonical.to_string_lossy(), "tabs": []}],
            })],
            ..Default::default()
        }, "fixture-instance", 1);
        (state.placements.reference("main", "fixture-instance", 1, coordinator.generation()).unwrap(), boot_gate)
    };
    Room {
        _runtime: runtime, _folder: folder, folder: canonical, coordinator, processes, placement, place, boot_gate,
        boot_switches: trial.agent_switches(),
    }
}

/// The agent's side of the pipe.
struct Side {
    reader: BufReader<ReadHalf<DuplexStream>>,
    writer: WriteHalf<DuplexStream>,
}

impl Side {
    async fn frame(&mut self) -> Value {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line)).await
            .expect("the child is sent a frame").unwrap();
        serde_json::from_str(&line).unwrap()
    }

    /// Nothing is sent to the child for a moment.
    async fn quiet(&mut self) {
        let mut line = String::new();
        let read = tokio::time::timeout(Duration::from_millis(150), self.reader.read_line(&mut line)).await;
        assert!(read.is_err(), "nothing was written, but {line}");
    }

    async fn send(&mut self, frame: Value) {
        let mut bytes = serde_json::to_vec(&frame).unwrap();
        bytes.push(b'\n');
        self.writer.write_all(&bytes).await.unwrap();
    }

    async fn update(&mut self, session: &str, update: Value) {
        self.send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session, "update": update}})).await;
    }

    /// Reads a request and answers it with the result, or the error; gives back the request.
    async fn answer(mut self, result: Result<Value, Value>) -> (Self, Value) {
        let request = self.frame().await;
        let reply = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result}),
            Err(error) => json!({"jsonrpc": "2.0", "id": request["id"].clone(), "error": error}),
        };
        self.send(reply).await;
        (self, request)
    }

    async fn reply_to(&mut self, request: &Value, result: Value) {
        self.send(json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result})).await;
    }
}

fn fake(pid: u32, birth: u64) -> (Launch, Side) {
    let (near, far) = tokio::io::duplex(1 << 16);
    let (reader, writer) = tokio::io::split(near);
    let (far_reader, far_writer) = tokio::io::split(far);
    let launch = Launch {
        start: Box::new(move || Ok(Started { child: None, pid, birth, reader: Box::new(reader), writer: Box::new(writer) })),
        enclose: Box::new(|_: Option<&tokio::process::Child>| -> Result<Job, &'static str> { Ok(Box::new(())) }),
        available_mib: None,
    };
    (launch, Side { reader: BufReader::new(far_reader), writer: far_writer })
}

fn handshake(agent: AgentKind, version: &str) -> Value {
    match agent {
        AgentKind::Grok => json!({"protocolVersion": 1, "agentInfo": {"name": "sample-grok", "version": version}}),
        _ => json!({
            "protocolVersion": 1, "agentInfo": {"name": "sample-agy", "version": version},
            "agentCapabilities": {"sessionCapabilities": {"close": {}}},
        }),
    }
}

fn shared_gemini() -> ChildSlot {
    ChildSlot { agent: AgentKind::Gemini, key: SlotKey::Shared }
}

fn held(room: &Room) -> Vec<ChildSlot> {
    room.coordinator.lock().direct.acp.keys().copied().collect()
}

fn free_slots(coordinator: &Coordinator) -> usize {
    let reservations = coordinator.lock().reservations.clone();
    let mut taken = Vec::new();
    while let Ok(reservation) = reservations.reserve(AgentKind::Grok, 0, None) {
        taken.push(reservation);
    }
    taken.len()
}

struct Opened {
    tab: Uuid,
    reference: ConversationRef,
    status: Value,
    session: String,
}

fn request_of(room: &Room, agent: AgentKind) -> AcpOpen {
    AcpOpen {
        agent, place: room.place.clone(), existing_tab: None, operation: Uuid::new_v4(), draft: None,
        preferences: Default::default(),
    }
}

type Launcher = Box<dyn FnOnce() -> Result<Launch, String> + std::marker::Send>;

fn start_open(room: &Room, agent: AgentKind, launcher: Launcher) -> tokio::task::JoinHandle<Result<Value, String>> {
    let (coordinator, placement, request) = (room.coordinator.clone(), room.placement, request_of(room, agent));
    tokio::spawn(async move { coordinator.open_acp("main", placement, request, launcher).await })
}

fn opened_of(room: &Room, status: Value, session: &str) -> Opened {
    let tab = Uuid::parse_str(status["conversation"]["tabId"].as_str().expect("a conversation's status")).unwrap();
    let reference = room.coordinator.lock().direct.live[&tab].reference.clone();
    Opened { tab, reference, status, session: session.to_owned() }
}

/// Opens a conversation of `agent` on a new fake child. The child answers the handshake, then `session/new`
/// with `{"sessionId": session, ..extra}`. Gives back the child's side and the `session/new` request.
async fn open_new(room: &Room, agent: AgentKind, pid: u32, session: &str, version: &str, extra: Value) -> (Opened, Side, Value) {
    let (launch, side) = fake(pid, 70 + u64::from(pid - 7000));
    let task = start_open(room, agent, Box::new(move || Ok(launch)));
    let (side, initialize) = side.answer(Ok(handshake(agent, version))).await;
    assert_eq!(initialize["method"], "initialize");
    let mut result = json!({"sessionId": session});
    for (key, value) in extra.as_object().into_iter().flatten() {
        result[key] = value.clone();
    }
    let (side, new) = side.answer(Ok(result)).await;
    assert_eq!(new["method"], "session/new");
    let status = task.await.unwrap().expect("the conversation opens");
    (opened_of(room, status, session), side, new)
}

/// Opens one more conversation on the child that is running already (no child is started).
async fn open_on(room: &Room, agent: AgentKind, side: Side, session: &str) -> (Opened, Side, Value) {
    let task = start_open(room, agent, Box::new(|| Err("no child may be started".to_owned())));
    let (side, new) = side.answer(Ok(json!({"sessionId": session}))).await;
    let status = task.await.unwrap().expect("the conversation opens on the running child");
    (opened_of(room, status, session), side, new)
}

fn owner(room: &Room) -> Binding {
    Binding::new("main", room.placement)
}

/// Sends `text` and gives back the receipt; the child has the `session/prompt` request to read.
async fn send(room: &Room, opened: &Opened, text: &str) -> Result<Value, String> {
    room.coordinator.send_acp(owner(room), opened.reference.clone(), text.to_owned(), Default::default(), Uuid::new_v4()).await
}

async fn until(what: &str, mut condition: impl FnMut() -> bool) {
    for _ in 0..500 {
        if condition() { return; }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never happened: {what}");
}

fn events(opened: &Opened) -> Vec<Value> {
    screen_sink::of(opened.reference.subscription_id)
}

fn kinds(events: &[Value]) -> Vec<String> {
    let mut kinds: Vec<String> = events.iter().map(|event| event["kind"].as_str().unwrap().to_owned()).collect();
    kinds.dedup();
    kinds
}

fn count(opened: &Opened, kind: &str) -> usize {
    events(opened).iter().filter(|event| event["kind"] == kind).count()
}

fn activity(room: &Room, opened: &Opened) -> Value {
    serde_json::to_value(room.coordinator.lock().direct.live[&opened.tab].turns.activity()).unwrap()
}

fn status(room: &Room, opened: &Opened) -> Value {
    room.coordinator.conversation_status("main", room.placement, opened.tab, None).unwrap()
}

fn pending(room: &Room, opened: &Opened) -> Vec<Value> {
    status(room, opened)["pending"].as_array().unwrap().clone()
}

fn session_of(room: &Room, tab: Uuid) -> Option<SessionId> {
    room.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].session.clone()
}

fn permission(session: &str, tool: &str) -> Value {
    json!({
        "sessionId": session,
        "toolCall": {"toolCallId": tool, "title": "ls", "kind": "execute", "rawInput": {"command": "ls"}},
        "options": [
            {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
            {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
        ],
    })
}

fn question(session: &str, tool: &str) -> Value {
    json!({
        "sessionId": session, "toolCallId": tool,
        "questions": [{"id": "q1", "question": "どちらにしますか", "options": [{"label": "A"}, {"label": "B"}]}],
    })
}

fn chunk(text: &str) -> Value {
    json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})
}

/// The `session/prompt` request the child reads after a send.
async fn prompt_of(side: &mut Side) -> Value {
    let request = side.frame().await;
    assert_eq!(request["method"], "session/prompt", "{request}");
    request
}

fn actor() -> Actor {
    Actor { document: Document { proof: Uuid::new_v4() }, publication_id: None }
}

fn rpc_of(room: &Room, opened: &Opened) -> Arc<Rpc> {
    room.coordinator.lock().direct.rpc_for(&opened.reference).unwrap()
}

async fn respond(room: &Room, opened: &Opened, request_id: &Value, answer: Answer) -> Result<Value, String> {
    let request_id = Uuid::parse_str(request_id.as_str().unwrap()).unwrap();
    room.coordinator.respond_owned(owner(room), rpc_of(room, opened), Respond {
        actor: actor(), conversation: opened.reference.clone(), request_id, answer,
    }).await
}

// ---- 5a: the start gate and the neutral preparation --------------------------------------------

#[test]
fn c3a_s5a_a_start_that_does_not_name_an_agent_opens_codex_s() {
    let proof = Uuid::new_v4();
    let body = |agent: Option<&str>| {
        let mut body = json!({
            "actor": {"document": {"proof": proof}}, "place": {"workspaceId": "w", "paneId": "p"},
            "existingTab": null, "operation": Uuid::new_v4(),
        });
        if let Some(agent) = agent { body["agent"] = json!(agent); }
        body
    };
    assert_eq!(serde_json::from_value::<StartRequest>(body(None)).unwrap().agent, AgentKind::Codex);
    assert_eq!(serde_json::from_value::<StartRequest>(body(Some("gemini"))).unwrap().agent, AgentKind::Gemini);
    assert_eq!(serde_json::from_value::<StartRequest>(body(Some("grok"))).unwrap().agent, AgentKind::Grok);
    assert!(serde_json::from_value::<StartRequest>(body(Some("pi"))).is_err());
}

#[tokio::test]
async fn c3a_s5a_the_boot_hands_the_start_gate_to_the_coordinator_and_gemini_and_grok_are_available() {
    let room = room(&[]);
    assert_eq!(super::super::agents::AVAILABLE, AgentKind::ALL);
    assert_eq!(room.boot_gate.available, AgentKind::ALL);
    assert_eq!(room.boot_gate.switches, room.boot_switches, "this boot's switches");
    assert_eq!(room.boot_gate.blocks_real_gemini, crate::test_profile::blocks_real_gemini());
    // With the boot's own gate (no switch is on), a conversation of Gemini or Grok is refused by its switch.
    room.coordinator.lock().gate = room.boot_gate.clone();
    let gemini = if crate::test_profile::blocks_real_gemini() { "trial_gemini_blocked_on_test_machine" } else { "trial_agent_off_gemini" };
    for (agent, code) in [(AgentKind::Gemini, gemini), (AgentKind::Grok, "trial_agent_off_grok")] {
        let result = room.coordinator.open_acp("main", room.placement, request_of(&room, agent), || Err("no child".into())).await;
        assert_eq!(result.err().as_deref(), Some(code));
    }
    assert!(held(&room).is_empty());
    assert!(room.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations.is_empty(), "nothing is recorded");
}

#[tokio::test]
async fn c3a_s5a_the_gate_checks_the_switch_and_the_test_machine_s_block_on_a_real_gemini() {
    let room = room(&[]);
    let try_open = |agent| {
        let room = &room;
        async move { room.coordinator.open_acp("main", room.placement, request_of(room, agent), || Err("no child".into())).await.err() }
    };
    let set = |available: &[AgentKind], switches: Option<Switches>, blocks: bool| {
        room.coordinator.lock().gate = super::super::Gate { available: available.to_vec(), switches, blocks_real_gemini: blocks };
    };
    let all = [AgentKind::Codex, AgentKind::Gemini, AgentKind::Grok];
    set(&all, None, false);
    assert_eq!(try_open(AgentKind::Gemini).await.as_deref(), Some("trial_agent_off_gemini"), "an OFF boot has no switches");
    set(&all, Some(Switches { gemini: false, grok: true, claude: false, claude_codex: false }), false);
    assert_eq!(try_open(AgentKind::Gemini).await.as_deref(), Some("trial_agent_off_gemini"));
    set(&all, Some(Switches { gemini: true, grok: false, claude: false, claude_codex: false }), false);
    assert_eq!(try_open(AgentKind::Grok).await.as_deref(), Some("trial_agent_off_grok"));
    set(&all, Some(Switches { gemini: true, grok: true, claude: false, claude_codex: false }), true);
    assert_eq!(try_open(AgentKind::Gemini).await.as_deref(), Some("trial_gemini_blocked_on_test_machine"));
    assert_eq!(room.coordinator.lock().gate.refusal(AgentKind::Grok), None, "the block is on Gemini only");
    assert_eq!(room.coordinator.lock().gate.refusal(AgentKind::Codex), None, "Codex follows the trial's own switch");
    assert!(held(&room).is_empty());
}

// ---- 5b: opening --------------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5a_gemini_opens_on_one_shared_child_and_the_second_conversation_starts_no_other() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (first, side, new) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    // `session/new` carries the conversation's folder; the child itself runs in mycmux's work folder (D15).
    assert_eq!(new["params"]["cwd"], json!(room.folder.to_string_lossy()));
    assert_eq!(new["params"]["mcpServers"], json!([]));
    assert_eq!(new["id"], json!(1), "the handshake was 0");
    assert_eq!(session_of(&room, first.tab), Some(SessionId::Acp("sess-1".into())));
    assert_eq!(first.status["conversation"]["threadId"], "sess-1");
    let generation = room.coordinator.lock().direct.acp[&shared_gemini()].generation;
    assert_eq!(first.reference.generation, generation, "the conversation is found by its child's generation");
    assert_eq!(first.status["activity"], "ready");
    assert_eq!(first.status["steer"], json!(false));
    assert_eq!(held(&room), [shared_gemini()]);
    let (second, _side, new) = open_on(&room, AgentKind::Gemini, side, "sess-2").await;
    assert_eq!(new["id"], json!(2), "the same child, the same numbering");
    assert_eq!(held(&room), [shared_gemini()], "one child serves both");
    assert_eq!(second.reference.generation, generation);
    assert_ne!(first.tab, second.tab);
    assert_eq!(room.coordinator.lock().store.as_ref().unwrap().view().unwrap().children.len(), 1);
    assert_eq!(free_slots(&room.coordinator), 1, "the shared child counts once (D14)");
    assert!(room.processes.calls().is_empty());
}

#[tokio::test]
async fn c3a_s5a_grok_starts_a_child_for_each_conversation() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let (first, _a, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
    let (second, _b, _) = open_new(&room, AgentKind::Grok, 7002, "g-2", "1.0.100", json!({})).await;
    let slots = held(&room);
    assert_eq!(slots.len(), 2);
    for opened in [&first, &second] {
        assert!(slots.contains(&ChildSlot { agent: AgentKind::Grok, key: SlotKey::Conversation(opened.tab) }));
    }
    assert_ne!(first.reference.generation, second.reference.generation);
    // The pool of two is full.
    let result = room.coordinator.open_acp("main", room.placement, request_of(&room, AgentKind::Grok), || {
        Ok(fake(7003, 73).0)
    }).await;
    assert_eq!(result.err().as_deref(), Some(LIMIT));
}

#[tokio::test]
async fn c3a_s5a_not_logged_in_is_a_code_of_the_agent_and_a_grok_child_opened_for_it_is_stopped() {
    let refusals = [
        json!({"code": -32000, "message": "Authentication required", "data": "no auth method id provided"}),
        json!({"code": -32603, "message": "You are not logged in"}),
    ];
    for (agent, code, version, pid) in [
        (AgentKind::Gemini, "trial_login_required_gemini", "1.5.24", 7001),
        (AgentKind::Grok, "trial_login_required_grok", "1.0.100", 7002),
    ] {
        for refusal in &refusals {
            let room = room(&[(pid, 71, Ends::WhenAsked)]);
            let (launch, side) = fake(pid, 71);
            let task = start_open(&room, agent, Box::new(move || Ok(launch)));
            let (side, _) = side.answer(Ok(handshake(agent, version))).await;
            let (_side, _) = side.answer(Err(refusal.clone())).await;
            assert_eq!(task.await.unwrap().err().as_deref(), Some(code), "{agent:?} {refusal}");
            assert!(room.coordinator.lock().direct.live.is_empty() && room.coordinator.lock().direct.acp_opening.is_empty());
            let data_session = room.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations.values()
                .map(|row| row.session.clone()).collect::<Vec<_>>();
            assert_eq!(data_session, [None], "the tab is kept, with no session");
            if agent == AgentKind::Grok {
                assert!(held(&room).is_empty() && room.processes.calls() == [format!("ask {pid}")], "the child that served only this open is stopped");
            } else {
                assert_eq!(held(&room), [shared_gemini()], "the shared child stays for the next conversation");
            }
        }
    }
}

#[tokio::test]
async fn c3a_s5a_another_refusal_is_not_taken_for_a_login() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (launch, side) = fake(7001, 71);
    let task = start_open(&room, AgentKind::Gemini, Box::new(move || Ok(launch)));
    let (side, _) = side.answer(Ok(handshake(AgentKind::Gemini, "1.5.24"))).await;
    let (_side, _) = side.answer(Err(json!({"code": -32603, "message": "internal failure"}))).await;
    let error = task.await.unwrap().unwrap_err();
    assert_eq!(error, "Gemini rejected the operation (RPC -32603)");
    assert!(room.coordinator.lock().direct.acp_opening.is_empty());
}

#[tokio::test]
async fn c3a_s5a_a_version_that_was_not_checked_does_not_refuse_and_is_held_in_the_state() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let (odd, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "9.9.9", json!({})).await;
    assert_eq!(odd.status["versionUnverified"], "9.9.9");
    assert_eq!(odd.status["verifiedVersion"], json!(false));
    let notices: Vec<Value> = events(&odd).into_iter().filter(|event| event["kind"] == "versionUnverified").collect();
    assert_eq!(notices.len(), 1);
    assert_eq!((notices[0]["port"].as_str(), notices[0]["version"].as_str()), (Some("gemini"), Some("9.9.9")));
    assert_eq!(status(&room, &odd)["versionUnverified"], "9.9.9", "the status read says it again");
    let (known, _side, _) = open_new(&room, AgentKind::Grok, 7002, "g-1", "1.0.100", json!({})).await;
    assert!(known.status["versionUnverified"].is_null());
    assert_eq!(known.status["verifiedVersion"], json!(true));
    assert_eq!(count(&known, "versionUnverified"), 0);
}

#[tokio::test]
async fn c3a_s5a_the_models_and_settings_of_the_new_session_are_held_in_the_state() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let models = json!({"availableModels": [{"modelId": "m-1", "name": "Model One"}, {"modelId": "m-2"}], "currentModelId": "m-1"});
    let (opened, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({"models": models})).await;
    let read = status(&room, &opened);
    assert_eq!(read["models"][0]["id"], "m-1");
    assert_eq!(read["models"][1]["id"], "m-2");
    assert_eq!(read["configuration"]["effective"]["model"], "m-1");
    assert_eq!(read["steer"], json!(false));
    assert_eq!(read["hasHistory"], json!(true));
    assert!(events(&opened).iter().any(|event| event["kind"] == "modelsAvailable"));
}

// ---- 5c: sending --------------------------------------------------------------------------------

async fn accepted_acp_send_with_failed_draft_clear(agent: AgentKind) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, agent, 7001, "sess-1", version_of(agent), json!({})).await;
    room.coordinator.lock().store.as_mut().unwrap().fail_next_draft_clear = true;
    let receipt = send(&room, &opened, "only once").await.unwrap();
    assert_eq!(receipt["turnId"], "acp-turn-1");
    let prompt = prompt_of(&mut side).await;
    assert_eq!(prompt["params"]["prompt"][0]["text"], "only once");
    super::tests::assert_accepted_draft_cleared(&room.coordinator, room.placement, opened.tab);
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(count(&opened, "turnStarted"), 1);
    side.quiet().await;
}

#[tokio::test]
async fn trial_save_gemini_accepts_once_when_clearing_the_draft_fails() {
    accepted_acp_send_with_failed_draft_clear(AgentKind::Gemini).await;
}

#[tokio::test]
async fn trial_save_grok_accepts_once_when_clearing_the_draft_fails() {
    accepted_acp_send_with_failed_draft_clear(AgentKind::Grok).await;
}

#[tokio::test]
async fn c3a_s5a_turns_are_numbered_by_mycmux_for_each_conversation() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (a, side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-a", "1.5.24", json!({})).await;
    let (b, mut side, _) = open_on(&room, AgentKind::Gemini, side, "sess-b").await;
    for (opened, expected) in [(&a, "acp-turn-1"), (&b, "acp-turn-1"), (&a, "acp-turn-2")] {
        let receipt = send(&room, opened, "こんにちは").await.expect("the send is committed");
        assert_eq!(receipt["turnId"], expected);
        let prompt = prompt_of(&mut side).await;
        assert_eq!(prompt["params"]["sessionId"], opened.session.as_str());
        assert_eq!(prompt["params"]["prompt"][0]["text"], "こんにちは");
        side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
        until("the turn ends", || activity(&room, opened) == "ready").await;
        let turn = events(opened).into_iter().rev().find(|event| event["kind"] == "turnStarted").unwrap();
        assert_eq!(turn["turnId"], expected, "the id is mycmux's, not the child's session id");
        assert_ne!(turn["turnId"], opened.session.as_str());
    }
}

#[tokio::test]
async fn c3a_s5a_the_user_s_message_comes_first_and_is_kept_in_the_transcript() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let before = events(&opened).len();
    send(&room, &opened, "日本語で答えて").await.unwrap();
    let sent: Vec<Value> = events(&opened)[before..].to_vec();
    assert_eq!(kinds(&sent), ["turnStarted", "messageStarted", "messageCompleted"]);
    assert!(sent.iter().all(|event| event["turnId"] == "acp-turn-1"));
    assert_eq!(sent[1]["role"], "user");
    assert_eq!((sent[2]["role"].as_str(), sent[2]["text"].as_str()), (Some("user"), Some("日本語で答えて")));
    assert!(sent[2].get("cleared").is_none(), "an ordinary completion does not clear what was shown");
    assert_eq!(sent[1]["itemId"], sent[2]["itemId"]);
    let prompt = prompt_of(&mut side).await;
    side.update("sess-1", chunk("はい。")).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    let writer = room.coordinator.lock().store.as_ref().unwrap().transcripts().clone();
    writer.flush();
    let read = super::super::transcript::read(writer.directory(), opened.tab, 0).unwrap();
    use super::super::transcript::Entry;
    assert_eq!(read, [
        Entry::User { text: "日本語で答えて".into(), cut: false, item_id: None, cancelled: false, turn_id: None },
        Entry::Agent { text: "はい。".into(), cut: false, turn_id: None, item_id: None },
        Entry::TurnEnd { status: "completed".into() },
    ]);
}

#[tokio::test]
async fn c3a_s5a_updates_become_notices_in_order_and_the_reply_ends_a_gemini_turn() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let before = events(&opened).len();
    send(&room, &opened, "ls を見て").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    assert_eq!(activity(&room, &opened), "turning");
    assert!(send(&room, &opened, "もう一つ").await.is_err(), "a turn runs");
    side.update("sess-1", chunk("見てみます。\n\n")).await;
    side.update("sess-1", json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "ls", "kind": "execute",
        "status": "in_progress", "rawInput": {"command": "ls"}})).await;
    side.update("sess-1", json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": "a.txt"}}]})).await;
    side.update("sess-1", chunk("終わりました。")).await;
    until("the tool completes", || count(&opened, "toolCompleted") == 1).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn", "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15}})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    let turn: Vec<Value> = events(&opened)[before..].to_vec();
    assert_eq!(kinds(&turn), [
        "turnStarted", "messageStarted", "messageCompleted", "messageStarted", "messageCompleted",
        "toolStarted", "toolCompleted", "messageStarted", "messageCompleted", "tokenUsage", "turnCompleted",
    ]);
    assert!(turn.iter().all(|event| event["turnId"] == "acp-turn-1"));
    assert_eq!(count(&opened, "turnCompleted"), 1);
    assert_eq!(turn.last().unwrap()["status"], "completed");
    let read = status(&room, &opened);
    assert_eq!(read["lastTurn"], json!({"turnId": "acp-turn-1", "status": "completed"}));
    assert!(read["activeTurnId"].is_null());
    // The next turn is sent as usual.
    assert_eq!(send(&room, &opened, "次").await.unwrap()["turnId"], "acp-turn-2");
}

#[tokio::test]
async fn c3a_s5a_a_gemini_turn_does_not_end_with_a_grok_style_turn_completed() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "x").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "method": "_x.ai/session/update", "params": {
        "sessionId": "sess-1", "update": {"sessionUpdate": "turn_completed", "promptId": "p-1", "stopReason": "end_turn"}}})).await;
    side.quiet().await;
    assert_eq!(activity(&room, &opened), "turning", "Gemini's turn ends with its reply");
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(count(&opened, "turnCompleted"), 1);
}

#[tokio::test]
async fn c3a_s5a_a_grok_turn_ends_once_with_the_earlier_of_the_reply_and_turn_completed() {
    for reply_first in [true, false] {
        let room = room(&[(7001, 71, Ends::WhenAsked)]);
        let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
        send(&room, &opened, "一つ目").await.unwrap();
        let prompt = prompt_of(&mut side).await;
        side.update("g-1", chunk("答え")).await;
        let completed = json!({"jsonrpc": "2.0", "method": "_x.ai/session/update", "params": {
            "sessionId": "g-1", "update": {"sessionUpdate": "turn_completed", "promptId": "p-1", "stopReason": "end_turn"}}});
        // What the reply tells of its prompt (`promptId`) is read from the result; step 7 checks the real shape.
        let reply = json!({"stopReason": "end_turn", "promptId": "p-1"});
        if reply_first {
            side.reply_to(&prompt, reply).await;
            until("the turn ends", || activity(&room, &opened) == "ready").await;
            side.send(completed).await;
        } else {
            side.send(completed).await;
            until("the turn ends", || activity(&room, &opened) == "ready").await;
            side.reply_to(&prompt, reply).await;
        }
        side.quiet().await;
        // A second turn is not ended by the first one's late signal.
        assert_eq!(send(&room, &opened, "二つ目").await.unwrap()["turnId"], "acp-turn-2");
        let second = prompt_of(&mut side).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(activity(&room, &opened), "turning", "reply_first={reply_first}");
        assert_eq!(count(&opened, "turnCompleted"), 1, "the end is emitted once (reply_first={reply_first})");
        side.reply_to(&second, json!({"stopReason": "end_turn"})).await;
        until("the second turn ends", || count(&opened, "turnCompleted") == 2).await;
        assert_eq!(status(&room, &opened)["lastTurn"]["turnId"], "acp-turn-2");
    }
}

#[tokio::test]
async fn c3a_s5a_a_late_signal_of_an_ended_grok_turn_does_not_end_the_next_turn() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
    send(&room, &opened, "一つ目").await.unwrap();
    let first = prompt_of(&mut side).await;
    side.reply_to(&first, json!({"stopReason": "end_turn", "promptId": "p-1"})).await;
    until("the first turn ends", || activity(&room, &opened) == "ready").await;
    send(&room, &opened, "二つ目").await.unwrap();
    let _second = prompt_of(&mut side).await;
    // The first turn's own signal comes now, while the second runs: it ended already, so it ends nothing.
    side.send(json!({"jsonrpc": "2.0", "method": "_x.ai/session/update", "params": {
        "sessionId": "g-1", "update": {"sessionUpdate": "turn_completed", "promptId": "p-1", "stopReason": "end_turn"}}})).await;
    side.quiet().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(activity(&room, &opened), "turning", "the second turn still runs");
    assert_eq!(count(&opened, "turnCompleted"), 1);
}

#[tokio::test]
async fn c3a_s5a_notices_outside_a_turn_have_no_turn_and_usage_is_token_usage_only() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let before = events(&opened).len();
    side.update("sess-1", json!({"sessionUpdate": "available_commands_update", "availableCommands": [
        {"name": "compact", "description": "Compact"}, {"name": "memory"}]})).await;
    side.update("sess-1", json!({"sessionUpdate": "usage_update", "used": 1200, "size": 100000})).await;
    side.update("sess-1", chunk("ターンの外の文")).await;
    until("both notices arrive", || events(&opened).len() >= before + 2).await;
    side.quiet().await;
    let outside: Vec<Value> = events(&opened)[before..].to_vec();
    assert_eq!(kinds(&outside), ["slashCommands", "tokenUsage"], "a chunk outside a turn is not shown");
    assert!(outside.iter().all(|event| event["turnId"].is_null()), "{outside:?}");
    assert_eq!(outside[1]["usage"]["total"]["totalTokens"], "1200", "a counter is written as a decimal string");
    assert!(events(&opened).iter().all(|event| event["kind"] != "rateLimit"));
    let read = status(&room, &opened);
    assert_eq!(read["slashCommands"][0]["name"], "compact");
    assert_eq!(read["slashCommands"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn c3a_s5a_an_approval_outside_a_turn_goes_to_the_running_turn_else_the_last_else_turn_0() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let approval_turns = |opened: &Opened| -> Vec<Value> {
        events(opened).into_iter().filter(|event| event["kind"] == "approval").map(|event| event["turnId"].clone()).collect()
    };
    side.send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the first card", || approval_turns(&opened).len() == 1).await;
    side.quiet().await;
    assert_eq!(approval_turns(&opened), ["acp-turn-0"], "no turn has ever run");
    // The card waits: answer it so that a turn can be sent.
    let cards = pending(&room, &opened);
    respond(&room, &opened, &cards[0]["requestId"], Answer::Decline).await.unwrap();
    let _ = side.frame().await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 11, "method": "session/request_permission", "params": permission("sess-1", "tc-2")})).await;
    until("the second card", || approval_turns(&opened).len() == 2).await;
    assert_eq!(approval_turns(&opened)[1], "acp-turn-1", "the running turn");
    let cards = pending(&room, &opened);
    respond(&room, &opened, &cards[0]["requestId"], Answer::Decline).await.unwrap();
    let _ = side.frame().await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    side.send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/request_permission", "params": permission("sess-1", "tc-3")})).await;
    until("the third card", || approval_turns(&opened).len() == 3).await;
    assert_eq!(approval_turns(&opened)[2], "acp-turn-1", "the last turn, after it ended");
}

#[tokio::test]
async fn c3a_s5a_text_held_for_its_paragraph_goes_out_before_an_approval() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let before = events(&opened).len();
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    side.update("sess-1", chunk("確認します")).await;
    side.send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the card", || count(&opened, "approval") == 1).await;
    let turn: Vec<Value> = events(&opened)[before..].to_vec();
    // The port holds text for its paragraph (step 3): flushed before the card, it goes out as one completed message.
    assert_eq!(kinds(&turn), ["turnStarted", "messageStarted", "messageCompleted", "messageStarted", "messageCompleted", "approval"]);
    assert_eq!(turn[4]["text"], "確認します");
}

#[tokio::test]
async fn c3a_s5a_what_comes_before_the_commit_waits_and_is_shown_after_the_user_s_message() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let before = events(&opened).len();
    let operation = Uuid::new_v4();
    let turn = {
        let mut state = room.coordinator.lock();
        let live = state.direct.live.get_mut(&opened.tab).unwrap();
        live.turns.begin(operation, Default::default()).unwrap();
        live.turns.writing(operation).unwrap();
        live.acp.as_mut().unwrap().begin_turn()
    };
    assert_eq!(turn, "acp-turn-1");
    // The child answers before the write is known to be done: a chunk and an approval.
    side.update("sess-1", chunk("早く来た本文\n\n")).await;
    side.send(json!({"jsonrpc": "2.0", "id": 4, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("both wait", || {
        let state = room.coordinator.lock();
        let live = &state.direct.live[&opened.tab];
        live.early.len() >= 3 && live.requests.rows().count() == 1
    }).await;
    assert_eq!(events(&opened).len(), before, "nothing is shown for a turn that is not named yet");
    assert!(pending(&room, &opened).is_empty(), "the card is not shown yet");
    {
        let mut state = room.coordinator.lock();
        let super::super::Inner { direct, placements, .. } = &mut *state;
        let rpc = direct.acp[&shared_gemini()].rpc.clone();
        let peer = direct.acp[&shared_gemini()].peer.server().clone();
        let live = direct.live.get_mut(&opened.tab).unwrap();
        peer.commit_acp_turn(placements, live, Some(&rpc), operation, &turn, "質問").unwrap();
    }
    let shown: Vec<Value> = events(&opened)[before..].to_vec();
    assert_eq!(kinds(&shown), ["turnStarted", "messageStarted", "messageCompleted", "messageStarted", "messageCompleted", "approval"]);
    assert_eq!(shown[2]["text"], "質問", "the user's message is first");
    assert_eq!(pending(&room, &opened).len(), 1);
}

#[tokio::test]
async fn c3a_s5a_grok_setup_goes_by_connection_and_the_server_list_is_dropped() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let (a, mut side_a, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
    let (b, _side_b, _) = open_new(&room, AgentKind::Grok, 7002, "g-2", "1.0.100", json!({})).await;
    let (before_a, before_b) = (events(&a).len(), events(&b).len());
    side_a.send(json!({"jsonrpc": "2.0", "method": "_x.ai/session/setup", "params": {"method": "session/new", "phase": "auth", "sessionId": null}})).await;
    side_a.send(json!({"jsonrpc": "2.0", "method": "_x.ai/mcp/servers_updated", "params": {"mcpServers": [{"name": "mcp-server-1"}]}})).await;
    let slot_of = |opened: &Opened| ChildSlot { agent: AgentKind::Grok, key: SlotKey::Conversation(opened.tab) };
    until("the setup is noted", || room.coordinator.lock().direct.acp[&slot_of(&a)].setup.is_some()).await;
    let state = room.coordinator.lock();
    assert_eq!(state.direct.acp[&slot_of(&a)].setup.as_deref(), Some("auth"));
    assert_eq!(state.direct.acp[&slot_of(&b)].setup, None, "the other child's connection is not touched");
    assert!(state.direct.acp.values().all(|connection| !connection.uncertain));
    drop(state);
    assert_eq!((events(&a).len(), events(&b).len()), (before_a, before_b), "neither is a notice of a conversation");
}

#[tokio::test]
async fn c3a_s5a_a_request_the_conversation_cannot_show_is_answered_cancelled_and_an_unknown_one_is_refused() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (_opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    side.send(json!({"jsonrpc": "2.0", "id": 20, "method": "session/request_permission", "params": {"sessionId": "sess-1"}})).await;
    let reply = side.frame().await;
    assert_eq!(reply["id"], json!(20));
    assert_eq!(reply["result"], json!({"outcome": {"outcome": "cancelled"}}));
    side.send(json!({"jsonrpc": "2.0", "id": 21, "method": "terminal/create", "params": {"sessionId": "sess-1"}})).await;
    assert_eq!(side.frame().await["error"]["code"], json!(-32601));
}

// ---- 5d: interrupting ---------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5a_an_interrupt_cancels_the_session_and_answers_every_waiting_request_cancelled() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 5, "method": "session/request_permission", "params": permission("g-1", "tc-1")})).await;
    side.send(json!({"jsonrpc": "2.0", "id": "q-1", "method": "x.ai/ask_user_question", "params": question("g-1", "tc-2")})).await;
    until("both cards", || pending(&room, &opened).len() == 2).await;
    assert_eq!(activity(&room, &opened), "awaitingAnswer");
    room.coordinator.interrupt_acp(owner(&room), opened.reference.clone(), "acp-turn-1".into()).await.unwrap();
    // `session/cancel` is a notification, written first.
    let cancel = side.frame().await;
    assert_eq!(cancel["method"], "session/cancel");
    assert!(cancel.get("id").is_none());
    assert_eq!(cancel["params"]["sessionId"], "g-1");
    let (first, second) = (side.frame().await, side.frame().await);
    let by_id = |id: Value| [&first, &second].into_iter().find(|frame| frame["id"] == id).unwrap().clone();
    let permission_answer = by_id(json!(5));
    let question_answer = by_id(json!("q-1"));
    assert!(permission_answer["id"].is_number() && question_answer["id"].is_string(), "the id keeps its type");
    assert_eq!(permission_answer["jsonrpc"], "2.0");
    assert_eq!(permission_answer["result"], json!({"outcome": {"outcome": "cancelled"}}));
    assert_eq!(question_answer["result"], json!({"outcome": "cancelled"}));
    // The cards are closed.
    assert!(pending(&room, &opened).is_empty());
    assert_eq!(count(&opened, "requestResolved"), 2);
    assert_eq!(activity(&room, &opened), "turning", "the turn ends with the child's reply");
    side.reply_to(&prompt, json!({"stopReason": "cancelled"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(status(&room, &opened)["lastTurn"], json!({"turnId": "acp-turn-1", "status": "interrupted"}));
}

#[tokio::test]
async fn acp_a_turn_ending_during_cancel_flush_keeps_both_gemini_conversations_usable() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (a, side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-a", "1.5.24", json!({})).await;
    let (b, mut side, _) = open_on(&room, AgentKind::Gemini, side, "sess-b").await;
    let first = running_turn(&room, &a, &mut side).await;
    let other = running_turn(&room, &b, &mut side).await;
    let rpc = rpc_of(&room, &a);
    assert!(Arc::ptr_eq(&rpc, &rpc_of(&room, &b)));
    let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
    let cancel = room.coordinator.interrupt_acp(owner(&room), a.reference.clone(), "acp-turn-1".into());
    let (result, ()) = tokio::join!(cancel, async {
        gate.waiting().await;
        let frame = side.frame().await;
        assert_eq!(frame["method"], "session/cancel");
        assert_eq!(frame["params"]["sessionId"], "sess-a");
        // The child's reply to session/prompt retires the turn before session/cancel finishes flushing.
        side.reply_to(&first, json!({"stopReason": "cancelled"})).await;
        until("Gemini's reply ends the turn", || activity(&room, &a) == "ready").await;
        gate.release();
    });
    result.expect("the child received the complete cancel");
    assert!(rpc.failure().is_none());
    assert_eq!(count(&a, "turnCompleted"), 1);
    assert_eq!(status(&room, &a)["lastTurn"]["status"], "interrupted");
    assert_eq!(activity(&room, &b), "turning");
    side.reply_to(&other, json!({"stopReason": "end_turn"})).await;
    until("the other turn ends", || activity(&room, &b) == "ready").await;
    for opened in [&a, &b] {
        assert_eq!(send(&room, opened, "next").await.unwrap()["turnId"], "acp-turn-2");
        let next = prompt_of(&mut side).await;
        assert_eq!(next["params"]["sessionId"], opened.session.as_str());
        side.reply_to(&next, json!({"stopReason": "end_turn"})).await;
        until("the next turn ends", || activity(&room, opened) == "ready").await;
        assert_eq!(count(opened, "turnCompleted"), 2);
    }
}

#[tokio::test]
async fn c3a_s5a_an_interrupt_needs_the_turn_that_runs() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    assert!(room.coordinator.interrupt_acp(owner(&room), opened.reference.clone(), "acp-turn-1".into()).await.is_err(), "no turn runs");
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    assert!(room.coordinator.interrupt_acp(owner(&room), opened.reference.clone(), "acp-turn-7".into()).await.is_err());
    side.quiet().await;
}

#[tokio::test]
async fn c3a_s5a_a_turn_that_has_not_ended_30_seconds_after_the_cancel_is_unknown_for_that_conversation_only() {
    assert_eq!(room(&[]).coordinator.lock().cancel_wait, Duration::from_secs(30));
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    room.coordinator.lock().cancel_wait = Duration::from_millis(200);
    let (a, side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-a", "1.5.24", json!({})).await;
    let (b, mut side, _) = open_on(&room, AgentKind::Gemini, side, "sess-b").await;
    let codex_tab = Uuid::new_v4();
    room.coordinator.lock().direct.live.insert(codex_tab, Live::new(owner(&room), Uuid::new_v4(), codex_tab, "codex-thread".into()));
    send(&room, &a, "a").await.unwrap();
    let prompt_a = prompt_of(&mut side).await;
    send(&room, &b, "b").await.unwrap();
    let _prompt_b = prompt_of(&mut side).await;
    room.coordinator.interrupt_acp(owner(&room), a.reference.clone(), "acp-turn-1".into()).await.unwrap();
    assert_eq!(side.frame().await["method"], "session/cancel");
    assert_eq!(activity(&room, &a), "turning", "not before the wait is over");
    until("the conversation is unknown", || activity(&room, &a) == "unknown").await;
    assert_eq!(activity(&room, &b), "turning", "another conversation of the same child is not touched");
    let codex = serde_json::to_value(room.coordinator.lock().direct.live[&codex_tab].turns.activity()).unwrap();
    assert_eq!(codex, "ready", "Codex's conversation is not touched");
    assert!(!room.coordinator.lock().direct.acp[&shared_gemini()].uncertain, "nor is the connection");
    // The reply that comes late settles it.
    side.reply_to(&prompt_a, json!({"stopReason": "cancelled"})).await;
    until("the turn ends", || activity(&room, &a) == "ready").await;
}

#[tokio::test]
async fn c3a_s5a_a_turn_that_ends_in_time_is_not_marked_unknown() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    room.coordinator.lock().cancel_wait = Duration::from_millis(200);
    let (a, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-a", "1.5.24", json!({})).await;
    send(&room, &a, "a").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    room.coordinator.interrupt_acp(owner(&room), a.reference.clone(), "acp-turn-1".into()).await.unwrap();
    assert_eq!(side.frame().await["method"], "session/cancel");
    side.reply_to(&prompt, json!({"stopReason": "cancelled"})).await;
    until("the turn ends", || activity(&room, &a) == "ready").await;
    tokio::time::sleep(Duration::from_millis(450)).await;
    assert_eq!(activity(&room, &a), "ready");
    // A turn sent afterwards is not marked by the cancel before it.
    send(&room, &a, "b").await.unwrap();
    tokio::time::sleep(Duration::from_millis(450)).await;
    assert_eq!(activity(&room, &a), "turning");
}

// ---- 5e: answering ------------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5a_an_answer_is_written_with_the_id_in_the_type_it_came_in_and_closes_the_card() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    // Gemini on a version that was not checked: an approval is still answered (D13).
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "9.9.9", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 7, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the card", || pending(&room, &opened).len() == 1).await;
    assert!(send(&room, &opened, "また").await.is_err(), "a card waits");
    let card = pending(&room, &opened)[0].clone();
    respond(&room, &opened, &card["requestId"], Answer::Accept).await.unwrap();
    let frame = side.frame().await;
    assert_eq!(frame, json!({"jsonrpc": "2.0", "id": 7, "result": {"outcome": {"outcome": "selected", "optionId": "allow"}}}));
    assert!(frame["id"].is_number());
    assert!(pending(&room, &opened).is_empty());
    let resolved: Vec<Value> = events(&opened).into_iter().filter(|event| event["kind"] == "requestResolved").collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0]["requestId"], card["requestId"]);
    assert_eq!(resolved[0]["source"], "localUi");
    // A decline picks the reject option; the card is gone, so it is stale a second time.
    side.send(json!({"jsonrpc": "2.0", "id": "p-2", "method": "session/request_permission", "params": permission("sess-1", "tc-2")})).await;
    until("the second card", || pending(&room, &opened).len() == 1).await;
    let card = pending(&room, &opened)[0].clone();
    respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
    let frame = side.frame().await;
    assert_eq!(frame["id"], json!("p-2"));
    assert!(frame["id"].is_string());
    assert_eq!(frame["result"], json!({"outcome": {"outcome": "selected", "optionId": "deny"}}));
    assert!(respond(&room, &opened, &card["requestId"], Answer::Decline).await.is_err());
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    // Grok's question: the answers are the labels, by the question's text.
    let (grok, mut side, _) = open_new(&room, AgentKind::Grok, 7002, "g-1", "1.0.100", json!({})).await;
    send(&room, &grok, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 8, "method": "x.ai/ask_user_question", "params": question("g-1", "tc-3")})).await;
    until("the question", || pending(&room, &grok).len() == 1).await;
    let card = pending(&room, &grok)[0].clone();
    let answers = BTreeMap::from([("q1".to_owned(), vec!["B".to_owned()])]);
    respond(&room, &grok, &card["requestId"], Answer::Respond { answers }).await.unwrap();
    let frame = side.frame().await;
    assert_eq!(frame["id"], json!(8));
    assert!(frame["id"].is_number());
    assert_eq!(frame["result"], json!({"outcome": "accepted", "answers": {"どちらにしますか": ["B"]}}));
    assert!(pending(&room, &grok).is_empty());
}

// ---- 5f: steering -------------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5a_a_steer_is_refused_and_the_state_says_steering_is_not_there() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let refused = room.coordinator.steer_acp(owner(&room), &opened.reference);
    assert_eq!(refused.err().as_deref(), Some("trial_steer_unavailable"));
    side.quiet().await;
    assert_eq!(status(&room, &opened)["steer"], json!(false));
}

// ---- what Codex's side does with these conversations --------------------------------------------

#[tokio::test]
async fn c3a_s5a_codex_s_reset_and_counts_leave_the_acp_conversations_alone() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    assert!(room.coordinator.lock().direct.is_idle(), "no conversation is on Codex's child");
    let codex_tab = Uuid::new_v4();
    room.coordinator.lock().direct.live.insert(codex_tab, Live::new(owner(&room), Uuid::new_v4(), codex_tab, "codex-thread".into()));
    assert!(!room.coordinator.lock().direct.is_idle());
    assert!(writer_refusal(&room.coordinator.lock().direct, Uuid::new_v4()).is_none(), "one Codex conversation, one ACP conversation");
    room.coordinator.lock().direct.reset_codex();
    let state = room.coordinator.lock();
    assert!(state.direct.live.contains_key(&opened.tab) && !state.direct.live.contains_key(&codex_tab));
    assert_eq!(state.direct.acp.len(), 1);
    assert!(state.direct.can_unload(opened.tab), "an idle conversation of the child has nothing to unload from Codex");
}

#[tokio::test]
async fn c3a_s5a_stopping_a_child_takes_its_conversations_with_it() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    room.coordinator.stop_acp_slot(shared_gemini()).unwrap();
    assert!(room.coordinator.lock().direct.live.get(&opened.tab).is_none());
    assert_eq!(session_of(&room, opened.tab), Some(SessionId::Acp("sess-1".into())), "the record stays for step 5g");
}

// ---- what step 4 left ---------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5a_a_child_not_shown_to_have_stopped_keeps_its_slot() {
    let room = room(&[(7001, 71, Ends::Never), (7002, 72, Ends::WhenAsked), (7003, 73, Ends::WhenAsked)]);
    let (mut launch, _side) = fake(7001, 71);
    launch.enclose = Box::new(|_: Option<&tokio::process::Child>| -> Result<Job, &'static str> { Err("trial_process_unconfirmed") });
    let slot = ChildSlot { agent: AgentKind::Grok, key: SlotKey::Conversation(Uuid::new_v4()) };
    let failed = room.coordinator.spawn_acp_with(slot, launch).await;
    assert_eq!(failed.err().as_deref(), Some("trial_process_unconfirmed"));
    assert!(room.coordinator.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&slot), "its record stays");
    assert_eq!(free_slots(&room.coordinator), 1, "the child may be running: its slot is not given back");
    // One more child fits, a second does not.
    let (_opened, _side, _) = open_new(&room, AgentKind::Grok, 7002, "g-1", "1.0.100", json!({})).await;
    let third = room.coordinator.open_acp("main", room.placement, request_of(&room, AgentKind::Grok), || Ok(fake(7003, 73).0)).await;
    assert_eq!(third.err().as_deref(), Some(LIMIT));
}

#[tokio::test]
async fn c3a_s5a_an_open_acp_conversation_does_not_hold_the_last_window_s_close_but_a_slot_being_prepared_does() {
    use super::super::close;
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let exits = |would_exit: bool| {
        let state = room.coordinator.lock();
        let ledger = state.store.as_ref().unwrap();
        let plan = close::Close::prepare(
            |_| None, |_| false, &state.placements, ledger, "main", room.placement, close::Scope::Window, Vec::new(), false,
        ).unwrap();
        plan.check_implicit_exit_with(would_exit, ledger, &|slot| state.direct.acp_preparing(slot))
    };
    assert_eq!(exits(true), Ok(()), "an open conversation of Gemini does not hold the close");
    room.coordinator.lock().direct.acp.get_mut(&shared_gemini()).unwrap().preparing = Some(Uuid::new_v4());
    assert_eq!(exits(true), Err(GEMINI_WAITING), "a handshake under way makes it wait");
    assert_eq!(exits(false), Ok(()), "a close that does not quit holds nothing");
    room.coordinator.lock().direct.acp.get_mut(&shared_gemini()).unwrap().preparing = None;
    assert_eq!(exits(true), Ok(()));
    // The close then stops the child, and the conversation goes with it.
    assert!(room.coordinator.lock().direct.can_unload(opened.tab));
    assert_eq!(close::exit_plan(true, true, true), (true, true), "a close that quits stops what is idle");
    assert_eq!(close::exit_plan(true, true, false), (true, false), "with nothing of Gemini or Grok to stop");
    assert_eq!(close::exit_plan(true, false, true), (true, false), "a close that does not quit stops nothing");
    assert_eq!(close::exit_plan(false, true, true), (true, true), "held by something else: the idle ones are stopped, as before");
    assert_eq!(close::exit_plan(false, false, true), (false, false));
    room.coordinator.stop_idle_for_exit().unwrap();
    assert_eq!(room.processes.calls(), ["ask 7001"]);
    assert!(room.coordinator.lock().direct.live.is_empty() && held(&room).is_empty());
    assert!(room.coordinator.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
}

// ---- C3f1 stage review, round 3, on the door of Gemini and Grok (F1A3-01, 02, 04, 08, 10) ----------
// The same table of requests and the same order of what waits are used here. The child of ACP never says
// that a request is over, so where the counterexample of Codex needs that, the shared door is called as the
// child's resolution would call it.

/// What `send_acp` does before it writes, by hand: the send is begun and its turn is named by mycmux (not yet
/// by the write). Gives the operation and the turn's name.
fn begin_by_hand(room: &Room, opened: &Opened) -> (Uuid, String) {
    let operation = Uuid::new_v4();
    let mut state = room.coordinator.lock();
    let live = state.direct.live.get_mut(&opened.tab).unwrap();
    live.turns.begin(operation, Default::default()).unwrap();
    live.turns.writing(operation).unwrap();
    let turn = live.acp.as_mut().unwrap().begin_turn();
    (operation, turn)
}

/// Runs `f` on the conversation with its peer, the placements and the child's connection, under the lock.
fn on_peer<R>(
    room: &Room, opened: &Opened, f: impl FnOnce(&ServerPeer, &Placements, &mut Live, Option<&Arc<Rpc>>) -> R,
) -> R {
    let mut state = room.coordinator.lock();
    let super::super::Inner { direct, placements, .. } = &mut *state;
    let slot = direct.live[&opened.tab].acp.as_ref().unwrap().slot;
    let (peer, rpc) = (direct.acp[&slot].peer.server().clone(), direct.acp[&slot].rpc.clone());
    let live = direct.live.get_mut(&opened.tab).unwrap();
    f(&peer, &*placements, live, Some(&rpc))
}

fn received(room: &Room, opened: &Opened) -> usize {
    room.coordinator.lock().direct.live[&opened.tab].requests.rows().count()
}

async fn running_turn(room: &Room, opened: &Opened, side: &mut Side) -> Value {
    send(room, opened, "go").await.unwrap();
    prompt_of(side).await
}

#[tokio::test]
async fn c3f1_r3_04_acp_the_late_settle_of_a_finished_send_leaves_the_next_send_s_entries() {
    // F1A3-04: the first send ended; the second one's text and card wait for its turn. A reply that names the
    // first send comes late: it is about the first send, so the second one's entries stay and go out when its
    // turn is named.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let first = Uuid::new_v4();
    room.coordinator.send_acp(owner(&room), opened.reference.clone(), "go".into(), Default::default(), first).await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the first turn ends", || activity(&room, &opened) == "ready").await;
    let (second, turn) = begin_by_hand(&room, &opened);
    assert_eq!(turn, "acp-turn-2");
    side.update("sess-1", chunk("次の本文\n\n")).await;
    side.send(json!({"jsonrpc": "2.0", "id": 4, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("both wait", || {
        let state = room.coordinator.lock();
        let live = &state.direct.live[&opened.tab];
        live.early.len() >= 2 && live.requests.rows().count() == 1
    }).await;
    let before = events(&opened).len();
    on_peer(&room, &opened, |peer, placements, live, rpc| peer.reply_accepted(placements, live, rpc, first, "acp-turn-1"))
        .expect("a reply to a send that ended is not an error");
    assert_eq!(received(&room, &opened), 1, "the second send's card is still on the table");
    assert_eq!(events(&opened).len(), before, "and nothing of it went out");
    on_peer(&room, &opened, |peer, placements, live, rpc| peer.commit_acp_turn(placements, live, rpc, second, &turn, "質問")).unwrap();
    assert_eq!(count(&opened, "approval"), 1, "it goes out when its own turn is named");
    assert_eq!(pending(&room, &opened).len(), 1);
}

#[tokio::test]
async fn c3f1_r3_02_acp_a_prompt_the_child_refuses_ends_the_calls_that_waited_for_it() {
    // F1A3-02: a card waits for the turn to be named, then the child refuses the prompt before anything was
    // committed. The card's call gets an error, and the card leaves the table and is never shown.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let (operation, turn) = begin_by_hand(&room, &opened);
    side.send(json!({"jsonrpc": "2.0", "id": 4, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the card waits", || received(&room, &opened) == 1).await;
    let refused = Err(Failure::NotSent("sample refusal".into()));
    on_peer(&room, &opened, |peer, placements, live, rpc| peer.prompt_reply(placements, live, rpc, operation, &turn, &refused, false));
    assert_eq!(received(&room, &opened), 0, "off the table");
    let frame = side.frame().await;
    assert_eq!(frame["id"], json!(4));
    assert!(frame["error"]["code"].is_i64(), "an error reply: {frame}");
    assert_eq!(count(&opened, "approval"), 0, "never shown");
    assert_eq!(activity(&room, &opened), "ready");
}

#[tokio::test]
async fn c3f1_r3_01_acp_an_id_that_ended_once_is_remembered_when_it_comes_again() {
    // F1A3-01: a card of request id 10 was answered; the next turn's request takes the same id and waits for
    // its turn. A resolution that names neither turn nor item does not close the new round.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let prompt = running_turn(&room, &opened, &mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the first card", || pending(&room, &opened).len() == 1).await;
    let cards = pending(&room, &opened);
    respond(&room, &opened, &cards[0]["requestId"], Answer::Decline).await.unwrap();
    let _ = side.frame().await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    let (operation, turn) = begin_by_hand(&room, &opened);
    side.send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/request_permission", "params": permission("sess-1", "tc-2")})).await;
    until("the second round waits", || received(&room, &opened) == 1).await;
    let resolution = room.coordinator.lock().direct.live.get_mut(&opened.tab).unwrap().requests.resolve(&NativeId::Number(10), None);
    assert_eq!(resolution, Resolution::Ignored, "an old resolution is not this round's");
    on_peer(&room, &opened, |peer, placements, live, rpc| peer.commit_acp_turn(placements, live, rpc, operation, &turn, "次")).unwrap();
    assert_eq!(pending(&room, &opened).len(), 1, "the new round's card is shown and open");
}

#[tokio::test]
async fn c3f1_r3_08_acp_a_card_answered_after_its_version_changed_leaves_no_question_waiting() {
    // F1A3-08: the card's version (its id on the screen) changes; the screen answers the new version. The
    // turn is not awaiting an answer any more.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let _prompt = running_turn(&room, &opened, &mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 5, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    until("the card", || pending(&room, &opened).len() == 1).await;
    assert_eq!(activity(&room, &opened), "awaitingAnswer");
    let revised = {
        let mut state = room.coordinator.lock();
        let live = state.direct.live.get_mut(&opened.tab).unwrap();
        let card = live.requests.cards().next().unwrap().clone();
        live.requests.revise(card.request_id, card.prompt).unwrap()
    };
    respond(&room, &opened, &json!(revised.to_string()), Answer::Decline).await.unwrap();
    let _ = side.frame().await;
    assert_eq!(activity(&room, &opened), "turning", "nothing waits for an answer");
}

#[tokio::test]
async fn c3f1_r3_10_acp_a_request_naming_another_turn_than_the_one_that_runs_is_ended() {
    // F1A3-10: the turn that runs is named; a request comes that is for another turn's name. It is ended
    // before it is taken: the child gets an error, no card is shown.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let _prompt = running_turn(&room, &opened, &mut side).await;
    // The adapter's name for the turn that runs moves on, which the turn the conversation tracks does not.
    room.coordinator.lock().direct.live.get_mut(&opened.tab).unwrap().acp.as_mut().unwrap().begin_turn();
    side.send(json!({"jsonrpc": "2.0", "id": 6, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    let frame = side.frame().await;
    assert_eq!(frame["id"], json!(6));
    assert!(frame["error"]["code"].is_i64(), "an error reply: {frame}");
    assert_eq!((received(&room, &opened), count(&opened, "approval")), (0, 0));
    assert_eq!(activity(&room, &opened), "turning");
}

// ---- C3a step 5, second half: the 120-second mark, resuming and replaying, closing, what is told once ----

/// The handshake of a Gemini that lists the models of its sessions (D25) and can close a session.
fn handshake_with_models() -> Value {
    let mut reply = handshake(AgentKind::Gemini, "1.5.24");
    reply["_meta"] = json!({"modelState": {
        "availableModels": [{"modelId": "g-m1", "name": "Greeting One"}, {"modelId": "g-m2"}], "currentModelId": "g-m1",
    }});
    reply
}

/// A handshake that does not say the agent can close a session.
fn handshake_without_close() -> Value {
    json!({"protocolVersion": 1, "agentInfo": {"name": "sample-agy", "version": "1.5.24"}})
}

/// Opens a conversation on a new fake child whose handshake is `greeting`.
async fn open_with_greeting(room: &Room, agent: AgentKind, pid: u32, session: &str, greeting: Value) -> (Opened, Side, Value) {
    let (launch, side) = fake(pid, 70 + u64::from(pid - 7000));
    let task = start_open(room, agent, Box::new(move || Ok(launch)));
    let (side, initialize) = side.answer(Ok(greeting)).await;
    assert_eq!(initialize["method"], "initialize");
    let (side, new) = side.answer(Ok(json!({"sessionId": session}))).await;
    assert_eq!(new["method"], "session/new");
    let status = task.await.unwrap().expect("the conversation opens");
    (opened_of(room, status, session), side, new)
}

impl Side {
    /// What the child is still sent until its pipe ends (or for a second): the frames, in order.
    async fn rest(&mut self) -> Vec<Value> {
        let mut frames = Vec::new();
        loop {
            let mut line = String::new();
            match tokio::time::timeout(Duration::from_secs(1), self.reader.read_line(&mut line)).await {
                Ok(Ok(read)) if read > 0 => frames.push(serde_json::from_str(&line).unwrap()),
                _ => return frames,
            }
        }
    }
}

fn slot_of(agent: AgentKind, tab: Uuid) -> ChildSlot {
    match agent {
        AgentKind::Grok => ChildSlot { agent, key: SlotKey::Conversation(tab) },
        _ => shared_gemini(),
    }
}

fn version_of(agent: AgentKind) -> &'static str {
    if agent == AgentKind::Grok { "1.0.100" } else { "1.5.24" }
}

fn transcript_of(room: &Room, tab: Uuid) -> Vec<super::super::transcript::Entry> {
    let writer = room.coordinator.lock().store.as_ref().unwrap().transcripts().clone();
    writer.flush();
    super::super::transcript::read(writer.directory(), tab, 0).unwrap()
}

/// A conversation that had one turn and whose child is gone: its session is in the ledger, its turn in the transcript.
async fn stopped_conversation(room: &Room, agent: AgentKind, pid: u32, session: &str) -> Uuid {
    let (opened, mut side, _) = open_new(room, agent, pid, session, version_of(agent), json!({})).await;
    send(room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.update(session, chunk("hi")).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(room, &opened) == "ready").await;
    assert_eq!(transcript_of(room, opened.tab).len(), 3);
    room.coordinator.stop_acp_slot(slot_of(agent, opened.tab)).unwrap();
    assert!(room.coordinator.lock().direct.live.get(&opened.tab).is_none());
    opened.tab
}

/// A conversation record with no child: `session` is what the ledger holds of it.
fn plant(room: &Room, agent: AgentKind, session: Option<&str>) -> Uuid {
    let tab = Uuid::new_v4();
    let mut state = room.coordinator.lock();
    let account = state.store.as_ref().unwrap().view().unwrap().accounts.get(agent).account;
    state.store.as_mut().unwrap().edit(|data| {
        data.conversations.insert(tab, Conversation {
            codex_home: None,
            tab, allocation: Uuid::new_v4(), place: room.place.clone(), cwd: room.folder.clone(), preferences: Default::default(),
            agent, session: session.map(|id| SessionId::Acp(id.to_owned())), draft: String::new(), account, archived: false,
        });
        Ok(())
    }).unwrap();
    tab
}

fn status_of_tab(room: &Room, tab: Uuid) -> Value {
    room.coordinator.conversation_status("main", room.placement, tab, None).unwrap()
}

/// Resumes `tab` on a new fake child: the child answers the handshake with `greeting` and the test reads `session/load`.
/// `open_acp` gives its answer once the load is written; the replay is the test's to play.
async fn resume(
    room: &Room, agent: AgentKind, tab: Uuid, pid: u32, greeting: Value,
) -> (tokio::task::JoinHandle<Result<Value, String>>, Side, Value) {
    let (launch, side) = fake(pid, 70 + u64::from(pid - 7000));
    let (coordinator, placement) = (room.coordinator.clone(), room.placement);
    let mut request = request_of(room, agent);
    request.existing_tab = Some(tab);
    let task = tokio::spawn(async move { coordinator.open_acp("main", placement, request, move || Ok(launch)).await });
    let (mut side, initialize) = side.answer(Ok(greeting)).await;
    assert_eq!(initialize["method"], "initialize");
    let load = side.frame().await;
    (task, side, load)
}

fn user_chunk(text: &str) -> Value {
    json!({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": text}})
}

fn replay_flags(opened: &Opened) -> Vec<(String, bool)> {
    events(opened).iter().filter(|event| event["kind"].as_str().unwrap().starts_with("message"))
        .map(|event| (event["kind"].as_str().unwrap().to_owned(), event["replay"] == json!(true))).collect()
}

fn closing_plan(room: &Room, scope: super::super::close::Scope) -> Uuid {
    use super::super::close;
    let mut state = room.coordinator.lock();
    let super::super::Inner { placements, store, direct, close: slot, .. } = &mut *state;
    let plan = close::Close::prepare_with(
        |_| None, |tab| direct.can_unload(tab), |tab| Ok(direct.is_acp_live(tab)), placements, store.as_ref().unwrap(), "main",
        room.placement, scope, Vec::new(), false,
    ).expect("the close is prepared");
    let operation = plan.operation();
    *slot = Some(plan);
    operation
}

fn pending_closes(room: &Room) -> usize {
    room.coordinator.lock().close.as_ref().unwrap().pending_trial_tabs().count()
}

// ---- 5g: 120 seconds without a notice ------------------------------------------------------------

#[tokio::test]
async fn c3a_s5b_the_clocks_default_to_120_seconds_3_seconds_and_30_seconds() {
    let coordinator = room(&[]).coordinator;
    let state = coordinator.lock();
    assert_eq!(
        (state.silence_wait, state.replay_quiet, state.replay_cap),
        (Duration::from_secs(120), Duration::from_secs(3), Duration::from_secs(30)),
    );
}

#[tokio::test]
async fn c3a_s5b_a_turn_that_hears_nothing_is_marked_and_a_new_notice_takes_the_mark_off() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    room.coordinator.lock().silence_wait = Duration::from_millis(250);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    assert_eq!(status(&room, &opened)["noResponse"], json!(false), "not at once");
    until("the mark is set", || status(&room, &opened)["noResponse"] == json!(true)).await;
    let marks = |opened: &Opened| -> Vec<bool> {
        events(opened).iter().filter(|event| event["kind"] == "noResponse").map(|event| event["silent"].as_bool().unwrap()).collect()
    };
    assert_eq!(marks(&opened), [true]);
    assert!(events(&opened).iter().filter(|event| event["kind"] == "noResponse").all(|event| event["turnId"].is_null()),
        "it is the conversation's own notice");
    assert_eq!(activity(&room, &opened), "turning", "the turn goes on: the person may interrupt");
    side.update("sess-1", chunk("まだ動いています")).await;
    until("the mark is taken off", || status(&room, &opened)["noResponse"] == json!(false)).await;
    assert_eq!(marks(&opened), [true, false]);
    // Silence again after the notice: the mark comes back.
    until("the mark is set again", || status(&room, &opened)["noResponse"] == json!(true)).await;
    assert_eq!(marks(&opened), [true, false, true]);
    // The turn's end takes it off.
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(status(&room, &opened)["noResponse"], json!(false));
    assert_eq!(marks(&opened).last(), Some(&false));
}

#[tokio::test]
async fn c3a_s5b_the_mark_is_not_set_outside_a_turn_or_while_an_answer_is_waited_for() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    // A short wall-clock timeout can expire before the fake child's approval reaches the turn.
    // Drive the same silence check only once each state is established.
    let wait = room.coordinator.lock().silence_wait;
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    assert_eq!(room.coordinator.sweep_silence(Instant::now() + wait), None);
    assert_eq!(status(&room, &opened)["noResponse"], json!(false), "no turn runs");
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/request_permission", "params": permission("sess-1", "tc-1")})).await;
    let card = only_card(&room, &opened).await;
    let waiting = Instant::now();
    for interval in 1..=4 {
        assert_eq!(room.coordinator.sweep_silence(waiting + wait * interval), Some(wait));
        assert_eq!(status(&room, &opened)["noResponse"], json!(false), "the agent waits for the person, not the other way round");
    }
    assert_eq!(count(&opened, "noResponse"), 0);

    let before_answer = Instant::now();
    respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
    let _ = side.frame().await;
    // Resolving the card starts a full interval again, regardless of the time spent waiting.
    room.coordinator.sweep_silence(before_answer + wait - Duration::from_millis(1));
    assert_eq!(status(&room, &opened)["noResponse"], json!(false));
    assert_eq!(count(&opened, "noResponse"), 0);
    room.coordinator.sweep_silence(Instant::now() + wait);
    assert_eq!(status(&room, &opened)["noResponse"], json!(true));
    assert_eq!(count(&opened, "noResponse"), 1);
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
}

#[tokio::test]
async fn c3a_s5b_codex_s_conversation_never_gets_the_mark_and_the_sweep_marks_only_the_acp_turn_that_runs() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let (idle, mut side, _) = open_on(&room, AgentKind::Gemini, side, "sess-2").await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let codex_tab = Uuid::new_v4();
    {
        let mut state = room.coordinator.lock();
        state.direct.live.insert(codex_tab, Live::new(owner(&room), Uuid::new_v4(), codex_tab, "codex-thread".into()));
        let live = state.direct.live.get_mut(&codex_tab).unwrap();
        let operation = Uuid::new_v4();
        live.turns.begin(operation, Default::default()).unwrap();
        live.turns.writing(operation).unwrap();
        live.turns.committed(operation, 0).unwrap();
        live.turns.acknowledge(operation, "codex-turn-1").unwrap();
        assert_eq!(serde_json::to_value(live.turns.activity()).unwrap(), "turning");
    }
    let much_later = Instant::now() + Duration::from_secs(3600);
    room.coordinator.sweep_silence(much_later);
    let state = room.coordinator.lock();
    assert!(state.direct.live[&opened.tab].silent, "the ACP turn that heard nothing is marked");
    assert!(!state.direct.live[&idle.tab].silent, "an idle conversation is not");
    assert!(!state.direct.live[&codex_tab].silent, "Codex's conversation is never marked (D27)");
}

// ---- 5h: the transcript before the child wakes, resuming, replaying -------------------------------

#[tokio::test]
async fn c3a_s5b_the_transcript_is_shown_before_the_child_wakes_and_history_is_the_session_or_the_transcript() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let read = status_of_tab(&room, tab);
    assert_eq!(read["activity"], "stopped");
    assert_eq!(read["hasHistory"], json!(true));
    assert_eq!(read["transcript"], json!([
        {"kind": "user", "text": "go"}, {"kind": "agent", "text": "hi"}, {"kind": "turnEnd", "status": "completed"},
    ]));
    assert!(held(&room).is_empty(), "reading it woke no child");
    // A session in the ledger is history even when nothing was written.
    let with_session = status_of_tab(&room, plant(&room, AgentKind::Gemini, Some("sess-x")));
    assert_eq!((with_session["hasHistory"].clone(), with_session["transcript"].clone()), (json!(true), json!([])));
    // A transcript is history even when the ledger holds no session.
    let transcribed = plant(&room, AgentKind::Grok, None);
    {
        use super::super::transcript::Entry;
        let writer = room.coordinator.lock().store.as_ref().unwrap().transcripts().clone();
        writer.append(transcribed, 0, vec![Entry::User { text: "前の話".into(), cut: false, item_id: None, cancelled: false, turn_id: None }, Entry::TurnEnd { status: "completed".into() }]);
        writer.flush();
    }
    assert_eq!(status_of_tab(&room, transcribed)["hasHistory"], json!(true));
    // Neither: no history.
    let fresh = status_of_tab(&room, plant(&room, AgentKind::Gemini, None));
    assert_eq!((fresh["hasHistory"].clone(), fresh["transcript"].clone()), (json!(false), json!([])));
    assert!(held(&room).is_empty() && room.processes.calls().len() == 1, "only the first conversation's stop was asked");
}

async fn switch_and_resume_twice(agent: AgentKind) {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked), (7003, 73, Ends::WhenAsked)]);
    let session = "same-session";
    let (mut opened, mut side, _) = open_new(&room, agent, 7001, session, version_of(agent), json!({})).await;
    let tab = opened.tab;
    send(&room, &opened, "first").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.update(session, chunk("answer")).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("first turn", || activity(&room, &opened) == "ready").await;

    for (pid, draft) in [(7002, "for B"), (7003, "back to A")] {
        let history = transcript_of(&room, tab);
        assert!(!history.is_empty());
        room.coordinator.save_draft("main", room.placement, tab, draft.into()).unwrap();
        {
            let mut lease = super::super::Lifecycle::acquire_for(&room.coordinator, Some(agent)).unwrap();
            assert!(held(&room).is_empty());
            lease.record_switch_intent().unwrap();
            lease.finish_switch_as(Ok(()), super::super::SwitchOutcome::Changed, |_| {}).unwrap();
        }
        let stopped = status_of_tab(&room, tab);
        assert_eq!(stopped["activity"], "stopped");
        assert_eq!(stopped["draft"], draft);
        assert_eq!(stopped["transcript"], json!(history));
        let (task, child, load) = resume(&room, agent, tab, pid, handshake(agent, version_of(agent))).await;
        side = child;
        assert_eq!(load["method"], "session/load");
        assert_eq!(load["params"]["sessionId"], session);
        let next = opened_of(&room, task.await.unwrap().unwrap(), session);
        assert_eq!(next.tab, tab);
        assert_ne!(next.reference.generation, opened.reference.generation);
        assert!(send(&room, &opened, "stale").await.is_err());
        opened = next;
        side.reply_to(&load, json!({})).await;
        until("the resumed session is ready", || status(&room, &opened)["replaying"] == json!(false)).await;
        assert_eq!(status(&room, &opened)["draft"], draft);
        send(&room, &opened, draft).await.unwrap();
        let prompt = prompt_of(&mut side).await;
        assert_eq!(prompt["params"]["sessionId"], session);
        assert_eq!(prompt["params"]["prompt"][0]["text"], draft);
        side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
        until("new turn", || activity(&room, &opened) == "ready").await;
        let after = transcript_of(&room, tab);
        assert!(after.starts_with(&history) && after.len() > history.len());
    }
}

#[tokio::test]
async fn samehome_gemini_resumes_and_sends_after_each_account_switch() {
    switch_and_resume_twice(AgentKind::Gemini).await;
}

#[tokio::test]
async fn samehome_grok_resumes_and_sends_after_each_account_switch() {
    switch_and_resume_twice(AgentKind::Grok).await;
}

#[tokio::test]
async fn samehome_a_load_requiring_login_keeps_the_agent_specific_guidance() {
    for (agent, error, reason) in [
        (AgentKind::Gemini, json!({"code": -32000, "message": "Authentication required"}), "trial_login_required_gemini"),
        (AgentKind::Grok, json!({"code": -32603, "message": "You are not logged in"}), "trial_login_required_grok"),
    ] {
        let room = room(&[(7001, 71, Ends::WhenAsked)]);
        let tab = plant(&room, agent, Some("same-session"));
        let (task, mut side, load) = resume(&room, agent, tab, 7001, handshake(agent, version_of(agent))).await;
        let opened = opened_of(&room, task.await.unwrap().unwrap(), "same-session");
        assert_eq!(opened.status["replaying"], true);
        side.send(json!({"jsonrpc": "2.0", "id": load["id"], "error": error})).await;
        until("the signed-out child stops", || held(&room).is_empty()).await;
        assert_eq!(status_of_tab(&room, tab)["reason"], reason);
        assert_eq!(events(&opened).last().unwrap()["message"], reason);
        assert_eq!(session_of(&room, tab), Some(SessionId::Acp("same-session".into())));
    }
}

#[tokio::test]
async fn samehome_late_load_refusal_keeps_the_draft_and_history_and_explains_why() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked), (7003, 73, Ends::WhenAsked)]);
    let agent = AgentKind::Gemini;
    let tab = stopped_conversation(&room, agent, 7001, "same-session").await;
    let history = transcript_of(&room, tab);
    room.coordinator.save_draft("main", room.placement, tab, "not sent".into()).unwrap();
    let (task, mut side, load) = resume(&room, agent, tab, 7002, handshake(agent, version_of(agent))).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "same-session");
    assert_eq!(opened.status["replaying"], true);
    side.send(json!({"jsonrpc": "2.0", "id": load["id"], "error": {"code": -32002, "message": "sensitive child error"}})).await;
    until("the rejected session stops", || held(&room).is_empty()).await;
    let stopped = status_of_tab(&room, tab);
    assert_eq!(stopped["activity"], "stopped");
    assert_eq!(stopped["draft"], "not sent");
    assert_eq!(stopped["transcript"], json!(history));
    assert_eq!(stopped["reason"], "trial_resume_refused");
    assert!(!stopped.to_string().contains("sensitive child error"));
    let notices = events(&opened);
    let error = notices.last().unwrap();
    assert_eq!(error["kind"], "error");
    assert_eq!(error["message"], "trial_resume_refused");
    assert_eq!(error["willRetry"], false);
    assert!(!json!(notices).to_string().contains("sensitive child error"));
    let (task, mut side, load) = resume(&room, agent, tab, 7003, handshake(agent, version_of(agent))).await;
    let retry = opened_of(&room, task.await.unwrap().unwrap(), "same-session");
    side.reply_to(&load, json!({})).await;
    until("retry finishes", || status(&room, &retry)["replaying"] == json!(false)).await;
    room.coordinator.stop_acp_slot(slot_of(agent, tab)).unwrap();
    assert!(status_of_tab(&room, tab).get("reason").is_none());
}

#[tokio::test]
async fn c3a_s5b_a_resumed_conversation_loads_its_session_and_marks_what_comes_as_replay_without_writing_it_again() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let written = transcript_of(&room, tab);
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake_with_models()).await;
    assert_eq!(load["method"], "session/load", "an existing conversation is loaded, not opened anew: {load}");
    assert_eq!(load["params"]["sessionId"], "sess-1");
    assert_eq!(load["params"]["cwd"], room.folder.to_string_lossy().as_ref());
    let opened = opened_of(&room, task.await.unwrap().expect("the conversation resumes"), "sess-1");
    assert_eq!(opened.status["replaying"], json!(true), "the live conversation is in place before the replay comes");
    assert_eq!(session_of(&room, tab), Some(SessionId::Acp("sess-1".into())));
    side.update("sess-1", user_chunk("go")).await;
    side.update("sess-1", chunk("hi\n\n")).await;
    side.update("sess-1", chunk("again")).await;
    until("the replay is shown", || count(&opened, "messageStarted") == 2).await;
    assert_eq!(status(&room, &opened)["replaying"], json!(true), "the reply has not come");
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    let flags = replay_flags(&opened);
    assert!(!flags.is_empty() && flags.iter().all(|(_, replay)| *replay), "every replayed notice says so: {flags:?}");
    let completed: Vec<(String, String)> = events(&opened).iter().filter(|event| event["kind"] == "messageCompleted")
        .map(|event| (event["role"].as_str().unwrap().to_owned(), event["text"].as_str().unwrap().to_owned())).collect();
    assert_eq!(completed, [("user".to_owned(), "go".to_owned()), ("assistant".to_owned(), "hi\n\nagain".to_owned())]);
    assert!(events(&opened).iter().filter(|event| event["kind"] == "messageStarted").all(|event| event["turnId"].is_string()));
    assert_eq!(transcript_of(&room, tab), written, "the replay is not written to the transcript again");
    // D25: the handshake's models are the conversation's, the load reply listed none.
    assert_eq!(status(&room, &opened)["models"][0]["id"], "g-m1");
    // The first turn after the replay is a live one: no mark, and it is written.
    send(&room, &opened, "next").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    assert_eq!(prompt["params"]["sessionId"], "sess-1");
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    let started = events(&opened).into_iter().rev().find(|event| event["kind"] == "turnStarted").unwrap();
    assert!(started.get("replay").is_none(), "a live notice has no replay mark: {started}");
    let now = transcript_of(&room, tab);
    assert_eq!(now.len(), written.len() + 2);
    assert_eq!(&now[..written.len()], written.as_slice());
}

#[tokio::test]
async fn c3a_s5b_a_request_that_comes_during_the_replay_is_answered_cancelled_and_joins_no_queue_or_turn_check() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake(AgentKind::Gemini, "1.5.24")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "sess-1");
    side.send(json!({"jsonrpc": "2.0", "id": 9, "method": "session/request_permission", "params": permission("sess-1", "tc-old")})).await;
    side.send(json!({"jsonrpc": "2.0", "id": "q-9", "method": "x.ai/ask_user_question", "params": question("sess-1", "tc-old-2")})).await;
    let (first, second) = (side.frame().await, side.frame().await);
    let by_id = |id: Value| [&first, &second].into_iter().find(|frame| frame["id"] == id).unwrap().clone();
    assert_eq!(by_id(json!(9))["result"], json!({"outcome": {"outcome": "cancelled"}}));
    assert_eq!(by_id(json!("q-9"))["result"], json!({"outcome": "cancelled"}));
    {
        let state = room.coordinator.lock();
        let live = &state.direct.live[&opened.tab];
        assert_eq!((live.early.len(), live.requests.rows().count()), (0, 0), "nothing waits for a turn that is not there");
        assert!(!live.turns.awaiting_acceptance());
    }
    assert_eq!((count(&opened, "approval"), count(&opened, "question")), (0, 0));
    assert_eq!(activity(&room, &opened), "ready");
    assert!(pending(&room, &opened).is_empty());
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    // A turn after it works as ever.
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    assert_eq!(activity(&room, &opened), "turning");
}

#[tokio::test]
async fn c3a_s5b_a_replay_that_has_no_end_signal_ends_after_the_quiet_counted_from_the_last_notice() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Grok, 7001, "g-1").await;
    room.coordinator.lock().replay_quiet = Duration::from_millis(400);
    let (task, mut side, load) = resume(&room, AgentKind::Grok, tab, 7002, handshake(AgentKind::Grok, "1.0.100")).await;
    assert_eq!(load["method"], "session/load");
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "g-1");
    let begun = Instant::now();
    side.update("g-1", chunk("一つ目\n\n")).await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    side.update("g-1", chunk("二つ目")).await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(status(&room, &opened)["replaying"], json!(true), "250 ms after the last notice is not yet quiet");
    until("the quiet ends the replay", || status(&room, &opened)["replaying"] == json!(false)).await;
    assert!(begun.elapsed() >= Duration::from_millis(250 + 380), "counted from the last notice: {:?}", begun.elapsed());
    // Grok never answered: its row is left (one for the connection) and the conversation is open all the same (D23).
    assert_eq!(rpc_of(&room, &opened).pending_for_test(), 1);
    assert!(replay_flags(&opened).iter().all(|(_, replay)| *replay));
    send(&room, &opened, "next").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    assert_eq!(prompt["params"]["sessionId"], "g-1");
}

#[tokio::test]
async fn c3a_s5b_a_replay_that_never_goes_quiet_ends_at_the_cap_and_what_still_comes_is_replay_until_the_first_prompt() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Grok, 7001, "g-1").await;
    {
        let mut state = room.coordinator.lock();
        state.replay_quiet = Duration::from_secs(5);
        state.replay_cap = Duration::from_millis(400);
    }
    let (task, mut side, _load) = resume(&room, AgentKind::Grok, tab, 7002, handshake(AgentKind::Grok, "1.0.100")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "g-1");
    for index in 0..7 {
        side.update("g-1", chunk(&format!("行{index}\n\n"))).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(status(&room, &opened)["replaying"], json!(false), "the cap ended it while notices were still coming");
    side.update("g-1", chunk("最後\n\n")).await;
    until("the last notice is shown", || events(&opened).iter().any(|event| event["text"].as_str().is_some_and(|text| text.contains("最後")))).await;
    assert!(replay_flags(&opened).iter().all(|(_, replay)| *replay), "what came before the first prompt is replay, whatever the end");
}

#[tokio::test]
async fn c3a_s5b_a_replay_of_nothing_leaves_what_was_shown_and_written() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let written = transcript_of(&room, tab);
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake(AgentKind::Gemini, "1.5.24")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "sess-1");
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    // C3a step 6: the end of the replay is told once, with no item; nothing else reached the screen.
    assert_eq!(kinds(&events(&opened)), ["replayEnded"], "no notice replaced anything");
    assert_eq!(events(&opened).len(), 1);
    assert_eq!(events(&opened)[0]["items"], json!(0));
    assert_eq!(transcript_of(&room, tab), written);
    assert_eq!(status(&room, &opened)["hasHistory"], json!(true));
}

#[tokio::test]
async fn c3a_s5b_a_load_the_child_refuses_ends_the_live_conversation_and_stops_a_grok_child_and_the_transcript_stays() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Grok, 7001, "g-1").await;
    let written = transcript_of(&room, tab);
    let (task, mut side, load) = resume(&room, AgentKind::Grok, tab, 7002, handshake(AgentKind::Grok, "1.0.100")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "g-1");
    side.send(json!({"jsonrpc": "2.0", "id": load["id"].clone(), "error": {"code": -32002, "message": "no such session"}})).await;
    until("the conversation is gone", || room.coordinator.lock().direct.live.get(&opened.tab).is_none()).await;
    until("its child is stopped", || held(&room).is_empty()).await;
    let read = status_of_tab(&room, tab);
    assert_eq!(read["activity"], "stopped");
    assert_eq!(read["hasHistory"], json!(true));
    assert_eq!(transcript_of(&room, tab), written);
    assert_eq!(session_of(&room, tab), Some(SessionId::Acp("g-1".into())), "the ledger keeps the session");
}

// ---- 5i: closing ---------------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5b_closing_a_busy_gemini_conversation_interrupts_waits_for_the_end_closes_the_session_and_stops_the_empty_child() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    let operation = closing_plan(&room, super::super::close::Scope::Window);
    assert!(!room.coordinator.lock().direct.can_unload(opened.tab) && room.coordinator.lock().direct.can_close(opened.tab));
    let coordinator = room.coordinator.clone();
    let closing = tokio::spawn(async move { coordinator.unload_close_targets(operation).await });
    let cancel = side.frame().await;
    assert_eq!((cancel["method"].as_str(), cancel["params"]["sessionId"].as_str()), (Some("session/cancel"), Some("sess-1")));
    assert!(cancel.get("id").is_none());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!closing.is_finished(), "the close waits for the turn to settle");
    assert!(room.coordinator.lock().direct.live.contains_key(&opened.tab));
    side.reply_to(&prompt, json!({"stopReason": "cancelled"})).await;
    let close_call = side.frame().await;
    assert_eq!((close_call["method"].as_str(), close_call["params"]["sessionId"].as_str()), (Some("session/close"), Some("sess-1")));
    assert!(close_call.get("id").is_some(), "a call, which the child answers");
    side.reply_to(&close_call, json!({})).await;
    closing.await.unwrap().expect("the close goes through");
    assert!(room.coordinator.lock().direct.live.get(&opened.tab).is_none());
    assert_eq!(pending_closes(&room), 0);
    assert_eq!(room.processes.calls(), ["ask 7001"], "the last conversation of the shared child leaves: the child is stopped");
    assert!(held(&room).is_empty());
}

#[tokio::test]
async fn c3a_s5b_a_gemini_that_did_not_say_it_can_close_a_session_is_only_forgotten_and_its_child_stays_for_the_others() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (first, side, _) = open_with_greeting(&room, AgentKind::Gemini, 7001, "sess-a", handshake_without_close()).await;
    let (second, mut side, _) = open_on(&room, AgentKind::Gemini, side, "sess-b").await;
    let allocation = room.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&first.tab].allocation;
    let operation = closing_plan(&room, super::super::close::Scope::TrialTab { tab_id: first.tab, allocation });
    room.coordinator.unload_close_targets(operation).await.expect("the first conversation is closed");
    side.quiet().await;
    {
        let state = room.coordinator.lock();
        assert!(state.direct.live.get(&first.tab).is_none() && state.direct.live.contains_key(&second.tab));
        assert_eq!(state.direct.acp.keys().copied().collect::<Vec<_>>(), [shared_gemini()], "another conversation is on the child");
    }
    assert!(room.processes.calls().is_empty());
    // The second one is the last: the child goes with it, and still no `session/close` was sent.
    room.coordinator.lock().close = None;
    let allocation = room.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&second.tab].allocation;
    let operation = closing_plan(&room, super::super::close::Scope::TrialTab { tab_id: second.tab, allocation });
    room.coordinator.unload_close_targets(operation).await.expect("the second conversation is closed");
    assert_eq!(room.processes.calls(), ["ask 7001"]);
    assert!(side.rest().await.is_empty(), "nothing was sent to the child but what ended it");
}

#[tokio::test]
async fn c3a_s5b_a_session_close_that_fails_does_not_stop_the_close() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (_opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let operation = closing_plan(&room, super::super::close::Scope::Window);
    let coordinator = room.coordinator.clone();
    let closing = tokio::spawn(async move { coordinator.unload_close_targets(operation).await });
    let call = side.frame().await;
    assert_eq!(call["method"], "session/close");
    side.send(json!({"jsonrpc": "2.0", "id": call["id"].clone(), "error": {"code": -32603, "message": "cannot close"}})).await;
    closing.await.unwrap().expect("the close goes through all the same");
    assert_eq!(pending_closes(&room), 0);
    assert!(room.coordinator.lock().direct.live.is_empty());
    assert_eq!(room.processes.calls(), ["ask 7001"]);
}

#[tokio::test]
async fn c3a_s5b_a_conversation_whose_turn_does_not_settle_is_not_closed_and_the_retry_closes_it_once_it_is_unknown() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    room.coordinator.lock().cancel_wait = Duration::from_millis(250);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let operation = closing_plan(&room, super::super::close::Scope::Window);
    let coordinator = room.coordinator.clone();
    let closing = tokio::spawn(async move { coordinator.unload_close_targets(operation).await });
    assert_eq!(side.frame().await["method"], "session/cancel");
    let refused = closing.await.unwrap();
    assert_eq!(refused.err().as_deref(), Some("trial_cancel_unconfirmed"));
    assert!(room.coordinator.lock().direct.live.contains_key(&opened.tab), "an unsettled conversation is not dropped");
    assert_eq!(pending_closes(&room), 1);
    until("it is unknown", || activity(&room, &opened) == "unknown").await;
    // The retry takes an unknown conversation: there is nothing more to wait for.
    let coordinator = room.coordinator.clone();
    let retry = tokio::spawn(async move { coordinator.unload_close_targets(operation).await });
    let call = side.frame().await;
    assert_eq!(call["method"], "session/close");
    side.reply_to(&call, json!({})).await;
    retry.await.unwrap().expect("the retry closes it");
    assert!(room.coordinator.lock().direct.live.is_empty());
    assert_eq!(pending_closes(&room), 0);
}

#[tokio::test]
async fn c3a_s5b_closing_an_idle_grok_conversation_sends_nothing_and_stops_its_own_child() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g-1", "1.0.100", json!({})).await;
    let operation = closing_plan(&room, super::super::close::Scope::Window);
    room.coordinator.unload_close_targets(operation).await.expect("it closes");
    assert!(room.coordinator.lock().direct.live.get(&opened.tab).is_none());
    assert_eq!(room.processes.calls(), ["ask 7001"]);
    assert!(held(&room).is_empty());
    assert!(side.rest().await.is_empty(), "Grok did not say it can close a session: it is forgotten");
}

#[tokio::test]
async fn c3a_s5b_the_close_takes_a_busy_acp_conversation_and_still_refuses_a_busy_codex_one() {
    use super::super::close;
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let codex_tab = Uuid::new_v4();
    {
        let mut state = room.coordinator.lock();
        let account = state.store.as_ref().unwrap().view().unwrap().accounts.codex.account;
        state.store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(codex_tab, Conversation {
                codex_home: None,
                tab: codex_tab, allocation: Uuid::new_v4(), place: room.place.clone(), cwd: room.folder.clone(),
                preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())),
                draft: String::new(), account, archived: false,
            });
            data.set_codex_child(Some(super::super::store::ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase: Phase::Observed { pid: 4242, birth: 4343 },
                targets: vec![codex_tab], boot_session: None,
            }));
            Ok(())
        }).unwrap();
    }
    let state = room.coordinator.lock();
    let ledger = state.store.as_ref().unwrap();
    // Codex's busy conversation: refused, as before.
    let refused = close::Close::prepare_with(
        |_| None, |_| false, |tab| Ok(state.direct.is_acp_live(tab)), &state.placements, ledger, "main", room.placement,
        close::Scope::TrialTab { tab_id: codex_tab, allocation: ledger.view().unwrap().conversations[&codex_tab].allocation },
        Vec::new(), false,
    ).err();
    assert_eq!(refused, Some("trial_close_conversation_busy"));
    // The ACP conversation that runs a turn is taken (interrupted, settled and closed by the drive), not refused.
    let allocation = ledger.view().unwrap().conversations[&opened.tab].allocation;
    let plan = close::Close::prepare_with(
        |_| None, |tab| state.direct.can_unload(tab), |tab| Ok(state.direct.is_acp_live(tab)), &state.placements, ledger, "main",
        room.placement, close::Scope::TrialTab { tab_id: opened.tab, allocation }, Vec::new(), false,
    ).expect("a busy conversation of Gemini is not refused");
    assert_eq!(plan.pending_trial_tabs().collect::<Vec<_>>(), [opened.tab], "it has to be closed: it is not already stopped");
    assert!(!state.direct.can_unload(opened.tab) && state.direct.can_close(opened.tab));
    assert!(!state.direct.can_close(codex_tab), "Codex's own answer is unchanged");
}

// ---- 5j: what is told once ------------------------------------------------------------------------

#[tokio::test]
async fn c3a_s5b_a_conversation_bound_again_gets_its_models_commands_and_unverified_version_back() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let models = json!({"availableModels": [{"modelId": "m-1", "name": "Model One"}, {"modelId": "m-2"}], "currentModelId": "m-1"});
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "9.9.9", json!({"models": models})).await;
    side.update("sess-1", json!({"sessionUpdate": "available_commands_update", "availableCommands": [{"name": "help", "description": "ヘルプ"}]})).await;
    until("the commands are held", || status(&room, &opened)["slashCommands"].as_array().is_some_and(|list| list.len() == 1)).await;
    // The window that showed it is gone: the same conversation is bound again from `main` with a new subscription.
    room.coordinator.lock().direct.live.get_mut(&opened.tab).unwrap().binding = Binding::new("closed-window", room.placement);
    let again = room.coordinator.conversation_status("main", room.placement, opened.tab, None).unwrap();
    assert_ne!(again["conversation"]["subscriptionId"], opened.status["conversation"]["subscriptionId"], "bound again");
    assert_eq!(again["models"][0]["id"], "m-1");
    assert_eq!(again["models"][1]["id"], "m-2");
    assert_eq!(again["slashCommands"][0]["name"], "help");
    assert_eq!(again["versionUnverified"], "9.9.9");
    assert_eq!(again["verifiedVersion"], json!(false));
    assert_eq!(again["steer"], json!(false));
    assert_eq!((again["noResponse"].clone(), again["replaying"].clone()), (json!(false), json!(false)));
}

#[tokio::test]
async fn c3a_s5b_what_the_handshake_listed_is_copied_into_a_conversation_whose_reply_lists_none() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, _side, _) = open_with_greeting(&room, AgentKind::Gemini, 7001, "sess-1", handshake_with_models()).await;
    let read = status(&room, &opened);
    assert_eq!((read["models"][0]["id"].as_str(), read["models"][1]["id"].as_str()), (Some("g-m1"), Some("g-m2")));
    assert_eq!(read["configuration"]["effective"]["model"], "g-m1");
    // A reply that lists its own models keeps them.
    let room = room_with_models_reply().await;
    assert_eq!(status(&room.0, &room.1)["models"][0]["id"], "m-1");
}

async fn room_with_models_reply() -> (Room, Opened) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (launch, side) = fake(7001, 71);
    let task = start_open(&room, AgentKind::Gemini, Box::new(move || Ok(launch)));
    let (side, _) = side.answer(Ok(handshake_with_models())).await;
    let models = json!({"availableModels": [{"modelId": "m-1"}], "currentModelId": "m-1"});
    let (side, _) = side.answer(Ok(json!({"sessionId": "sess-1", "models": models}))).await;
    let status = task.await.unwrap().expect("the conversation opens");
    let opened = opened_of(&room, status, "sess-1");
    std::mem::forget(side);
    (room, opened)
}

// ---- C3a step 6: the screen opens the ports ------------------------------------------------------------

fn replay_items(opened: &Opened) -> u64 {
    events(opened).iter()
        .filter(|event| event["turnId"].as_str().is_some_and(|turn| turn.starts_with("acp-replay-"))).count() as u64
}

fn replay_ends(opened: &Opened) -> Vec<Value> {
    events(opened).into_iter().filter(|event| event["kind"] == "replayEnded").collect()
}

fn saved_of(room: &Room, tab: Uuid) -> Value {
    status_of_tab(room, tab)["transcript"].clone()
}

fn rows_of(value: &Value) -> usize {
    value.as_array().map_or(0, Vec::len)
}

/// A Gemini conversation with one finished turn whose connection is then lost (its slot is broken).
async fn broken_gemini(room: &Room, pid: u32, session: &str) -> (Opened, Side) {
    let (opened, mut side, _) = open_new(room, AgentKind::Gemini, pid, session, "1.5.24", json!({})).await;
    send(room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.update(session, chunk("hi")).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(room, &opened) == "ready").await;
    rpc_of(room, &opened).lose("sample connection lost");
    assert!(room.coordinator.lock().direct.acp[&shared_gemini()].is_broken());
    (opened, side)
}

#[tokio::test]
async fn c3a_s6_open_acp_stops_a_broken_child_of_another_slot_after_the_gate_and_not_before() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let (gemini, _side) = broken_gemini(&room, 7001, "sess-1").await;
    // A refused start (the boot's gate has every switch off) leaves the broken child alone.
    let open = room.coordinator.lock().gate.clone();
    room.coordinator.lock().gate = room.boot_gate.clone();
    let refused = room.coordinator.open_acp("main", room.placement, request_of(&room, AgentKind::Grok), || Err("no child".into())).await;
    assert_eq!(refused.err().as_deref(), Some("trial_agent_off_grok"));
    assert_eq!(held(&room), [shared_gemini()], "the gate refused before anything was swept");
    assert!(room.processes.calls().is_empty());
    room.coordinator.lock().gate = open;
    // Grok's own start (another slot) sweeps Gemini's broken child before it goes on.
    let (grok, _grok_side, _) = open_new(&room, AgentKind::Grok, 7002, "g-1", "1.0.100", json!({})).await;
    assert_eq!(room.processes.calls(), ["ask 7001"], "only the broken child is asked to end");
    assert_eq!(held(&room), [slot_of(AgentKind::Grok, grok.tab)]);
    // What was bound to the stopped slot leaves the live table; its record and its transcript stay (the state of step 6's record).
    assert!(room.coordinator.lock().direct.live.get(&gemini.tab).is_none());
    let read = status_of_tab(&room, gemini.tab);
    assert_eq!(read["activity"], "stopped");
    assert_eq!(read["hasHistory"], json!(true));
    assert_eq!(rows_of(&read["transcript"]), 3, "user, agent and the end of the turn");
    assert_eq!(session_of(&room, gemini.tab), Some(SessionId::Acp("sess-1".into())));
}

#[tokio::test]
async fn c3a_s6_open_acp_leaves_a_slot_that_is_not_broken_and_a_codex_child() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let (gemini, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let (_grok, _grok_side, _) = open_new(&room, AgentKind::Grok, 7002, "g-1", "1.0.100", json!({})).await;
    assert!(room.processes.calls().is_empty(), "nothing was broken, nothing was stopped");
    assert!(room.coordinator.lock().direct.live.contains_key(&gemini.tab));
    assert_eq!(held(&room).len(), 2);
}

#[tokio::test]
async fn c3a_s6_a_codex_acquisition_stops_a_broken_gemini_slot() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (gemini, _side) = broken_gemini(&room, 7001, "sess-1").await;
    let coordinator = room.coordinator.clone();
    let lease = tokio::task::spawn_blocking(move || super::super::Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)))
        .await.unwrap().expect("Codex's acquisition passes");
    assert_eq!(room.processes.calls(), ["ask 7001"], "the broken slot was stopped by the acquisition");
    assert!(held(&room).is_empty());
    assert!(room.coordinator.lock().direct.live.get(&gemini.tab).is_none());
    assert_eq!(status_of_tab(&room, gemini.tab)["activity"], "stopped");
    drop(lease);
}

#[tokio::test]
async fn c3a_s6_an_acquisition_leaves_a_slot_that_is_not_broken_to_its_own_stop() {
    // Codex's acquisition stops Codex's child and the broken ones; an intact Gemini slot is not its business.
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, _side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let coordinator = room.coordinator.clone();
    let lease = tokio::task::spawn_blocking(move || super::super::Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)))
        .await.unwrap().expect("Codex's acquisition passes");
    assert!(room.processes.calls().is_empty());
    assert!(room.coordinator.lock().direct.live.contains_key(&opened.tab));
    drop(lease);
}

#[tokio::test]
async fn c3a_s6_the_end_of_a_replay_is_told_once_with_the_count_of_its_turn_notices() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake_with_models()).await;
    let opened = opened_of(&room, task.await.unwrap().expect("the conversation resumes"), "sess-1");
    assert!(replay_ends(&opened).is_empty(), "not while the replay is loading");
    side.update("sess-1", user_chunk("go")).await;
    side.update("sess-1", chunk("hi\n\n")).await;
    // Notices of the load without a turn (the commands of the agent) are not counted.
    side.update("sess-1", json!({"sessionUpdate": "available_commands_update", "availableCommands": [{"name": "help", "description": "d"}]})).await;
    side.update("sess-1", chunk("again")).await;
    until("the replay is shown", || count(&opened, "messageStarted") == 2).await;
    assert!(replay_ends(&opened).is_empty());
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    until("the end is told", || !replay_ends(&opened).is_empty()).await;
    let ends = replay_ends(&opened);
    assert_eq!(ends.len(), 1);
    // The notices the stream made of the four chunks (a message's start, its deltas and its completion), counted before
    // the screen's shaper merges deltas (7, read from the first Mac run; the screen shows `replay_items` of them). The
    // commands notice has no turn and is left out: counting it would make 8.
    let items = replay_items(&opened);
    assert!(items >= 4, "the notices of the turn that reached the screen: {items}");
    assert_eq!(ends[0]["items"], json!(7), "{:?}", events(&opened));
    assert!(ends[0]["items"].as_u64().unwrap() >= items);
    assert!(events(&opened).iter().any(|event| event["turnId"].is_null() && event["kind"] != "replayEnded"), "a notice without a turn was there");
    assert!(ends[0]["turnId"].is_null());
    // It is the last thing of the replay, and nothing tells it again (a late notice, a send, another quiet).
    let last = events(&opened).iter().rposition(|event| event["turnId"].as_str().is_some_and(|turn| turn.starts_with("acp-replay-"))).unwrap();
    let at = events(&opened).iter().position(|event| event["kind"] == "replayEnded").unwrap();
    assert!(at > last, "the end comes after the last row");
    send(&room, &opened, "next").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(replay_ends(&opened).len(), 1);
}

#[tokio::test]
async fn c3a_s6_a_replay_that_ends_by_the_quiet_or_the_cap_is_told_once_too() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked), (7003, 73, Ends::WhenAsked), (7004, 74, Ends::WhenAsked)]);
    // The quiet.
    let tab = stopped_conversation(&room, AgentKind::Grok, 7001, "g-1").await;
    room.coordinator.lock().replay_quiet = Duration::from_millis(300);
    let (task, mut side, _load) = resume(&room, AgentKind::Grok, tab, 7002, handshake(AgentKind::Grok, "1.0.100")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "g-1");
    side.update("g-1", chunk("一つ目\n\n")).await;
    until("the quiet ends the replay", || status(&room, &opened)["replaying"] == json!(false)).await;
    until("the end is told", || !replay_ends(&opened).is_empty()).await;
    assert_eq!(replay_ends(&opened).len(), 1);
    assert!(replay_items(&opened) >= 1);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(replay_ends(&opened).len(), 1, "no second end from a later quiet");
    // The cap.
    let tab = stopped_conversation(&room, AgentKind::Grok, 7003, "g-2").await;
    {
        let mut state = room.coordinator.lock();
        state.replay_quiet = Duration::from_secs(5);
        state.replay_cap = Duration::from_millis(300);
    }
    let (task, mut side, _load) = resume(&room, AgentKind::Grok, tab, 7004, handshake(AgentKind::Grok, "1.0.100")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "g-2");
    side.update("g-2", chunk("行\n\n")).await;
    until("the cap ends the replay", || status(&room, &opened)["replaying"] == json!(false)).await;
    until("the end is told", || !replay_ends(&opened).is_empty()).await;
    assert_eq!(replay_ends(&opened).len(), 1);
    assert!(replay_ends(&opened)[0]["items"].as_u64().unwrap() >= replay_items(&opened));
    // What still comes after the cap is a replay row of the same replay: it does not tell the end again.
    side.update("g-2", chunk("最後\n\n")).await;
    until("the last notice is shown", || events(&opened).iter().any(|event| event["text"].as_str().is_some_and(|text| text.contains("最後")))).await;
    assert_eq!(replay_ends(&opened).len(), 1);
}

#[tokio::test]
async fn c3a_s6_a_conversation_opened_anew_has_no_replay_and_tells_no_end() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert!(replay_ends(&opened).is_empty(), "a conversation that was opened anew has no replay");
}

#[tokio::test]
async fn c3a_s6_a_live_conversation_without_replay_rows_reads_the_saved_transcript_up_to_the_count_of_its_opening() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let saved = saved_of(&room, tab);
    assert_eq!(rows_of(&saved), 3);
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake(AgentKind::Gemini, "1.5.24")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "sess-1");
    // While loading.
    assert_eq!(status(&room, &opened)["replaying"], json!(true));
    assert_eq!(status(&room, &opened)["transcript"], saved, "the saved rows are shown while the replay has no rows");
    assert_eq!(status(&room, &opened)["hasHistory"], json!(true));
    // After a replay of nothing.
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    assert_eq!(status(&room, &opened)["transcript"], saved);
    // After a send: the new turn is written to the transcript too, but the status shows the count of the opening.
    send(&room, &opened, "next").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    side.update("sess-1", chunk("more")).await;
    side.reply_to(&prompt, json!({"stopReason": "end_turn"})).await;
    until("the turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(transcript_of(&room, tab).len(), 6, "the live turn is written: user, agent, end");
    assert_eq!(status(&room, &opened)["transcript"], saved, "only the rows of the opening, not the new turn twice");
    // A subscription that is read again reads the same.
    assert_eq!(status(&room, &opened)["transcript"], saved);
}

#[tokio::test]
async fn c3a_s6_a_live_conversation_whose_replay_rows_came_returns_no_saved_transcript() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let tab = stopped_conversation(&room, AgentKind::Gemini, 7001, "sess-1").await;
    let (task, mut side, load) = resume(&room, AgentKind::Gemini, tab, 7002, handshake(AgentKind::Gemini, "1.5.24")).await;
    let opened = opened_of(&room, task.await.unwrap().unwrap(), "sess-1");
    assert_eq!(rows_of(&status(&room, &opened)["transcript"]), 3);
    side.update("sess-1", user_chunk("go")).await;
    side.update("sess-1", chunk("hi")).await;
    until("the replay is shown", || count(&opened, "messageStarted") == 2).await;
    assert_eq!(rows_of(&status(&room, &opened)["transcript"]), 0, "the replay rows replace the saved ones");
    side.reply_to(&load, json!({})).await;
    until("the replay ends", || status(&room, &opened)["replaying"] == json!(false)).await;
    assert_eq!(rows_of(&status(&room, &opened)["transcript"]), 0);
    // A conversation opened anew has none either.
    let (fresh, _side, _) = open_new(&room, AgentKind::Grok, 7003, "g-1", "1.0.100", json!({})).await;
    assert_eq!(rows_of(&status(&room, &fresh)["transcript"]), 0);
}

include!("acp_delivery_tests.rs");

/// The one card, once it is shown.
async fn only_card(room: &Room, opened: &Opened) -> Value {
    until("the card", || pending(room, opened).len() == 1).await;
    pending(room, opened)[0].clone()
}

#[tokio::test]
async fn an_unchecked_version_is_allowed_once_only_for_a_request_read_whole_and_unchanged() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "9.9.9", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let ask = |id: u64, params: Value| json!({"jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params});
    // Something mycmux does not know: the card can only be declined.
    let mut unread = permission("sess-1", "tc-1");
    unread["toolCall"]["sandbox"] = json!(false);
    side.send(ask(1, unread)).await;
    let card = only_card(&room, &opened).await;
    assert_eq!((&card["canAccept"], &card["reason"]), (&json!(false), &json!("確認できない項目があるため、許可できません。")));
    assert!(respond(&room, &opened, &card["requestId"], Answer::Accept).await.is_err());
    respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
    assert_eq!(side.frame().await["result"]["outcome"]["optionId"], "deny");
    // Read whole, then changed by an update while it waits: the button on screen is stale.
    side.send(ask(2, permission("sess-1", "tc-2"))).await;
    let shown = only_card(&room, &opened).await;
    assert_eq!(shown["canAccept"], json!(true));
    side.update("sess-1", json!({"sessionUpdate": "tool_call_update", "toolCallId": "tc-2", "rawInput": {"command": "rm x"}})).await;
    until("the card is taken back", || pending(&room, &opened)[0]["canAccept"] == json!(false)).await;
    let revised = pending(&room, &opened)[0].clone();
    assert_ne!(revised["requestId"], shown["requestId"]);
    assert_eq!(revised["reason"], json!("依頼の内容が途中で変わったため、許可できません。"));
    assert!(respond(&room, &opened, &shown["requestId"], Answer::Accept).await.is_err());
    assert!(respond(&room, &opened, &revised["requestId"], Answer::Accept).await.is_err());
    assert_eq!((count(&opened, "requestResolved"), count(&opened, "approval")), (2, 3));
    respond(&room, &opened, &revised["requestId"], Answer::Decline).await.unwrap();
    assert_eq!(side.frame().await["id"], json!(2));
    // Announced with another command than it asks with.
    side.update("sess-1", json!({"sessionUpdate": "tool_call", "toolCallId": "tc-3", "kind": "execute",
        "rawInput": {"command": "rm y"}})).await;
    side.send(ask(3, permission("sess-1", "tc-3"))).await;
    let card = only_card(&room, &opened).await;
    assert_eq!((&card["canAccept"], &card["reason"]), (&json!(false), &json!("依頼の内容が途中で変わったため、許可できません。")));
}

#[tokio::test]
async fn a_checked_version_is_allowed_once_only_for_a_request_read_whole() {
    for (agent, version) in [(AgentKind::Gemini, "1.5.24"), (AgentKind::Grok, "1.0.100")] {
        let room = room(&[(7001, 71, Ends::WhenAsked)]);
        let (opened, mut side, _) = open_new(&room, agent, 7001, "sess-1", version, json!({})).await;
        assert_eq!(opened.status["verifiedVersion"], json!(true));
        send(&room, &opened, "go").await.unwrap();
        let _prompt = prompt_of(&mut side).await;
        let mut asked = Vec::new();
        for kind in ["read", "delete", "move", "fetch", "other"] {
            let mut params = permission("sess-1", kind);
            params["toolCall"]["kind"] = json!(kind);
            asked.push((params, "確認できない種類の操作なので、許可できません。"));
        }
        let mut elsewhere = permission("sess-1", "tc-cwd");
        elsewhere["toolCall"]["rawInput"]["cwd"] = json!("C:/elsewhere");
        asked.push((elsewhere, "確認できない項目があるため、許可できません。"));
        for (id, (params, why)) in asked.into_iter().enumerate() {
            side.send(json!({"jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params})).await;
            let card = only_card(&room, &opened).await;
            assert_eq!((&card["canAccept"], &card["reason"]), (&json!(false), &json!(why)), "{version} {params}");
            assert!(respond(&room, &opened, &card["requestId"], Answer::Accept).await.is_err());
            respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
            assert_eq!(side.frame().await["result"]["outcome"]["optionId"], "deny");
        }
        side.send(json!({"jsonrpc": "2.0", "id": 90, "method": "session/request_permission", "params": permission("sess-1", "tc-ok")})).await;
        let card = only_card(&room, &opened).await;
        assert_eq!(card["canAccept"], json!(true), "{version}");
        respond(&room, &opened, &card["requestId"], Answer::Accept).await.unwrap();
        assert_eq!(side.frame().await["result"]["outcome"]["optionId"], "allow");
    }
}

#[tokio::test]
async fn a_gemini_question_too_large_for_its_card_can_only_be_declined() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    send(&room, &opened, "go").await.unwrap();
    let _prompt = prompt_of(&mut side).await;
    let id = "interaction_pick";
    let mut params = permission("sess-1", id);
    params["toolCall"] = json!({"toolCallId": id, "name": "ask_user_question", "title": "Pick one",
        "content": [{"type": "content", "content": {"type": "text", "text": "x".repeat(256 * 1024)}}]});
    side.send(json!({"jsonrpc": "2.0", "id": 1, "method": "session/request_permission", "params": params})).await;
    let card = only_card(&room, &opened).await;
    assert_eq!(count(&opened, "approval"), 1);
    assert_eq!(count(&opened, "question"), 0);
    assert_eq!(card["canAccept"], false);
    assert_eq!(card["reason"], "長すぎて画面に全部出せないため、許可できません。");
    assert!(card["questions"].is_null() && card.to_string().len() < 1024);
    let answers = BTreeMap::from([(id.to_owned(), vec!["Allow".to_owned()])]);
    assert!(respond(&room, &opened, &card["requestId"], Answer::Respond { answers }).await.is_err());
    assert!(respond(&room, &opened, &card["requestId"], Answer::Accept).await.is_err());
    respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
    assert_eq!(side.frame().await["result"], json!({"outcome": {"outcome": "cancelled"}}));
}

#[tokio::test]
async fn a_request_too_large_for_its_card_is_still_shown_and_can_be_declined() {
    // The checked version and one that was not.
    for version in ["1.5.24", "9.9.9"] {
        let room = room(&[(7001, 71, Ends::WhenAsked)]);
        let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", version, json!({})).await;
        send(&room, &opened, "go").await.unwrap();
        let _prompt = prompt_of(&mut side).await;
        let large = "x".repeat(300 * 1024);
        let mut change = permission("sess-1", "tc-1");
        change["toolCall"] = json!({"toolCallId": "tc-1", "kind": "edit", "title": "a.ts",
            "content": [{"type": "diff", "path": "a.ts", "oldText": "one\n", "newText": large}]});
        let mut command = permission("sess-1", "tc-2");
        command["toolCall"]["rawInput"]["command"] = json!(large);
        for (id, params) in [(1, change), (2, command)] {
            side.send(json!({"jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params})).await;
            let card = only_card(&room, &opened).await;
            assert_eq!((&card["canAccept"], &card["reason"]),
                (&json!(false), &json!("長すぎて画面に全部出せないため、許可できません。")), "{version}");
            assert!(card.to_string().len() < 1024, "nothing of the content is kept");
            assert!(respond(&room, &opened, &card["requestId"], Answer::Accept).await.is_err());
            respond(&room, &opened, &card["requestId"], Answer::Decline).await.unwrap();
            let reply = side.frame().await;
            assert_eq!((&reply["id"], &reply["result"]["outcome"]["optionId"]), (&json!(id), &json!("deny")), "{reply}");
        }
    }
}
