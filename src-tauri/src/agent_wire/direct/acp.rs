//! The conversations of Gemini and Grok over ACP: opening, sending, answering and interrupting them
//! (C3a step 5a, decisions D5, D7, D9 to D13, D15, D27, D29, D31). A conversation of Gemini or Grok is a `Live`
//! beside Codex's (`Live::acp` is set); its child is one of `Direct::acp` (the shared one for Gemini, its own
//! for Grok). The frames of a child come to `AcpPeer`, which gives them to the conversation they belong to and
//! shows them through the same door as Codex's (`ServerPeer::publish`, `settle`, the order queue `Live::early`).
use super::super::acp_child::{acp_agent, child_slot, locate, Launch};
use super::super::acp_port::{self, Agent, Announced, GrokTurnEnd, Session, TurnStream};
use super::super::interactions::Material;
use super::super::slots::ChildSlot;
use super::super::Inner;
use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// How many ended prompts' ids are kept, to tell a late `turn_completed` of an ended turn from a new one's (D11).
const ENDED_PROMPTS: usize = 8;

/// What a conversation of Gemini or Grok keeps beyond what Codex's keeps.
pub(in crate::agent_wire) struct AcpState {
    pub(in crate::agent_wire) slot: ChildSlot,
    /// The turns sent on this conversation; mycmux names them `acp-turn-<n>` (D9), the child names none.
    turns: u64,
    /// The turn that runs (named, or being sent), and the last one that ended.
    current: Option<String>,
    last: Option<String>,
    /// The turn a `session/cancel` was written for and that has not ended since (D27).
    cancel: Option<String>,
    /// The prompt ids of the turns that ended (Grok), so that a second signal of an ended turn is not a new end.
    ended_prompts: VecDeque<String>,
    /// One for the conversation, never reset: its item ids (`acp-<n>`) stay unique across turns.
    stream: TurnStream,
    session: Session,
    models: Vec<ModelChoice>,
    commands: Vec<SlashCommand>,
    /// The agent's version, when it is not the one the shapes were checked with (`"unknown"` when it gave none).
    unverified: Option<String>,
    /// The latest tool calls the agent announced, for the approval that follows one.
    announced: Announced,
    /// The replay of `session/load` a resumed conversation was opened with; none for one opened new, and none once its
    /// first prompt is written (5h, DESIGN-C3 §3.3: what comes before it is all replay, whatever ended the wait).
    replay: Option<Replay>,
    /// How many rows of the saved transcript the conversation had when it was resumed (0 for one opened new). They are
    /// shown while no replay row has come (C3a step 6); the turns sent after it are written to the transcript too, and
    /// the count keeps them out of what is shown twice.
    saved: usize,
    /// The replayed notices that carry a turn (`acp-replay-<n>`), counted for good: the end of the replay tells it, and
    /// the saved rows are no longer shown once it is not 0. It outlives `replay`, which a first prompt takes away.
    replayed: u64,
}

enum Release {
    Close,
    FailedLoad(Option<&'static str>),
}

/// What a resumed conversation keeps of its replay (D23, D26).
struct Replay {
    // Keep the identity of this load across window subscription changes.
    initial_subscription: Uuid,
    /// When `session/load` was written, and when the last replayed notice came (or the same time, with none).
    started: Instant,
    last: Instant,
    /// The end (the reply, the quiet, the cap) has not come yet: the send waits for it.
    loading: bool,
    /// The replayed notices are shown under `acp-replay-<turn>`; a user's message that follows anything else begins the
    /// next one. The child names no turn, and these are not the turns mycmux numbers for the sends (`acp-turn-<n>`).
    turn: u64,
    seen_other: bool,
}

impl Direct {
    fn replay_target(&self, reference: &ConversationRef) -> Option<&Live> {
        let live = self.delivery_target(reference)?;
        let replay = live.acp.as_ref()?.replay.as_ref()?;
        (replay.initial_subscription == reference.subscription_id).then_some(live)
    }
}

impl Replay {
    fn new(now: Instant, initial_subscription: Uuid) -> Self {
        Self { initial_subscription, started: now, last: now, loading: true, turn: 1, seen_other: false }
    }

    /// The write of `session/load` is done: the quiet and the cap count from here.
    fn sent(&mut self, now: Instant) {
        self.started = now;
        self.last = now;
    }

    fn turn_name(&self) -> String {
        format!("acp-replay-{}", self.turn)
    }

    fn turn_for(&mut self, notice: &Notice) -> String {
        match notice {
            Notice::MessageStarted { role: Role::User, .. } => {
                if self.seen_other {
                    self.turn += 1;
                    self.seen_other = false;
                }
            }
            Notice::MessageDelta { .. } | Notice::MessageCompleted { role: Role::User, .. } => {}
            _ => self.seen_other = true,
        }
        self.turn_name()
    }
}

impl AcpState {
    /// The conversation's notices are a replay now (`session/load`, until the first prompt is written).
    pub(in crate::agent_wire) fn replaying(&self) -> bool {
        self.replay.is_some()
    }

    /// The replay has not ended (no reply, no quiet, no cap yet): a send waits for it.
    fn loading(&self) -> bool {
        self.replay.as_ref().is_some_and(|replay| replay.loading)
    }
}

impl AcpState {
    fn new(slot: ChildSlot, unverified: Option<String>) -> Self {
        Self {
            slot, turns: 0, current: None, last: None, cancel: None, ended_prompts: VecDeque::new(),
            stream: TurnStream::new(), session: Session::default(), models: Vec::new(), commands: Vec::new(), unverified,
            announced: Announced::default(), replay: None, saved: 0, replayed: 0,
        }
    }

    /// How many rows of the saved transcript the status shows: while no replay row has come, those the conversation had
    /// when it was resumed; none once one has (the replay's own rows replace them).
    pub(super) fn saved_limit(&self) -> Option<usize> {
        (self.replayed == 0).then_some(self.saved)
    }

    /// The next turn's name; it runs from now (until it ends or its send is taken back).
    pub(super) fn begin_turn(&mut self) -> String {
        self.turns += 1;
        let turn = format!("acp-turn-{}", self.turns);
        self.current = Some(turn.clone());
        turn
    }

    /// The send was refused before anything was written: the name is given back.
    fn rollback(&mut self, turn: &str) {
        if self.current.as_deref() == Some(turn) {
            self.current = None;
            if turn == format!("acp-turn-{}", self.turns) {
                self.turns -= 1;
            }
        }
    }

    /// The turn ends here, once: false when it ended already (the other of the reply and Grok's own signal).
    fn end(&mut self, turn: &str, prompt: Option<String>) -> bool {
        if let Some(prompt) = prompt {
            self.remember(prompt);
        }
        if self.current.as_deref() != Some(turn) {
            return false;
        }
        self.current = None;
        self.last = Some(turn.to_owned());
        if self.cancel.as_deref() == Some(turn) {
            self.cancel = None;
        }
        true
    }

    fn remember(&mut self, prompt: String) {
        if self.ended_prompts.contains(&prompt) {
            return;
        }
        if self.ended_prompts.len() >= ENDED_PROMPTS {
            self.ended_prompts.pop_front();
        }
        self.ended_prompts.push_back(prompt);
    }

    /// What the status read tells beyond Codex's (D13, D31, 5f): the version is shown and never refuses, the models
    /// and commands the agent listed, and that a running turn cannot be steered.
    pub(super) fn add_to_status(&self, status: &mut Value) {
        status["verifiedVersion"] = json!(self.unverified.is_none());
        status["versionUnverified"] = json!(self.unverified);
        status["steer"] = json!(false);
        status["models"] = json!(self.models);
        status["slashCommands"] = json!(self.commands);
    }
}

/// What a notice of the session leaves in the state (the models, the commands and the settings the agent said).
fn absorb(live: &mut Live, notice: &Notice) {
    match notice {
        Notice::ConfigurationChanged { configuration } => live.turns.configuration.effective = configuration.effective.clone(),
        Notice::ModelsAvailable { models } => {
            if let Some(acp) = live.acp.as_mut() {
                acp.models.clone_from(models);
            }
        }
        Notice::SlashCommands { commands } => {
            if let Some(acp) = live.acp.as_mut() {
                acp.commands.clone_from(commands);
            }
        }
        _ => {}
    }
}

/// The agent of a conversation of Gemini or Grok.
fn agent_of(live: &Live) -> Option<Agent> {
    match live.port {
        Port::Acp(agent) => Some(agent),
        Port::Codex | Port::Claude => None,
    }
}

fn status_value(live: &Live, cwd: String, draft: &str) -> Value {
    let mut status = json!(live.status(cwd, None));
    status["draft"] = json!(draft);
    status["hasHistory"] = json!(true);
    add_acp_status(live, &mut status);
    status
}

/// What the status read of a conversation of Gemini or Grok tells beyond Codex's: what `AcpState` holds (the version,
/// the models, the commands), whether a running turn has heard nothing for 120 seconds, and whether the replay of a
/// resumed conversation has not ended (5g, 5h, 5j). Every read of a live conversation takes it from here, so a
/// conversation bound again to a window gets the same (D25, SB-06).
pub(super) fn add_acp_status(live: &Live, status: &mut Value) {
    if let Some(acp) = &live.acp {
        acp.add_to_status(status);
        status["noResponse"] = json!(live.silent);
        status["replaying"] = json!(acp.loading());
    }
}

/// Pins the shape of a write guard, which a closure bound to a name cannot infer.
fn guard<F>(check: F) -> F
where
    F: FnMut(usize, &mut rpc::WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
{
    check
}

/// What a start of a conversation of Gemini or Grok is asked for.
pub(in crate::agent_wire) struct AcpOpen {
    pub agent: AgentKind,
    pub place: Place,
    pub existing_tab: Option<Uuid>,
    pub operation: Uuid,
    pub draft: Option<String>,
    pub preferences: Preferences,
}

/// The frames of one ACP child, given to the conversations that are its own.
pub(in crate::agent_wire) struct AcpPeer {
    runtime: Weak<Runtime>,
    slot: ChildSlot,
    generation: Uuid,
    server: ServerPeer,
}

impl AcpPeer {
    pub(in crate::agent_wire) fn new(
        runtime: Weak<Runtime>, slot: ChildSlot, generation: Uuid, screen: Option<Arc<dyn Screen>>,
        transcripts: Option<transcript::Writer>,
    ) -> Self {
        Self { runtime: runtime.clone(), slot, generation, server: ServerPeer { runtime, screen, generation, transcripts } }
    }

    pub(super) fn server(&self) -> &ServerPeer {
        &self.server
    }

    /// The conversation of this child that has `session`.
    fn live<'a>(&self, direct: &'a mut Direct, session: &str) -> Option<&'a mut Live> {
        direct.live.values_mut().find(|row| row.reference.generation == self.generation && row.acp.is_some()
            && row.reference.thread_id == session)
    }

    fn rpc(&self, direct: &Direct) -> Option<Arc<Rpc>> {
        direct.acp.get(&self.slot).filter(|connection| connection.generation == self.generation).map(|connection| connection.rpc.clone())
    }
}

impl Peer for AcpPeer {
    fn notification(&self, method: &str, params: &Value) -> Result<(), String> {
        let Some(runtime) = self.runtime.upgrade() else { return Ok(()); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let Inner { direct, placements, .. } = &mut *state;
        // Grok's setup phases belong to the connection, not to a conversation (D29); its server list is dropped.
        if let Some(setup) = acp_port::grok_setup(method, params) {
            if let Some(connection) = direct.acp.get_mut(&self.slot).filter(|connection| connection.generation == self.generation) {
                connection.setup = Some(setup.phase);
            }
            return Ok(());
        }
        if method == "_x.ai/mcp/servers_updated" {
            return Ok(());
        }
        let rpc = self.rpc(direct);
        if let Some(end) = acp_port::grok_turn_end(method, params) {
            if let Some(live) = self.live(direct, &end.session_id) {
                self.server.heard(placements, live);
                self.server.grok_turn_ended(placements, live, rpc.as_ref(), end);
            }
            return Ok(());
        }
        if method != "session/update" {
            return Ok(());
        }
        let Some(session) = params["sessionId"].as_str() else { return Ok(()); };
        let Some(live) = self.live(direct, session) else { return Ok(()); };
        self.server.heard(placements, live);
        self.server.acp_update(placements, live, rpc.as_ref(), &params["update"])
    }

    fn request(&self, method: &str, params: &Value, id: &Value) -> Option<Value> {
        let reject = || Some(rpc::rpc_error(id, -32601, "Unsupported request"));
        let ask = acp_port::is_ask_user_question(method);
        if !ask && method != "session/request_permission" {
            return reject();
        }
        let Some(runtime) = self.runtime.upgrade() else { return reject(); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let Inner { direct, placements, .. } = &mut *state;
        let rpc = self.rpc(direct);
        // A question may come wrapped (`{"method": …, "params": {…}}`).
        let session = params["sessionId"].as_str().or_else(|| params["params"]["sessionId"].as_str());
        let Some(session) = session else { return reject(); };
        let Some(live) = self.live(direct, session) else { return reject(); };
        // A request that comes with a replay is history that nobody can answer: it is ended "cancelled", and it joins
        // neither the order queue nor the turn checks (D26).
        if live.acp.as_ref().is_some_and(AcpState::replaying) {
            return Some(if ask {
                json!({"id": id, "result": {"outcome": "cancelled"}})
            } else {
                json!({"id": id, "result": acp_port::cancelled()})
            });
        }
        self.server.heard(placements, live);
        let (Some(agent), Some(native)) = (agent_of(live), NativeId::parse(id)) else { return reject(); };
        // A request that cannot be shown whole is answered "cancelled" (the child does not wait for it).
        let (prompt, item, material) = if ask {
            let Some(request) = acp_port::ask_user_question(method, params) else {
                return Some(json!({"id": id, "result": {"outcome": "cancelled"}}));
            };
            (request.prompt.clone(), request.item_id.clone(), Material::Ask(request))
        } else {
            let Some(mut request) = acp_port::permission(agent, params) else {
                return Some(json!({"id": id, "result": acp_port::cancelled()}));
            };
            let announced = live.acp.as_ref().and_then(|acp| acp.announced.of(&request.item_id));
            acp_port::hold_unread(agent, params, announced, &mut request);
            (request.prompt.clone(), request.item_id.clone(), Material::Permission(request))
        };
        // Text held for its paragraph goes out before the approval (the stream's own flush), then the card.
        let (flushed, turn) = match live.acp.as_mut() {
            Some(acp) => {
                let flushed = if acp.current.is_some() { acp.stream.flush() } else { Vec::new() };
                (flushed, acp.current.clone().or_else(|| acp.last.clone()).unwrap_or_else(|| "acp-turn-0".to_owned()))
            }
            None => return reject(),
        };
        for notice in flushed {
            let _ = self.server.route(placements, live, rpc.as_ref(), &turn, notice, Progress::Delta(String::new()));
        }
        let question = matches!(&prompt, Prompt::Question { .. });
        let origin = Origin { turn: turn.clone(), item };
        // The turn may not be named yet: the card waits behind what came before it (the same order queue as Codex's).
        if live.turns.awaiting_acceptance() {
            let Some(operation) = live.turns.active_operation() else { return reject(); };
            if live.early.len_of(operation) >= MAX_EARLY_NOTICES {
                return Some(rpc::rpc_error(id, -32600, "Request capacity reached"));
            }
            if live.requests.add_tentative_material(native.clone(), origin, prompt, material).is_err() {
                return Some(rpc::rpc_error(id, -32600, "Unconfirmed request"));
            }
            live.early.push(operation, turn, Queued::Card(native));
            return None;
        }
        // A request for another turn than the one that is named is ended before it is taken (F1A3-10).
        if live.names_another_turn(&turn) {
            return Some(rpc::rpc_error(id, -32600, "Unconfirmed request"));
        }
        let Ok(request) = live.requests.add_material(native, origin, prompt, material) else {
            return Some(rpc::rpc_error(id, -32600, "Unconfirmed request"));
        };
        let Some(receipt) = live.requests.receipt_of_card(request) else { return reject(); };
        let _ = live.turns.notice(&turn, Progress::Question(receipt.to_string()));
        let Some(card) = live.requests.card(request).cloned() else { return reject(); };
        let notice = if question { Notice::Question { request: card } } else { Notice::Approval { request: card } };
        self.server.publish(placements, live, Some(turn), notice);
        None
    }

    fn lost(&self, _reason: &str) {
        let Some(runtime) = self.runtime.upgrade() else { return; };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let Inner { direct, placements, .. } = &mut *state;
        direct.mark_slot_uncertain(self.slot, self.generation);
        for live in direct.live.values_mut().filter(|live| live.reference.generation == self.generation && live.acp.is_some()) {
            live.turns.lost();
            self.server.publish(placements, live, None, Notice::Error {
                message: "trial_connection_unconfirmed".into(), code: None, will_retry: false,
            });
        }
    }
}

impl ServerPeer {
    /// The turn's send reached the child: its name is accepted, the turn and the user's own message are shown
    /// (D10), and what came before this moment is shown after them (D9). The guard of the send calls this
    /// at the flush that commits the frame, under the lock.
    pub(super) fn commit_acp_turn(
        &self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid, turn: &str, text: &str,
    ) -> Result<(), Failure> {
        if live.acp.as_ref().is_some_and(AcpState::replaying) {
            // What came before the first prompt is the replay's and goes out first; from here the notices are live.
            self.close_replay(placements, live, true);
        }
        live.heard = Instant::now();
        live.turns.committed(operation, live.journal.sequence).map_err(blocked)?;
        live.turns.acknowledge(operation, turn).map_err(blocked)?;
        let item = format!("acp-user-{}", live.acp.as_ref().map_or(0, |acp| acp.turns));
        let turn_id = Some(turn.to_owned());
        self.publish(placements, live, turn_id.clone(), Notice::TurnStarted);
        self.publish(placements, live, turn_id.clone(), Notice::MessageStarted { item_id: item.clone(), role: Role::User });
        self.publish(placements, live, turn_id, Notice::MessageCompleted {
            item_id: item, role: Role::User, text: text.to_owned(), cleared: false,
        });
        self.settle(placements, live, rpc, operation, turn);
        Ok(())
    }

    /// A notice of a turn: shown now, or kept behind what came before it while the turn is not named yet.
    fn route(
        &self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, turn: &str, notice: Notice, progress: Progress,
    ) -> Result<(), String> {
        let operation = live.turns.active_operation();
        let awaiting = live.turns.awaiting_acceptance();
        let result = live.turns.notice(turn, progress).map_err(|error| format!("{error:?}"))?;
        let named_now = awaiting && operation.is_some_and(|operation| live.turns.turn_named(operation).as_deref() == Some(turn));
        if result.is_empty() && !named_now {
            if let (true, Some(operation)) = (awaiting, operation) {
                if live.early.len_of(operation) >= MAX_EARLY_NOTICES
                    || serde_json::to_vec(&notice).map_or(true, |body| body.len() > 16 * 1024)
                {
                    return Err("trial_early_notices_capacity".into());
                }
                live.early.push(operation, turn.to_owned(), Queued::Notice(notice));
            }
            return Ok(());
        }
        if let Some(operation) = operation {
            self.settle(placements, live, rpc, operation, turn);
        }
        self.publish(placements, live, Some(turn.to_owned()), notice);
        Ok(())
    }

    /// One `session/update` of a conversation: what a turn shows goes to the turn that runs, and what outlives
    /// a turn (commands, settings, the context used) is the conversation's own notice, with no turn (D9, D31).
    fn acp_update(
        &self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, update: &Value,
    ) -> Result<(), String> {
        let Some(acp) = live.acp.as_mut() else { return Ok(()); };
        if acp.replay.is_some() {
            return self.replay_update(placements, live, update);
        }
        let turn = acp.current.clone();
        if matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
            acp.announced.note(update);
            // A card still waiting for this call no longer says what would run.
            for (previous, request) in live.requests.withdraw_moved(update) {
                self.publish(placements, live, turn.clone(), Notice::RequestResolved { request_id: previous, source: None });
                self.publish(placements, live, turn.clone(), Notice::Approval { request });
            }
        }
        let Some(acp) = live.acp.as_mut() else { return Ok(()); };
        // Outside a turn only the context numbers are kept for the turn after; a message or a tool is not shown.
        let streamed = if turn.is_some() || update["sessionUpdate"] == "usage_update" { acp.stream.update(update) } else { Vec::new() };
        let session = acp.session.update(update);
        for notice in &session {
            absorb(live, notice);
        }
        match turn {
            Some(turn) => {
                for notice in streamed.into_iter().chain(session) {
                    self.route(placements, live, rpc, &turn, notice, Progress::Delta(String::new()))?;
                }
            }
            None => {
                for notice in session {
                    self.publish(placements, live, None, notice);
                }
            }
        }
        Ok(())
    }

    /// One `session/update` of a replay (D26): shown under the replay's own turns, marked as replay, with no order queue
    /// and no turn check; what a session says besides (commands, settings, context) is held as ever.
    fn replay_update(&self, placements: &Placements, live: &mut Live, update: &Value) -> Result<(), String> {
        let Some(acp) = live.acp.as_mut() else { return Ok(()); };
        let streamed = acp.stream.update(update);
        let session = acp.session.update(update);
        let mut shown = Vec::new();
        if let Some(replay) = acp.replay.as_mut() {
            replay.last = Instant::now();
            for notice in streamed {
                let turn = replay.turn_for(&notice);
                shown.push((turn, notice));
            }
            acp.replayed += shown.len() as u64;
        }
        for notice in &session {
            absorb(live, notice);
        }
        for (turn, notice) in shown {
            self.publish(placements, live, Some(turn), notice);
        }
        for notice in session {
            self.publish(placements, live, None, notice);
        }
        Ok(())
    }

    /// The replay is over for the send (the reply, the quiet, the cap), or the first prompt is written (`finished`).
    /// The text a replay left open is closed under the replay's own turn first, still marked as replay.
    fn close_replay(&self, placements: &Placements, live: &mut Live, finished: bool) {
        let Some(acp) = live.acp.as_mut() else { return; };
        let flushed = acp.stream.flush();
        let turn = acp.replay.as_ref().map(Replay::turn_name);
        if turn.is_some() {
            acp.replayed += flushed.len() as u64;
        }
        for notice in flushed {
            self.publish(placements, live, turn.clone(), notice);
        }
        let mut ended = None;
        if let Some(acp) = live.acp.as_mut() {
            if finished {
                acp.replay = None;
            } else if let Some(replay) = acp.replay.as_mut() {
                // The end is told once, when `loading` turns off: the quiet, the cap and the reply each come here.
                if replay.loading {
                    ended = Some(acp.replayed);
                }
                replay.loading = false;
            }
        }
        if let Some(items) = ended {
            self.publish(placements, live, None, Notice::ReplayEnded { items });
        }
    }

    /// The reply of `session/load`: what it says of the session (settings, models) is held, and the replay is over.
    fn load_replied(&self, placements: &Placements, live: &mut Live, body: &Value) {
        let notices = live.acp.as_mut().map(|acp| acp.session.reply(body)).unwrap_or_default();
        for notice in notices {
            absorb(live, &notice);
            self.publish(placements, live, None, notice);
        }
        self.close_replay(placements, live, false);
    }

    /// The child said something about this conversation: the 120 seconds count from now, and a mark that was set
    /// is taken off (5g).
    fn heard(&self, placements: &Placements, live: &mut Live) {
        live.heard = Instant::now();
        self.clear_silence(placements, live);
    }

    fn clear_silence(&self, placements: &Placements, live: &mut Live) {
        if live.silent {
            live.silent = false;
            self.publish(placements, live, None, Notice::NoResponse { silent: false });
        }
    }

    /// Grok says a turn is over (`turn_completed`): the turn that runs ends here, unless this id ended one
    /// already (D11). Gemini has no such signal; its turn ends with its reply.
    fn grok_turn_ended(&self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, end: GrokTurnEnd) {
        if agent_of(live) != Some(Agent::Grok) {
            return;
        }
        let Some(acp) = live.acp.as_mut() else { return; };
        if acp.ended_prompts.contains(&end.prompt_id) {
            return;
        }
        let Some(turn) = acp.current.clone() else {
            acp.remember(end.prompt_id);
            return;
        };
        self.finish_turn(placements, live, rpc, &turn, end.stop_reason.as_deref(), None, Some(end.prompt_id));
    }

    /// The end of a turn, from whichever of its two signals comes first; the other finds it ended and does nothing.
    fn finish_turn(
        &self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, turn: &str, stop_reason: Option<&str>,
        usage: Option<&Value>, prompt: Option<String>,
    ) {
        let Some(acp) = live.acp.as_mut() else { return; };
        if !acp.end(turn, prompt) {
            return;
        }
        let finished = acp.stream.finish(stop_reason, usage);
        self.clear_silence(placements, live);
        for notice in finished {
            let progress = match &notice {
                Notice::TurnCompleted { status } => Progress::Completed(status.clone()),
                _ => Progress::Delta(String::new()),
            };
            let _ = self.route(placements, live, rpc, turn, notice, progress);
        }
    }

    /// The reply of `session/prompt` (or the failure that ends it): the turn ends, or its send is taken back.
    pub(super) fn prompt_reply(
        &self, placements: &Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid, turn: &str,
        reply: &rpc::Reply, committed: bool,
    ) {
        match reply {
            Ok(body) => {
                let prompt = ["promptId", "prompt_id"].iter().find_map(|key| body[*key].as_str())
                    .or_else(|| body["_meta"]["promptId"].as_str()).map(str::to_owned);
                self.finish_turn(placements, live, rpc, turn, body["stopReason"].as_str(), body.get("usage"), prompt);
            }
            // The write never committed and the child refused or never got it: the send is taken back.
            Err(Failure::NotSent(_) | Failure::Rejected { .. }) if !committed => {
                if Self::refuse_start(live, rpc, operation).is_ok() {
                    if let Some(acp) = live.acp.as_mut() {
                        acp.rollback(turn);
                    }
                } else {
                    let _ = live.turns.timeout(operation);
                }
            }
            // The child took the prompt and then refused it: the turn ends as failed, with the child's sentence.
            Err(Failure::Rejected { code, message, .. }) => {
                let error = acp_port::error_notice(&json!({"code": code, "message": message}));
                let _ = self.route(placements, live, rpc, turn, error, Progress::Delta(String::new()));
                self.finish_turn(placements, live, rpc, turn, None, None, None);
            }
            // The outcome is not known: the connection's own loss (`lost`) says so.
            Err(_) => {
                let _ = live.turns.timeout(operation);
            }
        }
    }
}

impl Coordinator {
    /// Marks the conversations of Gemini and Grok whose running turn has heard nothing for `silence_wait` by `now`
    /// (5g). Gives the time until the next one falls due. The task of a turn (`watch_silence`) looks at its own
    /// conversation; this is the same look at every conversation at once, for the tests.
    #[cfg(test)]
    pub(in crate::agent_wire) fn sweep_silence(&self, now: Instant) -> Option<Duration> {
        let tabs: Vec<Uuid> = self.lock().direct.live.keys().copied().collect();
        tabs.into_iter().filter_map(|tab| self.check_silence(tab, now)).min()
    }

    /// One conversation's turn against the clock (D27): `Some` is when to look again, `None` that there is nothing
    /// to watch for (no turn runs, or it is not a conversation of Gemini or Grok). A question or an approval that
    /// waits is the person's to answer, so the agent is not silent then; the count starts again once it is answered.
    fn check_silence(&self, tab: Uuid, now: Instant) -> Option<Duration> {
        let mut state = self.lock();
        let wait = state.silence_wait;
        let Inner { direct, placements, .. } = &mut *state;
        let peer = direct.live.get(&tab)?.acp.as_ref().and_then(|acp| direct.acp.get(&acp.slot))
            .map(|connection| connection.peer.server().clone());
        let live = direct.live.get_mut(&tab)?;
        // Only a conversation of Gemini or Grok is ever marked: Codex's has no such mark (D27).
        if live.acp.is_none() { return None; }
        match live.turns.activity() {
            Activity::Turning => {}
            Activity::AwaitingAnswer | Activity::Sending => {
                live.heard = now;
                return Some(wait);
            }
            _ => return None,
        }
        if live.requests.cards().next().is_some() {
            live.heard = now;
            return Some(wait);
        }
        let due = live.heard + wait;
        if now < due {
            return Some(due.saturating_duration_since(now));
        }
        if !live.silent {
            live.silent = true;
            if let Some(peer) = peer {
                peer.publish(placements, live, None, Notice::NoResponse { silent: true });
            }
        }
        Some(wait)
    }

    /// One resident task for a turn that was sent: it looks at the clock until the turn is over.
    fn watch_silence(&self, tab: Uuid) {
        let coordinator = self.clone();
        tokio::spawn(async move {
            while let Some(after) = coordinator.check_silence(tab, Instant::now()) {
                tokio::time::sleep(after.max(Duration::from_millis(10))).await;
            }
        });
    }

    /// One resident task for a replay that has no end of its own: the quiet and the cap are looked at until it ends.
    fn watch_replay(&self, reference: ConversationRef) {
        let coordinator = self.clone();
        tokio::spawn(async move {
            while let Some(after) = coordinator.check_replay(&reference, Instant::now()) {
                tokio::time::sleep(after.max(Duration::from_millis(10))).await;
            }
        });
    }

    /// The replay ends when 3 seconds passed since its last notice (or since `session/load` was written, with none),
    /// or when it has run 30 seconds, whichever comes first (D23). `Some` is when to look again.
    fn check_replay(&self, reference: &ConversationRef, now: Instant) -> Option<Duration> {
        let mut state = self.lock();
        let (quiet, cap) = (state.replay_quiet, state.replay_cap);
        let Inner { direct, placements, .. } = &mut *state;
        let live = direct.replay_target(reference)?;
        let acp = live.acp.as_ref()?;
        let replay = acp.replay.as_ref().filter(|replay| replay.loading)?;
        let (quiet_due, cap_due) = (replay.last + quiet, replay.started + cap);
        let peer = direct.acp.get(&acp.slot)?.peer.server().clone();
        if now >= quiet_due || now >= cap_due {
            if let Some(live) = direct.live.get_mut(&reference.tab_id) {
                peer.close_replay(placements, live, false);
            }
            return None;
        }
        Some(quiet_due.min(cap_due).saturating_duration_since(now))
    }

    /// The reply of `session/load` (the closure that runs with it, under the lock).
    fn on_load_reply(&self, reference: &ConversationRef, reply: &rpc::Reply) {
        let Ok(body) = reply else { return; };
        let mut state = self.lock();
        let Inner { direct, placements, .. } = &mut *state;
        let Some(slot) = direct.replay_target(reference)
            .and_then(|live| live.acp.as_ref().map(|acp| acp.slot)) else { return; };
        let Some(peer) = direct.acp.get(&slot).map(|connection| connection.peer.server().clone()) else { return; };
        if let Some(live) = direct.live.get_mut(&reference.tab_id) {
            peer.load_replied(placements, live, body);
        }
    }

    /// Resumes a conversation whose session the ledger holds: the live conversation is put in place, replaying, and
    /// then `session/load` is written. The answer is the status as soon as the write is committed; the replay comes
    /// after it and ends with the reply, with 3 seconds of quiet, or at 30 seconds (D23, D26). A load that is refused
    /// takes the conversation out again (the transcript stays shown).
    #[allow(clippy::too_many_arguments)]
    async fn load_acp(
        &self, label: &str, placement: PlacementRef, record: &Conversation, operation: Uuid, canonical: PathBuf, slot: ChildSlot,
        rpc: Arc<Rpc>, generation: Uuid, agent: Agent, kind: AgentKind, session: String,
    ) -> Result<Value, String> {
        let tab = record.tab;
        // The saved rows the conversation has now: they are shown until a replay row comes (read before the lock is taken).
        let saved = self.lock().store.as_ref().map(|store| store.transcript_dir())
            .map_or(0, |directory| super::super::transcript::read(&directory, tab, 0).map_or(0, |entries| entries.len()));
        let (reference, status, placement) = {
            let mut state = self.lock();
            let Inner { direct, placements, lifecycle, close, .. } = &mut *state;
            let now = placements.follow(label, placement, &record.place);
            let Some(placement) = now.filter(|_| direct.acp_opening.get(&tab) == Some(&operation)
                && lifecycle.is_none() && close.is_none())
            else {
                if direct.acp_opening.get(&tab) == Some(&operation) {
                    direct.acp_opening.remove(&tab);
                }
                return Err("trial_placement_changed".into());
            };
            direct.acp_opening.remove(&tab);
            let Some(connection) = direct.acp.get(&slot).filter(|connection| connection.generation == generation) else {
                return Err("trial_connection_unconfirmed".into());
            };
            if direct.live.values().any(|row| row.reference.generation == generation && row.reference.thread_id == session) {
                return Err("trial_session_owner_unconfirmed".into());
            }
            let unverified = (!connection.verified).then(|| connection.version.clone().unwrap_or_else(|| "unknown".to_owned()));
            let peer = connection.peer.server().clone();
            let greeting = connection.greeting.models.clone();
            let mut live = Live::new(Binding::new(label, placement), generation, tab, session.clone());
            live.port = Port::Acp(agent);
            live.turns.configuration.requested = record.preferences.clone();
            let mut acp = AcpState::new(slot, unverified.clone());
            acp.replay = Some(Replay::new(Instant::now(), live.reference.subscription_id));
            acp.saved = saved;
            // What the handshake listed is the conversation's until the load's own reply says otherwise (D25).
            let mut notices = acp.session.reply(&json!({"models": greeting}));
            live.acp = Some(acp);
            if let Some(version) = unverified {
                notices.push(Notice::VersionUnverified { port: kind.name(), version });
            }
            for notice in notices {
                absorb(&mut live, &notice);
                peer.publish(placements, &mut live, None, notice);
            }
            let reference = live.reference.clone();
            let status = status_value(&live, record.cwd.to_string_lossy().into_owned(), &record.draft);
            direct.live.insert(tab, live);
            (reference, status, placement)
        };
        let (method, params) = acp_port::load_session(&session, &canonical.to_string_lossy());
        let (sender, receiver) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let signal = Arc::new(std::sync::Mutex::new(Some(sender)));
        let (coordinator, owner, task_reference) = (self.clone(), Binding::new(label, placement), reference.clone());
        tokio::spawn(async move {
            let (check_coordinator, check_reference, check_signal) = (coordinator.clone(), task_reference.clone(), signal.clone());
            let check = guard(move |remaining, write| {
                let mut state = check_coordinator.lock();
                if remaining > 0 {
                    exists(&state, &owner, &check_reference)?;
                    return Ok(write());
                }
                let result = write();
                if matches!(&result, Poll::Ready(Ok(_))) {
                    let current = state.direct.replay_target(&check_reference).is_some();
                    if current {
                        if let Some(replay) = state.direct.live.get_mut(&check_reference.tab_id)
                            .and_then(|live| live.acp.as_mut()).and_then(|acp| acp.replay.as_mut())
                        {
                            replay.sent(Instant::now());
                        }
                    }
                    if let Some(sender) = check_signal.lock().unwrap_or_else(|error| error.into_inner()).take() {
                        let _ = sender.send(if current { Ok(()) } else { Err("trial_conversation_reference_stale".into()) });
                    }
                }
                Ok(result)
            });
            let (reply_source, reply_reference) = (coordinator.clone(), task_reference.clone());
            // No limit of its own: a child that never answers keeps this one row (D23), and the replay's own rule
            // opens the conversation all the same.
            let outcome = rpc.guarded_unbounded(method, params, check, move |reply| {
                reply_source.on_load_reply(&reply_reference, &reply);
                reply
            }).await;
            if let Some(sender) = signal.lock().unwrap_or_else(|error| error.into_inner()).take() {
                let reason = match &outcome {
                    Err(failure) => open_failure(agent, failure),
                    Ok(_) => "trial_turn_unconfirmed".to_owned(),
                };
                let _ = sender.send(Err(reason));
            }
            if let Err(failure @ Failure::Rejected { .. }) = &outcome {
                let reason = login_refusal(agent, failure).unwrap_or("trial_resume_refused");
                let _ = coordinator.release_acp(&task_reference, Release::FailedLoad(Some(reason))).await;
            }
        });
        match receiver.await {
            Ok(Ok(())) => {
                self.watch_replay(reference);
                Ok(status)
            }
            Ok(Err(reason)) => {
                let _ = self.release_acp(&reference, Release::FailedLoad(None)).await;
                Err(reason)
            }
            Err(_) => {
                let _ = self.release_acp(&reference, Release::FailedLoad(None)).await;
                Err("trial_turn_unconfirmed".into())
            }
        }
    }

    /// The conversation leaves the live table, and a child that has no other conversation is stopped: Grok's is this
    /// conversation's own, Gemini's is shared and stays while another conversation is on it (5i, D16).
    async fn release_acp(&self, reference: &ConversationRef, release: Release) -> Result<(), String> {
        let (slot, slot_empty) = {
            let mut state = self.lock();
            // A load follows its original replay across moves. A close still belongs to its exact subscription.
            let (target, refusal) = match release {
                Release::FailedLoad(reason) => (state.direct.replay_target(reference), reason),
                Release::Close => (state.direct.live.get(&reference.tab_id).filter(|live| &live.reference == reference), None),
            };
            let Some(slot) = target.and_then(|live| live.acp.as_ref().map(|acp| acp.slot)) else { return Ok(()); };
            let Some(mut live) = state.direct.live.remove(&reference.tab_id) else { return Ok(()); };
            // The open already returned when session/load was written. Record the stopped status before
            // waking the old subscription, which can immediately request a fresh read. Never forward the child's text.
            if let Some(reason) = refusal {
                state.direct.resume_errors.insert(reference.tab_id, reason);
                if let Some(connection) = state.direct.acp.get(&slot).filter(|c| c.generation == reference.generation) {
                    connection.peer.server().publish(&state.placements, &mut live, None, Notice::Error {
                        message: reason.into(), code: None, will_retry: false,
                    });
                }
            }
            (slot, !state.direct.live.values().any(|live| live.acp.as_ref().is_some_and(|acp| acp.slot == slot)))
        };
        if slot_empty {
            self.stop_acp_blocking(slot).await?;
        }
        Ok(())
    }

    /// Closes one conversation of Gemini or Grok for the close that is under way (5i). A turn that runs is
    /// interrupted and waited for (D17); one that does not end in `cancel_wait` is not closed, and the close says
    /// so (`trial_cancel_unconfirmed`; the conversation is unknown by then, and the retry takes it). A Gemini whose
    /// handshake said it can close a session is asked to (a failure does not stop the close); one that did not is
    /// only forgotten here (D16). The child is stopped when no conversation is left on it.
    pub(super) async fn close_acp(&self, tab: Uuid, operation: Uuid) -> Result<(), String> {
        let (reference, agent, session_close, turn) = {
            let state = self.lock();
            let close = state.close.as_ref().filter(|close| close.operation() == operation).ok_or("trial_close_changed")?;
            close.verify_trial_target(tab, &state.placements)?;
            // A conversation that is not here any more has nothing to close.
            let Some(live) = state.direct.live.get(&tab) else { return Ok(()); };
            let (Some(agent), Some(acp)) = (agent_of(live), live.acp.as_ref()) else {
                return Err("trial_conversation_reference_stale".into());
            };
            let can_close = state.direct.acp.get(&acp.slot)
                .is_some_and(|connection| connection.generation == live.reference.generation && connection.greeting.session_close);
            let busy = matches!(live.turns.activity(), Activity::Sending | Activity::Turning | Activity::AwaitingAnswer);
            (live.reference.clone(), agent, can_close, if busy { acp.current.clone() } else { None })
        };
        if let Some(turn) = turn {
            let cancelled = self.cancel_acp(reference.clone(), turn, |state| {
                state.close.as_ref().filter(|close| close.operation() == operation).map(|_| ())
                    .ok_or_else(|| Failure::NotSent("trial_close_changed".into()))
            }).await;
            // A connection that is gone has nothing to interrupt; any other refusal stops the close.
            if let Err(error) = cancelled {
                if self.lock().direct.rpc_for(&reference).is_ok() {
                    return Err(error);
                }
            }
            let deadline = Instant::now() + self.lock().cancel_wait;
            loop {
                let activity = self.lock().direct.live.get(&tab).map(|live| live.turns.activity());
                match activity {
                    None | Some(Activity::Ready) => break,
                    Some(Activity::Unknown) => return Err("trial_cancel_unconfirmed".into()),
                    _ => {}
                }
                if Instant::now() >= deadline {
                    return Err("trial_cancel_unconfirmed".into());
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        if session_close && agent == Agent::Gemini {
            let rpc = self.lock().direct.rpc_for(&reference).ok();
            if let Some(rpc) = rpc {
                let (method, params) = acp_port::close_session(&reference.thread_id);
                let closed = rpc.guarded_short(method, params, guard(|_, write| {
                    let state = self.lock();
                    state.close.as_ref().filter(|close| close.operation() == operation)
                        .ok_or_else(|| Failure::NotSent("trial_close_changed".into()))?;
                    Ok(write())
                })).await;
                match closed {
                    Ok(_) => {}
                    Err(_) => {} // D16: a failed session/close does not stop the close
                }
            }
        }
        self.release_acp(&reference, Release::Close).await
    }

    /// A start of a conversation of Gemini or Grok from the screen: the agent's own program is found and
    /// started (a test gives its own fake child to `open_acp`). `agents::AVAILABLE` lists Gemini and Grok since
    /// step 6 (D18); the gate in `open_acp` still refuses an agent whose switch is off.
    pub(super) async fn start_acp(
        &self, app: &AppHandle, label: &str, placement: PlacementRef, request: StartRequest,
    ) -> Result<Value, String> {
        {
            let mut state = self.lock();
            if state.screen.is_none() {
                state.screen = Some(Arc::new(app.clone()));
            }
        }
        let StartRequest { agent, place, existing_tab, operation, draft, preferences, .. } = request;
        let coordinator = self.clone();
        self.open_acp(label, placement, AcpOpen { agent, place, existing_tab, operation, draft, preferences }, move || {
            let kind = acp_agent(agent).ok_or("trial_agent_unsupported")?;
            let located = locate(kind)?;
            let command = coordinator.acp_command(kind, located)?;
            Ok(Launch::real(command))
        }).await
    }

    /// Opens a conversation: the child (Gemini's shared one is reused, Grok's is started for it), then
    /// `session/new` in the conversation's own folder (D15). `launch` gives the child when one must be started.
    pub(in crate::agent_wire) async fn open_acp(
        &self, label: &str, placement: PlacementRef, request: AcpOpen,
        launch: impl FnOnce() -> Result<Launch, String> + std::marker::Send,
    ) -> Result<Value, String> {
        let kind = request.agent;
        if let Some(reason) = self.lock().gate.refusal(kind) {
            return Err(reason);
        }
        // C3a step 6: a child whose connection is lost or never became ready is stopped before this start goes on, as
        // Codex's is before its start (`reap_broken`). It is after the gate, so a refused start sweeps nothing, and it
        // comes before the reuse is judged, so a broken child is not taken for one to reuse.
        let reaper = self.clone();
        let _ = tokio::task::spawn_blocking(move || reaper.reap_broken_acp()).await;
        let agent = acp_agent(kind).ok_or("trial_agent_unsupported")?;
        let AcpOpen { place, existing_tab, operation: asked, draft, preferences, .. } = request;
        let (record, operation, canonical, slot) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() {
                return Err(state.busy().into());
            }
            let placement = state.placements.follow(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            let pane = state.placements.pane(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            let cwd = pane.cwd.as_deref().ok_or("trial_cwd_unavailable")?;
            let proposed = PathBuf::from(cwd);
            if !proposed.is_absolute() {
                return Err("trial_start_invalid".into());
            }
            let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            if let Some(reason) = data.start_refusal(kind) {
                return Err(reason.into());
            }
            let record = if let Some(tab) = existing_tab {
                let old = data.conversations.get(&tab)
                    .filter(|row| !row.archived && row.agent == kind && row.place == place)
                    .ok_or("trial_conversation_not_found")?;
                old.clone()
            } else if let Some(old) = data.conversations.values().find(|row| row.allocation == asked) {
                if old.place != place || old.archived || old.agent != kind {
                    return Err("trial_start_operation_changed".into());
                }
                old.clone()
            } else {
                let draft = draft.unwrap_or_default();
                if draft.len() > MAX_TEXT_BYTES || !data.has_room() {
                    return Err("trial_store_capacity".into());
                }
                let record = Conversation {
                    codex_home: None,
                    tab: Uuid::new_v4(), allocation: asked, place: place.clone(), cwd: proposed,
                    preferences, agent: kind, session: None, draft,
                    account: data.accounts.get(kind).account, archived: false,
                };
                store.edit(|data| { data.conversations.insert(record.tab, record.clone()); Ok(()) })?;
                record
            };
            if let Some(live) = state.direct.live.get(&record.tab) {
                if live.binding.owns(label, placement) {
                    return Ok(status_value(live, record.cwd.to_string_lossy().into_owned(), &record.draft));
                }
                return Err("trial_conversation_reference_stale".into());
            }
            if state.direct.acp_opening.contains_key(&record.tab) {
                return Err("trial_writer_busy".into());
            }
            let Some(canonical) = dunce::canonicalize(&record.cwd).ok().filter(|cwd| cwd.is_dir()) else {
                return Ok(json!({"tabId":record.tab,"activity":"stopped","reason":"trial_cwd_unavailable"}));
            };
            let operation = Uuid::new_v4();
            state.direct.resume_errors.remove(&record.tab);
            state.direct.acp_opening.insert(record.tab, operation);
            let slot = child_slot(agent, record.tab);
            (record, operation, canonical, slot)
        };
        let tab = record.tab;
        // The child: Gemini's shared one when it is ready, else a new one started here.
        let reuse = {
            let state = self.lock();
            match state.direct.acp.get(&slot) {
                Some(connection) if connection.ready && connection.rpc.failure().is_none() => Some(true),
                Some(connection) if connection.preparing.is_some() => Some(false),
                _ => None,
            }
        };
        match reuse {
            Some(true) => {}
            Some(false) => {
                self.undo_acp_open(tab, operation);
                return Err("trial_writer_busy".into());
            }
            None => {
                let launch = match launch() {
                    Ok(launch) => launch,
                    Err(error) => {
                        self.undo_acp_open(tab, operation);
                        return Err(error);
                    }
                };
                if let Err(error) = self.spawn_acp_with(slot, launch).await {
                    self.undo_acp_open(tab, operation);
                    return Err(error);
                }
            }
        }
        let connection = {
            let state = self.lock();
            state.direct.acp.get(&slot).filter(|connection| connection.ready && connection.rpc.failure().is_none())
                .map(|connection| (connection.rpc.clone(), connection.generation))
        };
        let Some((rpc, generation)) = connection else {
            self.undo_acp_open(tab, operation);
            return Err("trial_connection_unconfirmed".into());
        };
        // A conversation the ledger holds a session of is resumed: `session/load`, replayed (5h).
        let resumed = match &record.session {
            Some(id @ SessionId::Acp(session)) if id.fits(kind) => Some(session.clone()),
            _ => None,
        };
        if let Some(session) = resumed {
            let result = self.load_acp(label, placement, &record, operation, canonical, slot, rpc, generation, agent, kind, session).await;
            // A Grok child that was started for this conversation alone is not left running by a start that failed.
            if kind == AgentKind::Grok && result.is_err() {
                let _ = self.stop_acp_blocking(slot).await;
            }
            return result;
        }
        let owner = Binding::new(label, placement);
        let window = label.to_owned();
        let source = self.clone();
        let (method, params) = acp_port::new_session(&canonical.to_string_lossy());
        let reply = rpc.guarded_start(method, params, |_, write| {
            let state = self.lock();
            if state.placements.follow(&owner.window, owner.placement, &place).is_none()
                || state.direct.acp_opening.get(&tab) != Some(&operation) || state.lifecycle.is_some() || state.close.is_some()
            {
                return Err(Failure::NotSent("trial_placement_changed".into()));
            }
            Ok(write())
        }, move |reply| {
            let mut data = source.lock();
            let Inner { direct, placements, store, .. } = &mut *data;
            let store = store.as_mut().ok_or_else(|| blocked("trial_store_unavailable"))?;
            let body = match reply {
                Ok(body) => body,
                Err(error @ (Failure::NotSent(_) | Failure::Rejected { .. })) => {
                    if direct.acp_opening.get(&tab) == Some(&operation) {
                        direct.acp_opening.remove(&tab);
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            };
            let session = body["sessionId"].as_str().map(str::to_owned)
                .filter(|id| SessionId::Acp(id.clone()).fits(kind))
                .ok_or_else(|| Failure::Unknown("trial_session_reply_invalid".into()))?;
            if direct.live.values().any(|row| row.reference.generation == generation && row.reference.thread_id == session) {
                return Err(Failure::Unknown("trial_session_owner_unconfirmed".into()));
            }
            let id = SessionId::Acp(session.clone());
            store.edit(|data| {
                if data.conversations.values().any(|row| row.tab != tab && row.agent == kind && row.session.as_ref() == Some(&id)) {
                    return Err("trial_session_owner_unconfirmed");
                }
                data.conversations.get_mut(&tab).ok_or("trial_conversation_not_found")?.session = Some(id.clone());
                Ok(())
            }).map_err(|reason| Failure::Unknown(reason.into()))?;
            direct.acp_opening.remove(&tab);
            let Some(connection) = direct.acp.get(&slot).filter(|connection| connection.generation == generation) else {
                return Err(blocked("trial_connection_unconfirmed"));
            };
            // A version that was not checked never refuses (D13): it is held in the state and shown.
            let unverified = (!connection.verified).then(|| connection.version.clone().unwrap_or_else(|| "unknown".to_owned()));
            let peer = connection.peer.server().clone();
            let greeting = connection.greeting.models.clone();
            let now = placements.follow(&window, placement, &record.place);
            let mut live = Live::new(Binding::new(&window, now.unwrap_or(placement)), generation, tab, session);
            live.port = Port::Acp(agent);
            live.turns.configuration.requested = record.preferences.clone();
            let mut notices = {
                let mut state = AcpState::new(slot, unverified.clone());
                // What the handshake listed (D25) comes first; a reply that lists models of its own replaces it.
                let mut notices = state.session.reply(&json!({"models": greeting}));
                notices.extend(state.session.reply(&body));
                live.acp = Some(state);
                notices
            };
            if let Some(version) = unverified {
                notices.push(Notice::VersionUnverified { port: kind.name(), version });
            }
            for notice in notices {
                absorb(&mut live, &notice);
                peer.publish(placements, &mut live, None, notice);
            }
            let allowed = now.is_some();
            let result = status_value(&live, record.cwd.to_string_lossy().into_owned(), &record.draft);
            direct.live.insert(tab, live);
            if allowed { Ok(result) } else { Err(blocked("trial_placement_changed")) }
        }).await;
        // Refused before the frame was registered: the reply above never ran, so nothing took the open back.
        if matches!(reply, Err(Failure::NotSent(_))) {
            self.undo_acp_open(tab, operation);
        }
        // A Grok child was started for this conversation alone: one that did not open it is not left running.
        if kind == AgentKind::Grok && matches!(reply, Err(Failure::NotSent(_) | Failure::Rejected { .. })) {
            let _ = self.stop_acp_blocking(slot).await;
        }
        reply.map_err(|failure| open_failure(agent, &failure))
    }

    /// Takes back the mark of an open that sent nothing, if it is still this open's (the tab can be opened again).
    fn undo_acp_open(&self, tab: Uuid, operation: Uuid) {
        let mut state = self.lock();
        if state.direct.acp_opening.get(&tab) == Some(&operation) {
            state.direct.acp_opening.remove(&tab);
        }
    }

    /// Sends a message: the turn gets mycmux's own name (D9), and a resident task holds the call that ends with
    /// the turn (`session/prompt` has no limit). The caller gets the receipt when the frame is committed.
    pub(super) async fn send_acp(
        &self, owner: Binding, reference: ConversationRef, text: String, preferences: Preferences, operation: Uuid,
    ) -> Result<Value, String> {
        let tab = reference.tab_id;
        let (rpc, slot, agent, turn) = {
            let mut state = self.lock();
            exists(&state, &owner, &reference).map_err(|error| error.message())?;
            let rpc = state.direct.rpc_for(&reference)?;
            let Inner { direct, store, .. } = &mut *state;
            let live = direct.live.get_mut(&tab).ok_or("trial_conversation_reference_stale")?;
            if live.requests.cards().next().is_some() {
                return Err("trial_answer_pending".into());
            }
            let (Some(agent), Some(slot)) = (agent_of(live), live.acp.as_ref().map(|acp| acp.slot)) else {
                return Err("trial_conversation_reference_stale".into());
            };
            // A resumed conversation takes no prompt until its replay has ended (the reply, the quiet or the cap).
            if live.acp.as_ref().is_some_and(AcpState::loading) {
                return Err("trial_writer_busy".into());
            }
            store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
                let entry = data.conversations.get_mut(&tab).ok_or("trial_conversation_not_found")?;
                entry.draft.clone_from(&text);
                Ok(())
            })?;
            live.turns.begin(operation, preferences).map_err(|error| blocked(error).message())?;
            let turn = live.acp.as_mut().map(AcpState::begin_turn).ok_or("trial_conversation_reference_stale")?;
            (rpc, slot, agent, turn)
        };
        let (sender, receiver) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let signal = Arc::new(std::sync::Mutex::new(Some(sender)));
        let committed = Arc::new(AtomicBool::new(false));
        let (method, params) = acp_port::prompt(&reference.thread_id, &text);
        let coordinator = self.clone();
        let (task_reference, task_turn) = (reference.clone(), turn.clone());
        tokio::spawn(async move {
            let (check_coordinator, check_reference, check_turn) = (coordinator.clone(), task_reference.clone(), task_turn.clone());
            let (check_signal, check_committed) = (signal.clone(), committed.clone());
            let check = guard(move |remaining, write| {
                let mut state = check_coordinator.lock();
                if remaining > 0 {
                    exists(&state, &owner, &check_reference)?;
                    let direct = &mut state.direct;
                    if !direct.acp.get(&slot).is_some_and(|connection| connection.generation == check_reference.generation) {
                        return Err(blocked("trial_connection_unconfirmed"));
                    }
                    let live = direct.live.get_mut(&tab).ok_or_else(|| blocked("trial_conversation_reference_stale"))?;
                    if live.requests.cards().next().is_some() { return Err(blocked("trial_answer_pending")); }
                    live.turns.writing(operation).map_err(blocked)?;
                    return Ok(write());
                }
                let result = write();
                if matches!(&result, Poll::Ready(Ok(_))) {
                    let Inner { direct, placements, store, .. } = &mut *state;
                    // Grok may have signalled the turn end already. Its notices are
                    // still queued under this operation until the prompt commits.
                    let current = direct.delivery_target(&check_reference).is_some_and(|live| {
                        live.turns.active_operation() == Some(operation)
                            && live.acp.as_ref().is_some_and(|acp| acp.slot == slot)
                    });
                    if current {
                        let connection = &direct.acp[&slot];
                        let live = direct.live.get_mut(&tab).unwrap();
                        connection.peer.server().commit_acp_turn(placements, live, Some(&connection.rpc), operation, &check_turn, &text)?;
                        check_committed.store(true, Ordering::SeqCst);
                        if let Some(store) = store.as_mut() {
                            let _ = store.edit(|data| {
                                if let Some(entry) = data.conversations.get_mut(&tab).filter(|entry| entry.draft == text) {
                                    entry.draft.clear();
                                }
                                Ok(())
                            });
                        }
                    }
                    if let Some(sender) = check_signal.lock().unwrap_or_else(|error| error.into_inner()).take() {
                        let _ = sender.send(Ok(()));
                    }
                }
                Ok(result)
            });
            let reply_source = coordinator.clone();
            let (reply_reference, reply_turn, reply_committed) = (task_reference.clone(), task_turn.clone(), committed.clone());
            let outcome = rpc.guarded_unbounded(method, params, check, move |reply| {
                let mut state = reply_source.lock();
                let Inner { direct, placements, .. } = &mut *state;
                let Some(target) = direct.delivery_target(&reply_reference) else { return reply; };
                if target.turns.active_operation() != Some(operation)
                    || !target.acp.as_ref().is_some_and(|acp| acp.slot == slot && acp.current.as_ref() == Some(&reply_turn))
                {
                    return reply;
                }
                let Some(connection) = direct.acp.get(&slot) else { return reply; };
                let (peer, rpc) = (connection.peer.server().clone(), connection.rpc.clone());
                if let Some(live) = direct.live.get_mut(&reply_reference.tab_id) {
                    peer.prompt_reply(placements, live, Some(&rpc), operation, &reply_turn, &reply, reply_committed.load(Ordering::SeqCst));
                }
                reply
            }).await;
            // Refusal can precede registration, when the RPC has no callback
            // to undo begin(). A registered refusal already released its own
            // operation. Never roll back a later prompt or another connection.
            if matches!(&outcome, Err(Failure::NotSent(_))) {
                let mut state = coordinator.lock();
                if state.direct.delivery_target(&task_reference).is_some_and(|live| {
                    live.turns.active_operation() == Some(operation)
                        && live.acp.as_ref().is_some_and(|acp| acp.slot == slot && acp.current.as_ref() == Some(&task_turn))
                }) {
                    let live = state.direct.live.get_mut(&tab).unwrap();
                    if ServerPeer::refuse_start(live, Some(&rpc), operation).is_ok() {
                        if let Some(acp) = live.acp.as_mut() { acp.rollback(&task_turn); }
                    }
                }
            }
            // A send that never committed tells its caller why.
            if let Some(sender) = signal.lock().unwrap_or_else(|error| error.into_inner()).take() {
                let reason = match &outcome {
                    Err(failure) => failure.message_for(rpc::Dialect::Acp(agent).name()),
                    Ok(_) => "trial_turn_unconfirmed".to_owned(),
                };
                let _ = sender.send(Err(reason));
            }
        });
        match receiver.await {
            Ok(Ok(())) => {
                if self.lock().direct.delivery_target(&reference).and_then(|live| live.turns.active_operation()) == Some(operation) {
                    self.watch_silence(tab);
                }
                Ok(json!(TurnReceipt { turn_id: turn }))
            }
            Ok(Err(reason)) => {
                let mut state = self.lock();
                if state.direct.delivery_target(&reference).and_then(|live| live.turns.active_operation()) == Some(operation) {
                    let _ = state.direct.live.get_mut(&tab).unwrap().turns.timeout(operation);
                }
                Err(reason)
            }
            Err(_) => Err("trial_turn_unconfirmed".into()),
        }
    }

    /// Interrupts the turn that runs: `session/cancel` (a notification) is written, then every approval and
    /// question that waits is answered "cancelled" and its card closed (D12). The turn ends with the child's reply;
    /// one that has not ended in `cancel_wait` leaves this conversation, and only it, unknown (D27).
    pub(super) async fn interrupt_acp(
        &self, owner: Binding, reference: ConversationRef, turn: String,
    ) -> Result<Value, String> {
        {
            let state = self.lock();
            exists(&state, &owner, &reference).map_err(|error| error.message())?;
        }
        self.cancel_acp(reference.clone(), turn, |state| exists(state, &owner, &reference)).await?;
        Ok(Value::Null)
    }

    /// Writes `session/cancel` for the turn that runs and answers what waits "cancelled"; `check` is asked at every
    /// write (an interrupt asks whether the conversation is the window's, a close whether the close is still this one's).
    async fn cancel_acp(
        &self, reference: ConversationRef, turn: String, check: impl Fn(&Inner) -> Result<(), Failure> + Sync,
    ) -> Result<(), String> {
        let tab = reference.tab_id;
        let (rpc, slot, agent, operation) = {
            let state = self.lock();
            let live = state.direct.live.get(&tab).ok_or("trial_conversation_reference_stale")?;
            live.turns.interrupt(&turn).map_err(|error| blocked(error).message())?;
            let (Some(agent), Some(slot)) = (agent_of(live), live.acp.as_ref().map(|acp| acp.slot)) else {
                return Err("trial_conversation_reference_stale".into());
            };
            (state.direct.rpc_for(&reference)?, slot, agent, live.turns.active_operation())
        };
        let mut answers = Vec::new();
        let frame = acp_port::cancel(&reference.thread_id);
        rpc.write_checked(&frame, guard(|remaining, write| {
            let mut state = self.lock();
            if remaining > 0 {
                check(&state)?;
            } else if !state.direct.delivery_target(&reference).is_some_and(|live| {
                operation.is_some() && live.turns.active_operation() == operation
                    && live.acp.as_ref().is_some_and(|acp| acp.slot == slot && acp.current.as_ref() == Some(&turn))
            }) {
                return Ok(write());
            }
            let Inner { direct, placements, .. } = &mut *state;
            let peer = direct.acp.get(&slot).map(|connection| connection.peer.server().clone())
                .ok_or_else(|| blocked("trial_connection_unconfirmed"))?;
            let live = direct.live.get_mut(&tab).ok_or_else(|| blocked("trial_conversation_reference_stale"))?;
            live.turns.interrupt(&turn).map_err(blocked)?;
            let poll = write();
            if remaining == 0 && matches!(&poll, Poll::Ready(Ok(_))) {
                if let Some(acp) = live.acp.as_mut() {
                    acp.cancel = Some(turn.clone());
                }
                let cancelled = live.requests.cancel_all();
                live.early.forget(|native| cancelled.iter().any(|row| row.native == *native));
                for row in &cancelled {
                    if let Some(request_id) = row.request {
                        live.turns.release(&row.receipt.to_string());
                        peer.publish(placements, live, Some(turn.clone()), Notice::RequestResolved {
                            request_id, source: Some(AnswerSource::LocalUi),
                        });
                    }
                }
                answers.extend(cancelled);
            }
            Ok(poll)
        })).await.map_err(|error| error.message_for(rpc::Dialect::Acp(agent).name()))?;
        for row in answers {
            let _ = rpc.write(&json!({"id": row.native, "result": row.result})).await;
        }
        // The turn ends with the child's reply; one that does not in time is unknown (this conversation only).
        let wait = self.lock().cancel_wait;
        let coordinator = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            coordinator.cancel_unconfirmed(&reference, &turn, operation);
        });
        Ok(())
    }

    fn cancel_unconfirmed(&self, reference: &ConversationRef, turn: &str, operation: Option<Uuid>) {
        let mut state = self.lock();
        let Inner { direct, placements, .. } = &mut *state;
        if operation.is_none() || direct.delivery_target(reference).and_then(|live| live.turns.active_operation()) != operation {
            return;
        }
        let Some(live) = direct.live.get_mut(&reference.tab_id) else { return; };
        let Some(acp) = live.acp.as_ref() else { return; };
        if acp.current.as_deref() != Some(turn) || acp.cancel.as_deref() != Some(turn) {
            return;
        }
        let slot = acp.slot;
        live.turns.lost_after_cancel(turn);
        let Some(peer) = direct.acp.get(&slot).map(|connection| connection.peer.server().clone()) else { return; };
        if let Some(live) = direct.live.get_mut(&reference.tab_id) {
            peer.publish(placements, live, None, Notice::Error {
                message: "trial_cancel_unconfirmed".into(), code: None, will_retry: false,
            });
        }
    }

    /// Gemini and Grok have no steering (5f): the request is refused, nothing is written, and the state says so.
    pub(super) fn steer_acp(&self, owner: Binding, reference: &ConversationRef) -> Result<Value, String> {
        let state = self.lock();
        exists(&state, &owner, reference).map_err(|error| error.message())?;
        Err("trial_steer_unavailable".into())
    }
}

/// A new session and a resumed one both use the agent's own sign-in guidance (D5).
fn login_refusal(agent: Agent, failure: &Failure) -> Option<&'static str> {
    let Failure::Rejected { code, login_required, message } = failure else { return None; };
    (*login_required || acp_port::auth_required(&json!({"code": code, "message": message}))).then_some(match agent {
        Agent::Gemini => "trial_login_required_gemini",
        Agent::Grok => "trial_login_required_grok",
    })
}

fn open_failure(agent: Agent, failure: &Failure) -> String {
    login_refusal(agent, failure).map(str::to_owned).unwrap_or_else(|| failure.message_for(rpc::Dialect::Acp(agent).name()))
}

impl Direct {
    /// The conversations that were on the child of `slot`: the child stopped, so they are gone from the live
    /// table (their records in the ledger stay).
    pub(in crate::agent_wire) fn forget_acp_conversations(&mut self, slot: ChildSlot) {
        self.live.retain(|_, live| live.acp.as_ref().is_none_or(|acp| acp.slot != slot));
    }
}
