use super::account_check::{self, Checked};
use super::codex_port::{self, ApprovalEnvelope, Inbound};
use super::codex_schema as schema;
use super::connection;
use super::interactions::{Interactions, NativeId, Origin, Resolution};
use super::ipc::{decimal, Document};
use super::journal::Journal;
use super::placement::{Place, PlacementRef, Placements};
use super::port::Port;
use super::protocol::*;
use super::rollouts;
use super::rpc::{self, Failure, Peer, Rpc};
use super::slots::{AgentKind, SessionId};
use super::store::{ChildIntent, CodexHome, Conversation, Phase, Store};
use super::streaming::Shaper;
use super::transcript;
use super::turn::{Progress, Refusal, Turns, MAX_EARLY_NOTICES};
use super::{Coordinator, Runtime};
use crate::window_registry::WindowRegistry;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::task::Poll;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, Window};
use uuid::Uuid;

pub(super) mod acp;
pub(super) mod claude;
#[cfg(test)]
mod claude_tests;
#[cfg(test)]
mod acp_tests;
#[cfg(test)]
mod empty_tests;
#[cfg(test)]
mod login_tests;

// The shared child uses the terminal's Codex home. OFF never starts this child.
const NATIVE_TRIAL_OPEN: bool = true;
const WRITERS: usize = 8;
const MAX_HISTORY_LEASES: usize = 16;
const MAX_TEXT_BYTES: usize = 256 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Actor {
    document: Document,
    publication_id: Option<String>,
}

fn codex_agent() -> AgentKind { AgentKind::Codex }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartRequest {
    actor: Actor,
    /// The agent of the conversation to open (C3a step 5); a request that does not say opens Codex's.
    #[serde(default = "codex_agent")]
    agent: AgentKind,
    place: Place,
    existing_tab: Option<Uuid>,
    /// Only a second, explicit action can replace this missing recording.
    replace_missing_thread: Option<Uuid>,
    operation: Uuid,
    draft: Option<String>,
    #[serde(default)]
    preferences: Preferences,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Send {
    actor: Actor,
    send: SendRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Steer {
    actor: Actor,
    conversation: ConversationRef,
    turn: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Interrupt {
    actor: Actor,
    conversation: ConversationRef,
    turn: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Respond {
    actor: Actor,
    conversation: ConversationRef,
    request_id: Uuid,
    answer: Answer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct History {
    actor: Actor,
    tab: Uuid,
    lease: Option<Uuid>,
    position: Option<String>,
}

struct Connection {
    generation: Uuid,
    rpc: Arc<Rpc>,
    child: Option<tokio::process::Child>,
    peer: Arc<ServerPeer>,
    version: Option<String>,
    ready: bool,
}

enum Destination {
    Codex(Arc<Rpc>),
    Acp(Arc<Rpc>),
    Claude,
}

struct Binding {
    window: String,
    placement: PlacementRef,
}

/// The one task that lets held text out (F1A-04). `generation` names the task that is wanted; one of an
/// older generation does nothing when it wakes.
#[derive(Default)]
struct Wake {
    due: Option<Instant>,
    generation: u64,
    task: Option<tokio::task::JoinHandle<()>>,
    /// Tests: how many tasks of this wake-up came out of their sleep.
    #[cfg(test)]
    woke: Arc<std::sync::atomic::AtomicUsize>,
}

impl Drop for Wake {
    /// Letting go of a task's handle leaves the task running, so a state dropped while text is held would
    /// leave its sleeping task behind: it is called off with its state (C3f1 review F1A2-05).
    fn drop(&mut self) {
        if let Some(task) = &self.task { task.abort(); }
    }
}

impl Wake {
    /// No task is wanted any more: the one asleep, if any, is called off.
    fn cancel(&mut self) {
        self.generation += 1;
        self.due = None;
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// One thing that waits for its turn to be named. A request is kept by its id alone: its card is read from
/// the table when its turn comes, so the size of a card never decides where it stands (F1A2-03).
enum Queued {
    Notice(Notice),
    FileStart(Notice, Vec<FileEdit>, Option<i64>),
    Card(NativeId),
    Resolved(NativeId),
}

/// What waits for a turn to be named, kept for each send (by its operation), each in the order it came
/// (C3f1 review F1A3-04). A reply or a settlement that is about one send takes that send's order only.
#[derive(Default)]
struct Early {
    by_operation: BTreeMap<Uuid, Vec<(String, Queued)>>,
}

impl Early {
    fn len_of(&self, operation: Uuid) -> usize {
        self.by_operation.get(&operation).map_or(0, Vec::len)
    }

    /// Tests: every entry of every send.
    #[cfg(test)]
    fn len(&self) -> usize {
        self.by_operation.values().map(Vec::len).sum()
    }

    fn push(&mut self, operation: Uuid, turn: String, queued: Queued) {
        self.by_operation.entry(operation).or_default().push((turn, queued));
    }

    /// The send's own order, in the order it came; the order is gone from here.
    fn take(&mut self, operation: Uuid) -> Vec<(String, Queued)> {
        self.by_operation.remove(&operation).unwrap_or_default()
    }

    /// The send whose order holds this request's card.
    fn holding_card(&self, native: &NativeId) -> Option<Uuid> {
        self.by_operation.iter()
            .find(|(_, queue)| queue.iter().any(|(_, queued)| matches!(queued, Queued::Card(held) if held == native)))
            .map(|(operation, _)| *operation)
    }

    /// Drops the entries of the requests that `gone` says are off the table.
    fn forget(&mut self, gone: impl Fn(&NativeId) -> bool) {
        for queue in self.by_operation.values_mut() {
            queue.retain(|(_, queued)| match queued {
                Queued::Card(native) | Queued::Resolved(native) => !gone(native),
                Queued::Notice(_) | Queued::FileStart(..) => true,
            });
        }
        self.by_operation.retain(|_, queue| !queue.is_empty());
    }
}

#[derive(Clone, Copy)]
enum FileSource {
    Started(Option<i64>),
    Preview,
}

#[derive(Clone, Default)]
struct Patch {
    sequence: u64,
    changes: Vec<FileEdit>,
    emitted_at_ms: Option<i64>,
}

struct Live {
    binding: Binding,
    reference: ConversationRef,
    journal: Journal,
    archive_floor: Option<u64>,
    resumed: bool,
    no_approval: bool,
    turns: Turns,
    requests: Interactions,
    unload: Option<Uuid>,
    /// What came for a turn that is not named yet, for each send, in the order it came, each with its turn
    /// (F1A2-01, 02, 03, F1A3-04): notices as they are, a request's card and its end by the request's id.
    early: Early,
    /// Select the transport by name. Missing ACP state is never a Codex connection.
    port: Port,
    /// A conversation of Gemini or Grok: what it keeps beyond what Codex's keeps.
    acp: Option<acp::AcpState>,
    claude: Option<claude::State>,
    /// When the child last said anything about this conversation, and whether a running turn has heard nothing for
    /// `silence_wait` (C3a step 5, 5g). Only the conversations of Gemini and Grok ever get the mark (D27).
    heard: Instant,
    silent: bool,
    edits: BTreeMap<Origin, Patch>,
    /// The turn being gathered for the transcript (DESIGN-C3 §3.3).
    transcript: transcript::Turn,
    /// The pace of its streamed text (DESIGN-C3 §8.1, C3f1).
    shaper: Shaper,
    /// The task that lets held text out.
    wake: Wake,
    /// Tests: how many times a wake-up ran the shaper's `tick`.
    #[cfg(test)]
    ticks: usize,
}

struct HistoryLease {
    owner: Binding,
    tab: Uuid,
    allocation: Uuid,
    thread: Uuid,
    legacy: bool,
    last_used: Instant,
    reader: Option<HistoryReader>,
}

struct HistoryReader {
    home: PathBuf,
    subscription: Uuid,
    live_after: u64,
    archive_messages: Option<(u64, Vec<super::protocol::SnapshotText>)>,
    loaded: Option<rollouts::History>,
    next_end: Option<u64>,
}

#[derive(Default)]
pub(super) struct Direct {
    connection: Option<Connection>,
    /// The tabs being opened, each with its open's operation: only that open takes its mark back (review SA2-14).
    opening: BTreeMap<Uuid, Uuid>,
    live: BTreeMap<Uuid, Live>,
    history: BTreeMap<Uuid, HistoryLease>,
    /// Positive evidence for display only, indexed by tab and checked against
    /// its current thread. Opening always resolves the thread again.
    known_rollouts: BTreeMap<Uuid, Uuid>,
    /// Safe reason codes for stopped tabs. A delayed refusal can arrive after the start reply.
    resume_errors: BTreeMap<Uuid, &'static str>,
    recovery_generations: BTreeMap<Uuid, Uuid>,
    recovering: Option<Uuid>,
    outstanding: Vec<(u32, u64)>,
    uncertain: bool,
    /// One start is opening the shared child or comparing its account: that preparation's id. Its mark goes
    /// with the preparation's future, however that ends (`PreparingMark`, review SA2-15).
    preparing: Option<Uuid>,
    early: Vec<Incoming>,
    /// The children of Gemini and Grok this boot started, by slot (C3a, DESIGN-C3 §3.2). Each carries its own
    /// state; Codex's reset (`reset_codex`) leaves them.
    pub(super) acp: BTreeMap<super::slots::ChildSlot, super::acp_child::AcpConnection>,
    /// The tabs of Gemini and Grok being opened, each with its open's operation (Codex's are `opening`).
    acp_opening: BTreeMap<Uuid, Uuid>,
    claude_opening: BTreeMap<Uuid, Uuid>,
}

#[derive(Clone)]
struct Incoming {
    envelope: ApprovalEnvelope,
    method: String,
    params: Value,
    id: Option<Value>,
}

impl Direct {
    /// Codex's side back to nothing, after its shared child stopped. The children of Gemini and Grok
    /// are not Codex's to lose: their connections stay (decision D20).
    pub(super) fn reset_codex(&mut self) {
        let acp = std::mem::take(&mut self.acp);
        let acp_opening = std::mem::take(&mut self.acp_opening);
        let claude_opening = std::mem::take(&mut self.claude_opening);
        let other_live: BTreeMap<Uuid, Live> = std::mem::take(&mut self.live).into_iter()
            .filter(|(_, live)| !live.port.is_codex()).collect();
        let resume_errors = std::mem::take(&mut self.resume_errors);
        let recovery_generations = std::mem::take(&mut self.recovery_generations);
        let known_rollouts = std::mem::take(&mut self.known_rollouts);
        *self = Self {
            acp, acp_opening, claude_opening, live: other_live, resume_errors, recovery_generations, known_rollouts,
            ..Default::default()
        };
    }

    pub(super) fn mark_previous_stopped(&mut self, generation: Uuid, targets: &[Uuid]) {
        for tab in targets {
            self.resume_errors.entry(*tab).or_insert("trial_connection_stopped");
            self.recovery_generations.insert(*tab, generation);
        }
    }

    pub(super) fn restore_unsaved(&mut self, store: &Store) {
        if let Ok(data) = store.view() {
            for row in data.conversations.values().filter(|r| !r.archived && r.agent == AgentKind::Codex
                && !r.legacy_codex() && r.thread().is_none())
            {
                self.resume_errors.insert(row.tab, "trial_connection_unsaved");
            }
        }
    }

    pub(super) fn invalidate_history(&mut self) {
        self.history.clear();
    }

    pub(super) fn preparing(&self) -> bool { self.preparing.is_some() }

    pub(super) fn checking(&self, preparation: Uuid, rpc: &Arc<Rpc>) -> bool {
        self.preparing == Some(preparation)
            && self.connection.as_ref().is_some_and(|connection| Arc::ptr_eq(&connection.rpc, rpc))
    }

    /// No conversation is bound to or opening on the shared child.
    pub(super) fn is_idle(&self) -> bool { self.live.values().all(|live| !live.port.is_codex()) && self.opening.is_empty() }

    /// Cleanup covers incomplete login and lost RPC frames. After a failed stop save,
    /// the retained child may already have exited before the RPC reader notices.
    pub(super) fn is_broken(&self) -> bool {
        self.connection.as_ref().is_some_and(|connection| !connection.ready || connection.rpc.failure().is_some()
            || connection.child.as_ref().is_some_and(|child| child.id().is_none()))
    }

    pub(super) fn holds_child(&self, generation: Uuid, pid: u32) -> bool {
        self.connection.as_ref().is_some_and(|connection| connection.generation == generation
            && connection.child.as_ref().is_some_and(|child| child.id() == Some(pid)))
    }

    pub(super) fn take_child(&mut self, generation: Uuid) -> Option<tokio::process::Child> {
        self.connection.as_mut().filter(|connection| connection.generation == generation)?.child.take()
    }

    pub(super) fn return_child(&mut self, generation: Uuid, child: tokio::process::Child) {
        if let Some(connection) = self.connection.as_mut()
            .filter(|connection| connection.generation == generation && connection.child.is_none())
        {
            connection.child = Some(child);
        }
    }

    pub(super) fn prune_history(&mut self, placements: &Placements, store: Option<&Store>) {
        let Some(data) = store.and_then(|store| store.view().ok()) else {
            self.invalidate_history();
            return;
        };
        self.resume_errors.retain(|tab, _| data.conversations.contains_key(tab));
        self.recovery_generations.retain(|tab, _| data.conversations.contains_key(tab));
        self.known_rollouts.retain(|tab, thread| data.conversations.get(tab)
            .is_some_and(|row| row.thread() == Some(*thread) && !row.legacy_codex()));
        self.history.retain(|_, lease| {
            placements.current(&lease.owner.window, lease.owner.placement)
                && data.conversations.get(&lease.tab).is_some_and(|record| {
                    !record.archived && record.allocation == lease.allocation
                        && record.thread() == Some(lease.thread) && record.legacy_codex() == lease.legacy
                        && placements.pane(&lease.owner.window, lease.owner.placement, &record.place).is_some()
                })
        });
    }

    fn opening_on(&self, generation: Uuid) -> bool {
        !self.opening.is_empty() && self.connection.as_ref().is_some_and(|child| child.generation == generation)
    }

    fn defer(&mut self, method: &str, params: &Value, id: Option<Value>, envelope: ApprovalEnvelope) -> Result<(), String> {
        if self.early.len() >= 128 || serde_json::to_vec(params).map_or(true, |row| row.len() > 16 * 1024) {
            self.uncertain = true;
            return Err("trial_early_frames_capacity".into());
        }
        self.early.push(Incoming { method: method.into(), params: params.clone(), id, envelope });
        Ok(())
    }

    /// Only for a complete frame or its reply. A new window subscription does not
    /// change the child, thread or tab. The caller still checks the operation or card.
    fn delivery_target(&self, reference: &ConversationRef) -> Option<&Live> {
        let live = self.live.get(&reference.tab_id)?;
        let generation = match live.port {
            Port::Acp(_) => self.acp.get(&live.acp.as_ref()?.slot)?.generation,
            Port::Codex => self.connection.as_ref()?.generation,
            Port::Claude => return None,
        };
        (generation == reference.generation && live.reference.generation == generation
            && live.reference.tab_id == reference.tab_id && live.reference.thread_id == reference.thread_id)
            .then_some(live)
    }

    /// Claude speaks stream-json. It must never borrow a JSON-RPC connection.
    fn rpc_for(&self, reference: &ConversationRef) -> Result<Arc<Rpc>, &'static str> {
        let live = self.live.get(&reference.tab_id);
        match live.map(|row| row.port) {
            Some(Port::Codex) | None => self.connection_for(reference).map(|connection| connection.rpc.clone()),
            Some(Port::Acp(_)) => live.and_then(|row| row.acp.as_ref())
                .and_then(|acp| self.acp.get(&acp.slot))
                .filter(|connection| connection.generation == reference.generation && connection.rpc.failure().is_none())
                .map(|connection| connection.rpc.clone()).ok_or("trial_connection_unconfirmed"),
            Some(Port::Claude) => Err("trial_connection_unconfirmed"),
        }
    }

    fn uncertain_for(&self, reference: &ConversationRef) -> bool {
        let Some(live) = self.live.get(&reference.tab_id) else { return self.uncertain };
        match live.port {
            Port::Codex => self.uncertain,
            Port::Acp(_) => live.acp.as_ref().and_then(|acp| self.acp.get(&acp.slot))
                .map_or(true, |connection| connection.uncertain),
            Port::Claude => !live.claude.as_ref().is_some_and(claude::State::available),
        }
    }

    fn connection_for(&self, reference: &ConversationRef) -> Result<&Connection, &'static str> {
        self.connection.as_ref().filter(|connection|
            connection.generation == reference.generation && connection.rpc.failure().is_none())
            .ok_or("trial_connection_unconfirmed")
    }
}

impl Binding {
    fn new(label: &str, placement: PlacementRef) -> Self {
        Self { window: label.to_owned(), placement }
    }

    fn owns(&self, label: &str, placement: PlacementRef) -> bool {
        self.window == label && self.placement == placement
    }
}

impl Live {
    fn new(owner: Binding, generation: Uuid, tab: Uuid, thread_id: String) -> Self {
        let subscription_id = Uuid::new_v4();
        Self {
            binding: owner,
            reference: ConversationRef { generation, subscription_id, tab_id: tab, thread_id },
            journal: Journal::new(subscription_id),
            archive_floor: None,
            resumed: false,
            no_approval: false,
            turns: Turns::default(),
            requests: Interactions::default(),
            unload: None,
            early: Early::default(),
            port: Port::Codex,
            acp: None,
            claude: None,
            heard: Instant::now(),
            silent: false,
            transcript: transcript::Turn::default(),
            edits: BTreeMap::new(),
            shaper: Shaper::default(),
            wake: Wake::default(),
            #[cfg(test)]
            ticks: 0,
        }
    }

    fn status(&self, cwd: String, after: Option<u64>) -> ConversationStatus {
        let activity = self.turns.activity();
        let activity = if !matches!(activity, Activity::Unknown) && self.requests.cards().next().is_some() {
            Activity::AwaitingAnswer
        } else {
            activity
        };
        ConversationStatus {
            conversation: self.reference.clone(), cwd,
            no_approval: self.no_approval.then_some(true),
            configuration: self.turns.configuration.clone(),
            activity,
            active_turn_id: self.last_active(),
            last_turn: self.turns.last_turn.clone(),
            pending: self.requests.cards().cloned().collect(),
            token_usage: None, sequence: self.journal.sequence,
            snapshot_text: self.journal.snapshot(), snapshot_notices: self.journal.snapshot_notices(),
            snapshot_omitted: self.journal.snapshot_omitted,
            replay: after.and_then(|after| self.journal.replay(after)),
        }
    }

    /// What the send waited with for its turn, which is now named: its own entries, in the order they came. A
    /// request that waited for any other turn is taken off the table here; the ids of those whose call still
    /// waits for a reply are given back, so the call can be ended.
    fn take_early(&mut self, operation: Uuid, expected_turn: &str) -> (Vec<Queued>, Vec<NativeId>) {
        let (mut kept, mut refused) = (Vec::new(), Vec::new());
        for (turn, queued) in self.early.take(operation) {
            if turn == expected_turn {
                kept.push(queued);
            } else if let Queued::Card(native) = queued {
                if let Some(ended) = self.requests.discard(&native) {
                    if !ended {
                        refused.push(native);
                    }
                }
            }
        }
        (kept, refused)
    }

    /// The card of a request whose turn is named, to be shown now. The changes its item brought while the
    /// turn was unnamed were applied to it, in the order, by `publish_now` (F1A3-09).
    fn publish_card(&mut self, native: &NativeId) -> Option<Interaction> {
        self.requests.publish(native)
    }

    /// The request names another turn than the one that is named now: it is not for this conversation's turn
    /// and is not taken (F1A3-10).
    fn names_another_turn(&self, turn: &str) -> bool {
        self.turns.active_turn_id().is_some_and(|named| named != turn)
    }

    fn last_active(&self) -> Option<String> {
        self.turns.active_turn_id().map(str::to_owned)
    }
}

fn placement(registry: &WindowRegistry, label: &str, actor: &Actor) -> Result<PlacementRef, &'static str> {
    registry.wire_document_placement(label, actor.publication_id.as_deref(), actor.document.proof)
        .ok_or("trial_placement_unconfirmed")
}

fn exists(state: &super::Inner, owner: &Binding, reference: &ConversationRef) -> Result<(), Failure> {
    if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain_for(reference)
        || !state.placements.current(&owner.window, owner.placement)
    {
        return Err(Failure::NotSent(state.busy().into()));
    }
    let row = state.direct.live.get(&reference.tab_id).filter(|row|
        &row.reference == reference && row.binding.owns(&owner.window, owner.placement))
        .ok_or_else(|| Failure::NotSent("trial_conversation_reference_stale".into()))?;
    match row.port {
        Port::Claude => row.claude.as_ref().filter(|c| c.current(state, row)).map(|_| ())
            .ok_or_else(|| Failure::NotSent("trial_connection_unconfirmed".into())),
        Port::Codex | Port::Acp(_) => state.direct.rpc_for(&row.reference).map(|_| ()).map_err(|error| Failure::NotSent(error.into())),
    }
}

/// Check both resume and idempotent retry before any child can start and again after the await.
fn codex_record_for_start<'a>(
    data: &'a super::store::Data, place: &Place, tab: Option<Uuid>, operation: Uuid,
) -> Result<Option<&'a Conversation>, &'static str> {
    let accepts = |row: &Conversation| !row.archived && row.agent == AgentKind::Codex && row.place == *place;
    let row = if let Some(id) = tab {
        data.conversations.get(&id).filter(|row| accepts(row)).ok_or("trial_conversation_not_found")?
    } else if let Some(row) = data.conversations.values().find(|row| row.allocation == operation) {
        if !accepts(row) { return Err("trial_start_operation_changed"); }
        row
    } else {
        return Ok(None);
    };
    if row.legacy_codex() { return Err("trial_legacy_codex"); }
    Ok(Some(row))
}

/// A terminal in this instance that has explicitly opened this thread, even in
/// another window. Only a boolean crosses to the conversation view.
fn terminal_open(placements: &Placements, generation: Uuid, thread: Uuid) -> bool {
    terminal_session_open(placements, generation, "codex", thread)
}

fn terminal_session_open(placements: &Placements, generation: Uuid, agent: &str, thread: Uuid) -> bool {
    placements.stop_window_revisions().is_some_and(|windows| windows.into_iter().any(|(label, revision)| {
        let reference = PlacementRef { generation, revision };
        placements.tabs(&label, reference).is_some_and(|tabs| tabs.iter().any(|tab| {
            placements.recovery(&label, reference, tab).is_some_and(|record| {
                record.tab["agent_kind"] == agent
                    && record.tab["agent_session_id"].as_str().and_then(|id| Uuid::parse_str(id).ok()) == Some(thread)
            })
        }))
    }))
}

fn active_writer(error: &Failure) -> bool {
    matches!(error, Failure::Rejected { message, .. } if message.contains("already has an active writer") || message.contains("This conversation is open in another app"))
}

fn resume_refusal(error: &Failure) -> Option<&'static str> {
    match error {
        _ if active_writer(error) => Some("trial_thread_active_writer"),
        Failure::Rejected { login_required: true, .. } => Some("trial_login_required"),
        Failure::Rejected { .. } => Some("trial_resume_refused"),
        _ => None,
    }
}

fn blocked(error: impl std::fmt::Debug) -> Failure {
    Failure::NotSent(format!("trial_operation_blocked: {error:?}"))
}

impl Coordinator {
    pub(super) fn project_tabs(&self, label: &str, placement: PlacementRef) -> Result<Vec<Value>, &'static str> {
        let state = self.lock();
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        Ok(data.conversations.values()
            .filter(|entry| !entry.archived
                && state.placements.pane(label, placement, &entry.place).is_some())
            .map(|entry| {
                let active = state.direct.live.get(&entry.tab).map(|live| {
                    if live.requests.cards().next().is_some() { Activity::AwaitingAnswer } else { live.turns.activity() }
                });
                let activity = active.map(|activity| json!(activity)).unwrap_or_else(|| {
                    if data.codex_child().is_some_and(|child| child.targets.contains(&entry.tab)) {
                        json!("unknown")
                    } else {
                        json!("stopped")
                    }
                });
                json!({"tabId":entry.tab,"allocation":entry.allocation,"place":entry.place,"agent":entry.agent,
                    "hasHistory":entry.session.is_some(),"activity":activity})
            }).collect())
    }

    pub(super) async fn screen_conversation_status(
        &self, label: &str, placement: PlacementRef, tab: Uuid, after: Option<u64>, check_rollout: bool,
    ) -> Result<Value, String> {
        let (mut status, candidate) = self.status_snapshot(label, placement, tab, after)?;
        let Some(thread) = candidate else { return Ok(status); };
        if !check_rollout {
            // Let the renderer display and edit the draft before requesting
            // the potentially slow check. History waits for that check.
            status["rolloutPending"] = json!(true);
            return Ok(status);
        }
        let wire = self.clone();
        let present = tokio::task::spawn_blocking(move || wire.resume_rollout(thread).map(|file| file.is_some()))
            .await.ok().and_then(Result::ok);
        // The tab may have moved, started, or been edited during discovery.
        let (mut current, still_stopped) = self.status_snapshot(label, placement, tab, after)?;
        if still_stopped == Some(thread) {
            match present {
                Some(true) => { self.lock().direct.known_rollouts.insert(tab, thread); }
                Some(false) => current["reason"] = json!("trial_codex_rollout_missing"),
                None => {} // Let history report compression or a read failure as before.
            }
        }
        Ok(current)
    }

    pub(super) fn conversation_status(
        &self, label: &str, placement: PlacementRef, tab: Uuid, after: Option<u64>,
    ) -> Result<Value, String> {
        self.status_snapshot(label, placement, tab, after).map(|(value, _)| value)
    }

    fn status_snapshot(
        &self, label: &str, placement: PlacementRef, tab: Uuid, after: Option<u64>,
    ) -> Result<(Value, Option<Uuid>), String> {
        let mut state = self.lock();
        let super::Inner { store, direct, placements, processes, failed_codex, stopping, .. } = &mut *state;
        let data = store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        let record = data.conversations.get(&tab).filter(|row| !row.archived
            && placements.pane(label, placement, &row.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        let mut after = after;
        let version = direct.connection.as_ref().and_then(|connection| connection.version.as_deref());
        let verified_version = Port::Codex.verified_version(version);
        let activity = direct.live.get_mut(&tab).and_then(|live| {
            if !live.binding.owns(label, placement) {
                if placements.current(&live.binding.window, live.binding.placement) { return None; }
                live.binding = Binding::new(label, placement);
                let subscription = Uuid::new_v4();
                live.reference.subscription_id = subscription;
                live.journal.rebind(subscription);
                after = None;
            }
            Some(live)
        });
        // A conversation of Gemini or Grok whose child is not running shows what was saved of it, read once the lock is
        // let go (D24); it wakes nothing.
        enum SavedPrefix {
            Acp(usize),
            Claude(transcript::ClaudePrefix),
        }
        let mut saved = None;
        let mut value = match activity {
            Some(live) => {
                let mut status = json!(live.status(record.cwd.to_string_lossy().into_owned(), after));
                status["draft"] = json!(record.draft);
                status["hasHistory"] = json!(record.session.is_some());
                match live.port {
                    Port::Acp(_) => {
                        let acp_state = live.acp.as_ref().ok_or("trial_connection_unconfirmed")?;
                        // C3a step 6: with no replay row yet, the saved rows (as many as the conversation had when it was
                        // resumed) are shown; read once the lock is let go.
                        if let Some(limit) = acp_state.saved_limit().filter(|limit| *limit > 0) {
                            saved = Some((store.as_ref().unwrap().transcript_dir(), tab, true, Some(SavedPrefix::Acp(limit))));
                        }
                        acp::add_acp_status(live, &mut status)
                    }
                    Port::Claude => {
                        let session = live.claude.as_ref().ok_or("trial_connection_unconfirmed")?;
                        if session.cancel_unconfirmed {
                            status = json!({"tabId":tab,"activity":"unknown","reason":"trial_cancel_unconfirmed",
                                "cancelOwner":live.reference,
                                "draft":record.draft,"hasHistory":true,"recoveryGeneration":live.reference.generation});
                            saved = Some((store.as_ref().unwrap().transcript_dir(), tab, true, None));
                        } else {
                            if let Some(prefix) = session.status(live, &mut status) {
                                saved = Some((store.as_ref().unwrap().transcript_dir(), tab, true, Some(SavedPrefix::Claude(prefix))));
                            }
                        }
                    }
                    Port::Codex => {
                        status["verifiedVersion"] = json!(verified_version);
                        status["resumed"] = json!(live.resumed);
                        if !verified_version {
                            status["versionUnverified"] = json!(version.filter(|v| !v.is_empty()).unwrap_or("unknown"));
                        }
                    }
                }
                status
            }
            None => {
                if record.agent != AgentKind::Codex {
                    saved = Some((store.as_ref().unwrap().transcript_dir(), tab, record.session.is_some(), None));
                }
                json!({"tabId":tab, "place":record.place, "configuration":{"requested":record.preferences},
                    "draft":record.draft, "hasHistory":record.thread().is_some(), "activity":
                    if direct.opening.contains_key(&tab) || direct.claude_opening.contains_key(&tab) || store.as_ref().unwrap().view()?.codex_child()
                        .is_some_and(|child| child.targets.contains(&tab)) { "unknown" } else { "stopped" }})
            }
        };
        let current_recovery = data.codex_child().filter(|child| child.targets.contains(&tab)
            && direct.recovering == Some(child.generation));
        if let Some(child) = current_recovery {
            let reason = if *failed_codex == Some(child.generation) {
                super::CODEX_STOP_FAILED
            } else { "trial_connection_stopping" };
            // A stale snapshot cannot carry an answer card or send rights during a stop.
            value = json!({"tabId":tab,"place":record.place,"activity":"unknown","draft":record.draft,
                "hasHistory":record.thread().is_some(),"reason":reason,"recoveryGeneration":child.generation});
        }
        if let Some(thread) = record.thread().filter(|_| !record.legacy_codex()) {
            if terminal_open(placements, placement.generation, thread) { value["terminalOpen"] = json!(true); }
        }
        if let Some(SessionId::Claude(id)) = &record.session {
            if record.agent.claude_port() && Uuid::parse_str(id).is_ok_and(|session|
                terminal_session_open(placements, placement.generation, record.agent.name(), session)) {
                value["terminalOpen"] = json!(true);
            }
        }
        // This data is scoped to an owned, placed tab. Do not expose any previous home at boot.
        let legacy = record.legacy_codex().then(|| (store.as_ref().unwrap().directory().to_owned(), record.thread()));
        if let Some(child) = data.codex_child().filter(|c| c.targets.contains(&tab)
            && store.as_ref().unwrap().child_from_earlier_boot() && legacy.is_none())
        {
            value["recoveryGeneration"] = json!(child.generation);
            value["reason"] = json!(if stopping.contains(&super::slots::ChildSlot::CODEX) {
                "trial_connection_stopping"
            } else if !matches!(child.phase, Phase::Observed { pid, .. }
                if processes.birth(pid) != super::tree_stop::Birth::Unreadable) {
                "trial_recovery_held_start"
            } else if *failed_codex == Some(child.generation) {
                super::CODEX_STOP_FAILED
            } else {
                "trial_recovery_held"
            });
        } else if value["activity"] == "stopped" {
            if let Some(reason) = direct.resume_errors.get(&tab) {
                value["reason"] = json!(reason);
                if let Some(generation) = direct.recovery_generations.get(&tab) {
                    value["recoveryGeneration"] = json!(generation);
                }
            }
        }
        let claude = record.agent.claude_port();
        let candidate = record.thread().filter(|thread| legacy.is_none() && value["activity"] == "stopped"
            && direct.known_rollouts.get(&tab) != Some(thread)
            && matches!(value["reason"].as_str(), None | Some("trial_connection_stopped" | "trial_resume_refused")));
        drop(state);
        if let Some((directory, thread)) = legacy {
            value["legacyCodex"] = json!({});
            if let (Some(id), Ok(home)) = (thread.filter(|id| !id.is_nil()), connection::dedicated_home(&directory)) {
                if let Some(home) = home.to_str() {
                    value["legacyCodex"] = json!({"threadId":id,"home":home});
                }
            }
        }
        if let Some((directory, conversation, has_session, limit)) = saved {
            let entries = if claude {
                transcript::read_claude(&directory, conversation, 0)
            } else {
                transcript::read(&directory, conversation, 0)
            };
            if claude && entries.is_err() && value["activity"] == "stopped" && value["reason"].is_null() {
                value["reason"] = json!(claude::UNREADABLE_TRANSCRIPT);
            }
            let entries = entries.unwrap_or_default();
            match limit {
                // A live conversation: the first rows only (its own turns are in the journal), and `hasHistory` as it was.
                Some(SavedPrefix::Acp(limit)) => value["transcript"] = json!(&entries[..limit.min(entries.len())]),
                Some(SavedPrefix::Claude(prefix)) => value["transcript"] = json!(prefix.retained(&entries)),
                None => {
                    value["hasHistory"] = json!(has_session || !entries.is_empty()
                        || (claude && !transcript::no_record(&directory, conversation)));
                    value["transcript"] = json!(entries);
                }
            }
        }
        Ok((value, candidate))
    }

    pub(super) fn save_draft(&self, label: &str, placement: PlacementRef, tab: Uuid, draft: String) -> Result<(), &'static str> {
        if draft.len() > MAX_TEXT_BYTES { return Err("trial_store_capacity"); }
        let mut state = self.lock();
        let flushing = state.draft_flush.as_ref().is_some_and(|flush| flush.allows_write(label, placement));
        // A failed-stop quit can hold a parked close. Only the requested
        // draft flush from this window revision may write through that hold.
        let blocked_by_close = state.close.as_ref().is_some_and(|plan| {
            !(flushing && state.failed_codex.is_some() && state.worker.is_none() && plan.is_waiting())
        });
        if blocked_by_close || (state.lifecycle.is_some() && !flushing) { return Err(state.busy()); }
        let super::Inner { placements, store, direct, .. } = &mut *state;
        let store = store.as_mut().ok_or("trial_store_unavailable")?;
        let data = store.view()?;
        let record = data.conversations.get(&tab).filter(|row| !row.archived
            && placements.pane(label, placement, &row.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        if record.draft == draft { return Ok(()); }
        if direct.live.get(&tab).is_some_and(|live| matches!(live.turns.activity(), Activity::Sending)) {
            // No reservation holds it: the send itself does, for a moment (review F-05).
            return Err("trial_conversation_sending");
        }
        store.edit(|data| {
            let record = data.conversations.get_mut(&tab).ok_or("trial_conversation_not_found")?;
            record.draft = draft;
            Ok(())
        })
    }

    pub(super) async fn start(
        &self, window: &Window, registry: &WindowRegistry, request: StartRequest,
    ) -> Result<Value, String> {
        let label = window.label();
        let placement = placement(registry, label, &request.actor)?;
        if request.operation.is_nil() { return Err("trial_start_invalid".into()); }
        match request.agent {
            AgentKind::Codex => {}
            AgentKind::Gemini | AgentKind::Grok => return self.start_acp(window.app_handle(), label, placement, request).await,
            AgentKind::Claude | AgentKind::ClaudeCodex => {
                return self.start_claude(window.app_handle(), label, placement, request).await;
            }
        }
        // Validate the owner before allowing a user action to stop any previous writer.
        {
            let state = self.lock();
            state.placements.pane(label, placement, &request.place).ok_or("trial_place_unconfirmed")?;
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            codex_record_for_start(data, &request.place, request.existing_tab, request.operation)?;
        }
        self.await_codex_recovery(window.app_handle()).await?;
        let placement = self.followed(label, placement, &request.place);
        // A shared app-server that failed while no conversation used it is
        // stopped here, so this start opens a new one instead of waiting for exit.
        let broken_idle = {
            let state = self.lock();
            state.placements.pane(label, placement, &request.place).ok_or("trial_place_unconfirmed")?;
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            if codex_record_for_start(data, &request.place, request.existing_tab, request.operation)?
                .is_some_and(|row| state.direct.resume_errors.get(&row.tab) == Some(&"trial_connection_unsaved"))
            {
                return Err("trial_connection_unsaved".into());
            }
            state.direct.is_broken() && state.direct.is_idle()
        };
        if broken_idle {
            let coordinator = self.clone();
            let _ = tokio::task::spawn_blocking(move || super::native_stop::reap_broken(&coordinator, true)).await;
        }
        let placement = self.followed(label, placement, &request.place);
        self.prepare_connection(window.app_handle(), label, placement, &request.place).await?;
        let placement = self.followed(label, placement, &request.place);
        let (record, rpc, operation) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain {
                return Err(state.busy().into());
            }
            let pane = state.placements.pane(label, placement, &request.place).ok_or("trial_place_unconfirmed")?;
            let cwd = pane.cwd.as_deref().ok_or("trial_cwd_unavailable")?;
            let proposed = PathBuf::from(cwd);
            if !proposed.is_absolute() { return Err("trial_start_invalid".into()); }
            let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            // This start opens a Codex conversation (the other agents' go to `start_acp`).
            let agent = AgentKind::Codex;
            if let Some(reason) = data.start_refusal(agent) {
                return Err(reason.into());
            }
            let record = if let Some(row) = codex_record_for_start(data, &request.place, request.existing_tab, request.operation)? {
                row.clone()
            } else {
                let draft = request.draft.unwrap_or_default();
                if draft.len() > MAX_TEXT_BYTES || !data.has_room() {
                    return Err("trial_store_capacity".into());
                }
                let record = Conversation {
                    codex_home: Some(CodexHome::Terminal),
                    tab: Uuid::new_v4(), allocation: request.operation, place: request.place, cwd: proposed,
                    preferences: request.preferences, agent, session: None, draft,
                    account: data.accounts.get(agent).account, archived: false,
                };
                store.edit(|data| { data.conversations.insert(record.tab, record.clone()); Ok(()) })?;
                record
            };
            if let Some(live) = state.direct.live.get(&record.tab) {
                if live.binding.owns(label, placement) {
                    return Ok(json!(live.status(record.cwd.to_string_lossy().into_owned(), None)));
                }
                return Err("trial_conversation_reference_stale".into());
            }
            if let Some(refusal) = writer_refusal(&state.direct, record.tab) {
                return Err(refusal);
            }
            if !dunce::canonicalize(&record.cwd).is_ok_and(|cwd| cwd.is_dir()) {
                return Ok(json!({"tabId":record.tab,"activity":"stopped","reason":"trial_cwd_unavailable"}));
            }
            let rpc = state.direct.connection.as_ref()
                .filter(|connection| connection.ready && connection.rpc.failure().is_none())
                .ok_or("trial_connection_unconfirmed")?.rpc.clone();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                let child = data.codex_child_mut().ok_or("trial_process_unconfirmed")?;
                if child.targets.contains(&record.tab) { return Err("trial_writer_busy"); }
                child.targets.push(record.tab);
                Ok(())
            })?;
            let operation = Uuid::new_v4();
            state.direct.resume_errors.remove(&record.tab);
            state.direct.recovery_generations.remove(&record.tab);
            state.direct.opening.insert(record.tab, operation);
            (record, rpc, operation)
        };
        let confirmed = request.existing_tab.and(request.replace_missing_thread);
        self.open_thread(label, placement, record, rpc, operation, confirmed).await
    }

    /// The window's layout after a wait inside a start (`Placements::follow`); a place that is gone keeps the
    /// reference it had, which the next check refuses.
    pub(super) fn followed(&self, label: &str, placement: PlacementRef, place: &Place) -> PlacementRef {
        self.lock().placements.follow(label, placement, place).unwrap_or(placement)
    }

    /// Before anything was sent: take back what the open set, the ledger's target and the opening mark, so
    /// the tab can be opened again and the writer's slot is free (review SA2-14). Only the open whose
    /// operation holds the mark does. After the frame was written nothing is taken back here: a late reply
    /// still settles the open, and a reply that rejects it takes it back itself.
    fn undo_unsent_open(&self, tab: Uuid, operation: Uuid) {
        let mut state = self.lock();
        if state.direct.opening.get(&tab) != Some(&operation) { return; }
        state.direct.opening.remove(&tab);
        if let Some(store) = state.store.as_mut() {
            let _ = store.edit(|data| {
                if let Some(child) = data.codex_child_mut() { child.targets.retain(|target| *target != tab); }
                Ok(())
            });
        }
    }

    /// Only this child checks login. An interrupted switch holds sending until the check succeeds.
    async fn prepare_connection(
        &self, app: &AppHandle, label: &str, placement: PlacementRef, place: &Place,
    ) -> Result<(), String> {
        let (rpc, spawned, before, preparation) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain {
                return Err(state.busy().into());
            }
            let pane = state.placements.pane(label, placement, place).ok_or("trial_place_unconfirmed")?;
            let cwd = pane.cwd.as_deref().map(PathBuf::from).ok_or("trial_cwd_unavailable")?;
            if !NATIVE_TRIAL_OPEN {
                return Err("trial_native_cli_not_open".into());
            }
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            let before = Checked::of(data);
            let recorded_child = data.codex_child().is_some();
            let health = state.direct.connection.as_ref()
                .map(|connection| (connection.ready && connection.rpc.failure().is_none(), connection.rpc.clone()));
            if state.direct.preparing.is_some() { return Err("trial_writer_busy".into()); }
            let preparation = Uuid::new_v4();
            match health {
                Some((true, _)) if before.confirmed() => return Ok(()),
                Some((true, rpc)) => {
                    state.direct.preparing = Some(preparation);
                    (rpc, false, before, preparation)
                }
                Some((false, _)) => return Err("trial_connection_unconfirmed".into()),
                None => {
                    if recorded_child { return Err(recorded_child_refusal(store).into()); }
                    let cwd = dunce::canonicalize(&cwd).ok().filter(|cwd| cwd.is_dir()).ok_or("trial_cwd_unavailable")?;
                    // DESIGN-C3 §3.2 (C3g step 4): memory for the shared app-server before anything is made.
                    super::capacity::admit(AgentKind::Codex, 0, |_| 0, 0, super::capacity::available_mib())?;
                    let command = connection::command(&cwd)?;
                    let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
                    let connection = self.spawn(app, store, command, Vec::new())?;
                    let rpc = connection.rpc.clone();
                    state.direct.connection = Some(connection);
                    state.direct.preparing = Some(preparation);
                    (rpc, true, before, preparation)
                }
            }
        };
        self.run_preparation(preparation, rpc, spawned, before).await
    }

    /// The preparation under its mark, set just before by the caller. The mark goes however the future
    /// ends, dropped while it waits too (review SA2-15).
    async fn run_preparation(
        &self, preparation: Uuid, rpc: Arc<Rpc>, spawned: bool, before: Checked,
    ) -> Result<(), String> {
        let mark = PreparingMark { coordinator: self.clone(), preparation };
        if spawned {
            let (method, params) = codex_port::initialize();
            let response = rpc.short(method, params).await.map_err(|error| error.message())?;
            rpc.write(&codex_port::initialized()).await.map_err(|error| error.message())?;
            let version = codex_port::version(&response);
            if let Some(connection) = self.lock().direct.connection.as_mut()
                .filter(|connection| Arc::ptr_eq(&connection.rpc, &rpc))
            {
                connection.version = version;
            }
        }
        // Never reuse login evidence from an older child.
        if !spawned && before.confirmed() { return Ok(()); }
        let (method, params) = codex_port::account_read();
        let shared = !spawned && !self.lock().direct.is_idle();
        let reply = if shared {
            rpc.scoped_request(method, params, rpc::SHORT_CALL, std::convert::identity).await
        } else {
            rpc.short(method, params).await
        }.map_err(|error| error.message())?;
        let check = account_check::check(&reply);
        self.record_account_check_since(before, check.is_ok())?;
        if let Err(reason) = check {
            // The server can keep the sign-in it saw on launch. Keep the preparation reserved
            // until the blocking stop settles, even if the caller drops the waiting future.
            tokio::task::spawn_blocking(move || mark.stop_unused(&rpc))
                .await.map_err(|_| super::STOP_UNCONFIRMED)??;
            return Err(reason.into());
        }
        if spawned {
            // If saving the check failed, this child must still be reaped as
            // unfinished, even when a previous child had verified the account.
            let mut state = self.lock();
            if !state.direct.checking(preparation, &rpc) || rpc.failure().is_some() {
                return Err("trial_connection_unconfirmed".into());
            }
            state.direct.connection.as_mut().ok_or("trial_connection_unconfirmed")?.ready = true;
        }
        Ok(())
    }

    fn spawn(
        &self, app: &AppHandle, store: &mut super::store::Store, mut command: tokio::process::Command, targets: Vec<Uuid>,
    ) -> Result<Connection, String> {
        let generation = Uuid::new_v4();
        let intent = ChildIntent {
            operation: Uuid::new_v4(), generation, phase: Phase::Prepared,
            targets, boot_session: connection::os_boot(),
        };
        store.edit(|data| { data.set_codex_child(Some(intent)); Ok(()) })?;
        store.edit(|data| { data.codex_child_mut().unwrap().phase = Phase::Spawning; Ok(()) })?;
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                store.edit(|data| { data.set_codex_child(None); Ok(()) })?;
                return Err("trial_child_not_spawned".into());
            }
        };
        let pid = child.id().ok_or("trial_process_unconfirmed")?;
        let birth = connection::birth(pid).ok_or("trial_process_unconfirmed")?;
        if child.try_wait().map_err(|_| "trial_process_unconfirmed")?.is_some() {
            return Err("trial_process_unconfirmed".into());
        }
        store.edit(|data| { data.codex_child_mut().unwrap().phase = Phase::Observed { pid, birth }; Ok(()) })?;
        let writer = child.stdin.take().ok_or("trial_process_unconfirmed")?;
        let reader = child.stdout.take().ok_or("trial_process_unconfirmed")?;
        let sink = Arc::new(ServerPeer {
            runtime: Arc::downgrade(&self.0), screen: Some(Arc::new(app.clone())), generation,
            transcripts: Some(store.transcripts().clone()),
        });
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, reader, writer, sink.clone());
        self.watch_codex_exit(generation);
        Ok(Connection { generation, rpc, child: Some(child), peer: sink, version: None, ready: false })
    }
}


/// Why one more conversation cannot be opened on the shared child (review SB2-09): the same tab is being
/// opened already (`trial_writer_busy`), or every writer is in use, with the limit for the screen to say
/// (`trial_writers_full:<limit>`).
fn writer_refusal(direct: &Direct, tab: Uuid) -> Option<String> {
    if direct.opening.contains_key(&tab) {
        return Some("trial_writer_busy".into());
    }
    let codex = direct.live.values().filter(|live| live.port.is_codex()).count();
    (codex + direct.opening.len() >= WRITERS).then(|| format!("trial_writers_full:{WRITERS}"))
}

/// The mark of one preparation of the shared connection: let go when its future ends, however it ends, and
/// only if it is still this preparation's (review SA2-15).
struct PreparingMark {
    coordinator: Coordinator,
    preparation: Uuid,
}

impl PreparingMark {
    fn stop_unused(self, rpc: &Arc<Rpc>) -> Result<(), &'static str> {
        self.coordinator.stop_after_account_failure(self.preparation, rpc)
    }
}

impl Drop for PreparingMark {
    fn drop(&mut self) {
        let mut state = self.coordinator.lock();
        if state.direct.preparing == Some(self.preparation) { state.direct.preparing = None; }
    }
}

impl Coordinator {
    async fn open_thread(
        &self, label: &str, placement: PlacementRef, record: Conversation, rpc: Arc<Rpc>, operation: Uuid,
        replace_missing_thread: Option<Uuid>,
    ) -> Result<Value, String> {
        let id = record.tab;
        if record.legacy_codex() {
            self.undo_unsent_open(id, operation);
            return Err("trial_legacy_codex".into());
        }
        let owner = Binding::new(label, placement);
        let state = self.clone();
        let window = owner.window.clone();
        let cwd = record.cwd.clone();
        // The folder was checked before the mark was set; moved or removed since, nothing was sent (review SA2-14).
        let Ok(canonical_cwd) = dunce::canonicalize(&cwd) else {
            self.undo_unsent_open(id, operation);
            return Err("trial_cwd_unavailable".into());
        };
        let previous = record.thread();
        let (requested, archive_floor) = match previous {
            None => (None, Some(0)),
            Some(thread) => {
                // Complete both trees off the RPC thread. Reuse the same
                // discovery for the history boundary before Codex appends.
                let coordinator = self.clone();
                tokio::task::spawn_blocking(move || match coordinator.resume_rollout(thread) {
                    Ok(None) => (None, Some(0)),
                    Ok(Some(scan)) => (Some(thread), scan.history(Uuid::nil(), 0).ok().map(|h| h.fixed_end())),
                    Err(_) => (Some(thread), None),
                }).await.unwrap_or((Some(thread), None))
            }
        };
        let replacing = previous.is_some() && requested.is_none();
        if replacing && previous != replace_missing_thread {
            // A background check may still be running, or the file may have disappeared since it ran.
            self.undo_unsent_open(id, operation);
            return Ok(json!({"tabId":id,"activity":"stopped","reason":"trial_codex_rollout_missing",
                "missingThreadId":previous}));
        }
        let early_rpc = rpc.clone();
        let place = record.place.clone();
        let (command, params) = codex_port::open(requested, &canonical_cwd, record.preferences.model.as_deref());
        let reply = rpc.guarded_start(command, params, |_, write| {
            let state = self.lock();
            if state.placements.follow(&owner.window, owner.placement, &place).is_none()
                || state.direct.opening.get(&id) != Some(&operation) || state.lifecycle.is_some() || state.close.is_some()
            {
                return Err(Failure::NotSent("trial_placement_changed".into()));
            }
            Ok(write())
        }, move |reply| {
            let mut data = state.lock();
            let super::Inner { direct, placements, store, .. } = &mut *data;
            let store = store.as_mut().ok_or_else(|| blocked("trial_store_unavailable"))?;
            if direct.opening.get(&id) != Some(&operation) || !direct.connection.as_ref()
                .is_some_and(|connection| Arc::ptr_eq(&connection.rpc, &early_rpc) && connection.rpc.failure().is_none())
            {
                return Err(blocked("trial_conversation_reference_stale"));
            }
            let body = match reply {
                Ok(body) => body,
                Err(error @ (Failure::NotSent(_) | Failure::Rejected { .. })) => {
                    if direct.opening.get(&id) != Some(&operation) { return Err(error); }
                    store.edit(|data| {
                        data.codex_child_mut().ok_or("trial_process_unconfirmed")?.targets.retain(|target| *target != id);
                        Ok(())
                    }).map_err(blocked)?;
                    direct.opening.remove(&id);
                    if let Some(reason) = requested.and_then(|_| resume_refusal(&error)) {
                        direct.resume_errors.insert(id, reason);
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            };
            // Display the effective policy from this child, including on resume. Never set it on a request.
            let no_approval = body.get("approvalPolicy").and_then(Value::as_str) == Some("never");
            let parsed: schema::ThreadReply = serde_json::from_value(body)
                .map_err(|_| Failure::Unknown("trial_thread_reply_invalid".into()))?;
            let thread = Uuid::parse_str(&parsed.thread.id).ok().filter(|thread| !thread.is_nil())
                .ok_or_else(|| Failure::Unknown("trial_thread_reply_invalid".into()))?;
            if requested.is_some_and(|expected| thread != expected)
                || replacing && previous == Some(thread)
                || dunce::canonicalize(&parsed.thread.cwd).ok().as_deref() != Some(canonical_cwd.as_path())
                || direct.live.values().any(|row| row.reference.thread_id == parsed.thread.id)
            {
                return Err(Failure::Unknown("trial_thread_owner_unconfirmed".into()));
            }
            let generation = direct.connection.as_ref().ok_or_else(|| blocked("trial_connection_unconfirmed"))?.generation;
            store.edit(|data| {
                let child = data.codex_child().filter(|child| child.generation == generation
                    && child.targets.contains(&id)).ok_or("trial_process_unconfirmed")?;
                let _ = child;
                if data.conversations.values().any(|row| row.tab != id && row.thread() == Some(thread)) {
                    return Err("trial_thread_owner_unconfirmed");
                }
                let entry = data.conversations.get_mut(&id).ok_or("trial_conversation_not_found")?;
                if replacing && (entry.thread() != previous || entry.legacy_codex() || entry.archived
                    || entry.allocation != record.allocation || entry.place != record.place)
                {
                    return Err("trial_conversation_reference_stale");
                }
                entry.session = Some(SessionId::Codex(thread));
                // Only a verified open may bind this tab to the new writer for stop and quota checks.
                entry.account = data.accounts.codex.account;
                Ok(())
            }).map_err(|reason| Failure::Unknown(reason.into()))?;
            direct.opening.remove(&id);
            let now = placements.follow(&window, placement, &record.place);
            let mut slot = Live::new(Binding::new(&window, now.unwrap_or(placement)), generation, id, parsed.thread.id);
            slot.archive_floor = archive_floor;
            // This also identifies a resume whose older recording could not be read.
            slot.resumed = requested.is_some();
            slot.no_approval = no_approval;
            slot.turns.configuration.requested = record.preferences.clone();
            slot.turns.configuration.effective = ModelSettings {
                model: parsed.model,
                effort: parsed.reasoning_effort,
                mode: parsed.collaboration_mode.map(|mode| mode.mode),
            };
            let allowed = now.is_some();
            let mut result = json!(slot.status(record.cwd.to_string_lossy().into_owned(), None));
            if replacing {
                // A queued send may cross thread IDs only with this proof
                // from the successful, committed replacement of this tab.
                direct.known_rollouts.remove(&id);
                result["replacedThreadId"] = json!(previous);
            }
            let peer = direct.connection.as_ref().unwrap().peer.clone();
            let thread_id = slot.reference.thread_id.clone();
            direct.live.insert(id, slot);
            let mut deferred = Vec::new();
            direct.early.retain(|row| {
                if row.params["threadId"] == thread_id {
                    deferred.push(row.clone());
                    false
                } else {
                    true
                }
            });
            drop(data);
            for row in deferred {
                if let Some(id) = row.id {
                    if let Some(response) = peer.request_in(&row.method, &row.params, &id, row.envelope) {
                        let rpc = early_rpc.clone();
                        tokio::spawn(async move { let _ = rpc.write(&response).await; });
                    }
                } else {
                    peer.notification_in(&row.method, &row.params, row.envelope).map_err(Failure::Unknown)?;
                }
            }
            if allowed { Ok(result) } else { Err(blocked("trial_placement_changed")) }
        }).await;
        // Refused before the frame was registered (the reply table is full, the ids ran out): the reply
        // above never ran, so nothing took the open back (review SA2-14).
        if matches!(reply, Err(Failure::NotSent(_))) { self.undo_unsent_open(id, operation); }
        reply.map_err(|error| requested.and_then(|_| resume_refusal(&error))
            .map_or_else(|| error.message(), str::to_owned))
    }

    fn authorize(
        &self, window: &Window, registry: &WindowRegistry, actor: &Actor, reference: &ConversationRef,
    ) -> Result<(Binding, Destination), String> {
        let where_ = placement(registry, window.label(), actor)?;
        let owner = Binding::new(window.label(), where_);
        let state = self.lock();
        exists(&state, &owner, reference).map_err(|error| error.message())?;
        let destination = match state.direct.live.get(&reference.tab_id).ok_or("trial_conversation_reference_stale")?.port {
            Port::Codex => Destination::Codex(state.direct.rpc_for(reference)?),
            Port::Acp(_) => Destination::Acp(state.direct.rpc_for(reference)?),
            Port::Claude => Destination::Claude,
        };
        Ok((owner, destination))
    }

    pub(super) async fn send(&self, window: &Window, registry: &WindowRegistry, send: Send) -> Result<Value, String> {
        let Send { actor, send } = send;
        validate_text(&send.text)?;
        let operation = Uuid::parse_str(&send.operation_id).map_err(|_| "trial_operation_invalid")?;
        let reference = send.conversation;
        let (owner, destination) = self.authorize(window, registry, &actor, &reference)?;
        match destination {
            Destination::Codex(rpc) => self.send_codex(owner, rpc, reference, operation, send.text, send.preferences).await,
            Destination::Acp(_) => self.send_acp(owner, reference, send.text, send.preferences, operation).await,
            Destination::Claude => self.send_claude(owner, reference, send.text, send.preferences, operation).await,
        }
    }

    async fn send_codex(
        &self, owner: Binding, rpc: Arc<Rpc>, reference: ConversationRef, operation: Uuid, text: String, preferences: Preferences,
    ) -> Result<Value, String> {
        let ((method, params), source) = {
            let mut state = self.lock();
            exists(&state, &owner, &reference).map_err(|error| error.message())?;
            let super::Inner { direct, store, .. } = &mut *state;
            let live = direct.live.get_mut(&reference.tab_id).unwrap();
            if live.requests.cards().next().is_some() { return Err("trial_answer_pending".into()); }
            let call = codex_port::start_turn(&reference.thread_id, &text, &preferences,
                live.turns.configuration.effective.model.as_deref());
            store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
                let entry = data.conversations.get_mut(&reference.tab_id).ok_or("trial_conversation_not_found")?;
                entry.draft.clone_from(&text);
                Ok(())
            })?;
            live.turns.begin(operation, preferences).map_err(|error| blocked(error).message())?;
            (call, self.clone())
        };
        let response = rpc.guarded_start(method, params, |remaining, write| {
            let mut state = self.lock();
            if remaining > 0 {
                exists(&state, &owner, &reference)?;
                let live = state.direct.live.get_mut(&reference.tab_id).unwrap();
                if live.requests.cards().next().is_some() { return Err(blocked("trial_answer_pending")); }
                live.turns.writing(operation).map_err(blocked)?;
                return Ok(write());
            }
            let super::Inner { direct, placements, .. } = &mut *state;
            if direct.delivery_target(&reference).and_then(|live| live.turns.active_operation()) != Some(operation) {
                return Ok(write());
            }
            let connection = direct.connection.as_ref().map(|connection| (connection.peer.clone(), connection.rpc.clone()));
            let live = direct.live.get_mut(&reference.tab_id).unwrap();
            let result = write();
            if matches!(&result, Poll::Ready(Ok(_))) {
                let boundary = live.journal.sequence;
                match &connection {
                    Some((peer, rpc)) => peer.committed(placements, live, Some(rpc), operation, boundary),
                    None => live.turns.committed(operation, boundary).map(|_| ()),
                }.map_err(blocked)?;
            }
            Ok(result)
        }, {
            let reference = reference.clone();
            move |reply| {
                let mut state = source.lock();
                let super::Inner { direct, store, placements, .. } = &mut *state;
                // Keep a guard refusal before the first byte distinct from an
                // unconfirmed outcome when a reply arrives for an old operation.
                let changed = |reason: &'static str| match &reply {
                    Err(Failure::NotSent(_)) => blocked(reason),
                    _ => Failure::Unknown(reason.into()),
                };
                let target = direct.delivery_target(&reference)
                    .ok_or_else(|| changed("trial_conversation_reference_stale"))?;
                // A start and completion can both arrive before the receipt. Do not
                // apply an old receipt to a different attempt that has since started.
                if target.turns.active_operation() != Some(operation)
                    && (target.turns.active_operation().is_some() || target.turns.turn_named(operation).is_none())
                {
                    return Err(changed("trial_operation_changed"));
                }
                let peer = direct.connection.as_ref().map(|connection| connection.peer.clone());
                let rpc = direct.connection.as_ref().map(|connection| connection.rpc.clone());
                let live = direct.live.get_mut(&reference.tab_id).unwrap();
                match reply {
                    Ok(body) => {
                        let turn = body["turn"]["id"].as_str().ok_or_else(|| Failure::Unknown("trial_turn_reply_invalid".into()))?;
                        match peer {
                            Some(peer) => peer.reply_accepted(placements, live, rpc.as_ref(), operation, turn),
                            None => live.turns.acknowledge(operation, turn).map(|_| ()),
                        }.map_err(|error| Failure::Unknown(format!("{error:?}")))?;
                        if let Some(store) = store.as_mut() {
                            store.clear_accepted_draft(reference.tab_id, &text);
                        }
                        Ok(json!(TurnReceipt { turn_id: turn.into() }))
                    }
                    Err(error @ (Failure::Rejected { .. } | Failure::NotSent(_))) => {
                        if ServerPeer::refuse_start(live, rpc.as_ref(), operation).is_err() {
                            let _ = live.turns.timeout(operation);
                            return Err(Failure::Unknown("trial_turn_unconfirmed".into()));
                        }
                        Err(error)
                    }
                    Err(error) => {
                        let _ = live.turns.timeout(operation);
                        Err(error)
                    }
                }
            }
        }).await;
        if let Err(error) = &response {
            let mut state = self.lock();
            if state.direct.delivery_target(&reference).and_then(|live| live.turns.active_operation()) == Some(operation) {
                let live = state.direct.live.get_mut(&reference.tab_id).unwrap();
                // Before RPC registration (e.g. a full reply table), no callback ran to release the send.
                if !matches!(error, Failure::NotSent(_))
                    || ServerPeer::refuse_start(live, Some(&rpc), operation).is_err()
                {
                    let _ = live.turns.timeout(operation);
                }
            }
        }
        response.map_err(|error| {
            if active_writer(&error) { "trial_thread_active_writer".to_owned() } else { error.message() }
        })
    }

    pub(super) async fn steer(
        &self, window: &Window, registry: &WindowRegistry, request: Steer,
    ) -> Result<Value, String> {
        validate_text(&request.text)?;
        let (owner, destination) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        match destination {
            Destination::Codex(rpc) => self.steer_owned(owner, rpc, request).await,
            Destination::Acp(_) => self.steer_acp(owner, &request.conversation),
            Destination::Claude => self.steer_claude(owner, request).await,
        }
    }

    async fn steer_owned(&self, owner: Binding, rpc: Arc<Rpc>, request: Steer) -> Result<Value, String> {
        let (method, params) = codex_port::steer(&request.conversation.thread_id, &request.turn, &request.text);
        let reply = rpc.guarded_short(method, params, |_, write| {
            let state = self.lock();
            exists(&state, &owner, &request.conversation)?;
            let live = &state.direct.live[&request.conversation.tab_id];
            if live.requests.cards().next().is_some() { return Err(blocked("trial_answer_pending")); }
            live.turns.steer(&request.turn).map_err(blocked)?;
            Ok(write())
        }).await.map_err(|error| error.message())?;
        if let Some(store) = self.lock().store.as_mut() {
            store.clear_accepted_draft(request.conversation.tab_id, &request.text);
        }
        Ok(reply)
    }

    pub(super) async fn interrupt(
        &self, window: &Window, registry: &WindowRegistry, request: Interrupt,
    ) -> Result<Value, String> {
        let (owner, destination) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        match destination {
            Destination::Codex(rpc) => self.interrupt_owned(owner, rpc, request).await,
            Destination::Acp(_) => self.interrupt_acp(owner, request.conversation, request.turn).await,
            Destination::Claude => self.interrupt_claude(owner, request).await,
        }
    }

    async fn interrupt_owned(&self, owner: Binding, rpc: Arc<Rpc>, request: Interrupt) -> Result<Value, String> {
        let (method, params) = codex_port::interrupt(&request.conversation.thread_id, &request.turn);
        rpc.guarded_short(method, params, |_, write| {
            let state = self.lock();
            exists(&state, &owner, &request.conversation)?;
            state.direct.live[&request.conversation.tab_id].turns.interrupt(&request.turn).map_err(blocked)?;
            Ok(write())
        }).await.map(|_| Value::Null).map_err(|error| error.message())
    }

    pub(super) async fn answer(
        &self, window: &Window, registry: &WindowRegistry, request: Respond,
    ) -> Result<Value, String> {
        let (owner, destination) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        match destination {
            Destination::Codex(rpc) | Destination::Acp(rpc) => self.respond_owned(owner, rpc, request).await,
            Destination::Claude => self.answer_claude(owner, request).await,
        }
    }

    async fn respond_owned(&self, owner: Binding, rpc: Arc<Rpc>, request: Respond) -> Result<Value, String> {
        let (frame, peer) = {
            let state = self.lock();
            let live = state.direct.live.get(&request.conversation.tab_id).ok_or("trial_conversation_reference_stale")?;
            // Only the current card can authorize a one-time answer. The Codex version is for display.
            // Recheck the card and its scope before each write. If the child already resolved
            // it during flush, the RPC finishes the flush without a second resolution here.
            let peer = match live.port {
                Port::Acp(_) => live.acp.as_ref().and_then(|acp| state.direct.acp.get(&acp.slot))
                    .ok_or("trial_connection_unconfirmed")?.peer.server().clone(),
                Port::Claude => return Err("trial_answer_unavailable".into()),
                Port::Codex => {
                    let connection = state.direct.connection_for(&request.conversation)?;
                    if matches!(&request.answer, Answer::Accept) && !matches!(
                        live.requests.card(request.request_id).map(|card| &card.prompt),
                        Some(Prompt::CommandApproval { can_accept: true, .. }
                            | Prompt::FileApproval { can_accept: true, request_valid: true, .. })
                    ) {
                        return Err("trial_answer_unavailable".into());
                    }
                    (*connection.peer).clone()
                }
            };
            let frame = live.requests.answer_frame(request.request_id, request.answer.clone())?;
            (frame, peer)
        };
        rpc.write_checked(&frame, |remaining, write| {
            let mut state = self.lock();
            if remaining > 0 {
                exists(&state, &owner, &request.conversation)?;
            } else if state.direct.delivery_target(&request.conversation).is_none() {
                return Ok(write());
            }
            let super::Inner { direct, placements, .. } = &mut *state;
            let live = direct.live.get_mut(&request.conversation.tab_id).unwrap();
            if live.requests.answer_frame(request.request_id, request.answer.clone()).ok().as_ref() != Some(&frame) {
                return Err(blocked("trial_answer_changed"));
            }
            let poll = write();
            if remaining == 0 && matches!(&poll, Poll::Ready(Ok(_))) {
                let origin = live.requests.origin_for(request.request_id).cloned();
                let turn = origin.as_ref().map(|key| key.turn.clone());
                let receipt = live.requests.receipt_of_card(request.request_id);
                if let Resolution::Resolved(request_id) = live.requests.answered(request.request_id) {
                    if let Some(key) = origin { live.edits.remove(&key); }
                    if let Some(receipt) = receipt {
                        live.turns.release(&receipt.to_string());
                    }
                    // The same door as the child's own resolution, so text held for its batch goes first (F1A-01).
                    peer.publish(placements, live, turn, Notice::RequestResolved {
                        request_id, source: Some(AnswerSource::LocalUi),
                    });
                }
            }
            Ok(poll)
        }).await.map(|_| Value::Null).map_err(|error| error.message())
    }

    pub(super) async fn history(
        &self, window: &Window, registry: &WindowRegistry, request: History,
    ) -> Result<Value, String> {
        let label = window.label().to_owned();
        let where_ = placement(registry, &label, &request.actor)?;
        let coordinator = self.clone();
        tokio::task::spawn_blocking(move || {
            coordinator.history_at(&label, where_, request.tab, request.lease, request.position.as_deref())
        }).await.map_err(|_| "trial_history_unconfirmed".to_owned())?
    }

    /// Ok(None) is the only result that permits replacing a saved thread.
    /// An unreadable home or subtree, ambiguity and compressed records all
    /// defer to Codex. Look again on start even if the screen just checked.
    fn resume_rollout(&self, thread: Uuid) -> Result<Option<rollouts::Discovery>, &'static str> {
        if thread.is_nil() { return Err("trial_history_unconfirmed"); }
        let directory = self.lock().store.as_ref().ok_or("trial_store_unavailable")?.directory().to_owned();
        let home = super::default_account::history_home(&directory)?;
        rollouts::find_for_resume(&home, thread)
    }

    fn history_at(
        &self, label: &str, placement: PlacementRef, tab: Uuid, lease: Option<Uuid>, position: Option<&str>,
    ) -> Result<Value, String> {
        let position = position.map(decimal).transpose()?;
        let mut state = self.lock();
        state.prune_history();
        let super::Inner { placements, store, direct, .. } = &mut *state;
        if !placements.current(label, placement) { return Err("trial_placement_changed".into()); }
        let store = store.as_ref().ok_or("trial_store_unavailable")?;
        let record = store.view()?.conversations.get(&tab)
            .filter(|record| !record.archived && placements.pane(label, placement, &record.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        let thread = record.thread().ok_or("trial_history_unavailable")?;
        let lease = match lease {
            Some(lease) => lease,
            None => {
                if position.is_some() { return Err("trial_history_lease_stale".into()); }
                direct.history.retain(|_, row| row.tab != tab || !row.owner.owns(label, placement));
                if direct.history.len() >= MAX_HISTORY_LEASES {
                    // A checked-out reader must keep its revocable slot until it returns.
                    let idle = direct.history.iter().filter(|(_, row)| row.reader.is_some())
                        .min_by_key(|(_, row)| row.last_used)
                        .map(|(id, _)| *id).ok_or("trial_history_capacity")?;
                    direct.history.remove(&idle);
                }
                let legacy = record.legacy_codex();
                let home = if legacy {
                    connection::dedicated_home(store.directory())?
                } else {
                    super::default_account::history_home(store.directory())?
                };
                let (subscription, live_after) = direct.live.get(&tab)
                    .map(|live| (live.reference.subscription_id, live.journal.sequence))
                    .unwrap_or((record.allocation, 0));
                let archive_messages = direct.live.get(&tab).and_then(|live|
                    (!live.journal.snapshot_omitted).then_some(live.archive_floor).flatten()
                        .map(|floor| (floor, live.journal.snapshot())));
                let lease = Uuid::new_v4();
                direct.history.insert(lease, HistoryLease {
                    owner: Binding::new(label, placement), tab, allocation: record.allocation, thread, legacy,
                    last_used: Instant::now(),
                    reader: Some(HistoryReader {
                        home, subscription, live_after, archive_messages, loaded: None, next_end: None,
                    }),
                });
                lease
            }
        };
        // Leave the lease in place while reading. Account changes, a new read, moving
        // or closing the tab can revoke it without waiting for any filesystem I/O.
        let row = direct.history.get_mut(&lease).filter(|row|
            row.tab == tab && row.owner.owns(label, placement)).ok_or("trial_history_lease_stale")?;
        let mut reader = row.reader.take().ok_or("trial_history_lease_stale")?;
        drop(state);
        let result = reader.page(thread, position);
        let mut state = self.lock();
        state.prune_history();
        let direct = &mut state.direct;
        let row = direct.history.get_mut(&lease).ok_or("trial_history_lease_stale")?;
        if direct.live.get(&tab).map_or(row.allocation, |live| live.reference.subscription_id) != reader.subscription {
            direct.history.remove(&lease);
            return Err("trial_history_lease_stale".into());
        }
        match result {
            Ok(page) => {
                if page.start == 0 {
                    direct.history.remove(&lease);
                } else {
                    row.last_used = Instant::now();
                    row.reader = Some(reader);
                }
                drop(state);
                Ok(json!({"lease": lease, "pending": false, "boundary": page.boundary, "page": page}))
            }
            Err(error) => {
                direct.history.remove(&lease);
                Err(error.into())
            }
        }
    }
}

impl HistoryReader {
    fn page(&mut self, thread: Uuid, position: Option<u64>) -> Result<rollouts::OlderPage, &'static str> {
        // A renewed lease can skip pages already displayed under the same verified
        // boundary. Only move backwards; older() checks the actual line break.
        match (position, self.next_end) {
            (None, None) => {}
            (Some(end), Some(edge)) if end > 0 && end <= edge => {}
            _ => return Err("trial_history_boundary_changed"),
        }
        if self.loaded.is_none() {
            let scan = rollouts::find_rollout(&self.home, thread)?;
            let mut history = scan.history(self.subscription, self.live_after).map_err(|_| "trial_history_unconfirmed")?;
            if let Some((floor, messages)) = self.archive_messages.take() {
                history.match_live_messages(floor, &messages).map_err(|_| "trial_history_unconfirmed")?;
            }
            self.loaded = Some(history);
        }
        let page = self.loaded.as_mut().unwrap().older(position)
            .map_err(|error| if error.kind() == std::io::ErrorKind::InvalidData {
                "trial_history_boundary_changed"
            } else {
                "trial_history_unconfirmed"
            })?;
        self.next_end = Some(page.start);
        Ok(page)
    }
}

fn validate_text(text: &str) -> Result<(), &'static str> {
    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES { Err("trial_input_invalid") } else { Ok(()) }
}


/// The event the screen listens to for a conversation's notices.
const NOTICE_EVENT: &str = "mycmux://agent-wire-notice";

/// The one operation that hands a body to a window under an event's name. Production sends it with
/// `emit_to`; a test gives its own screen, so the window, the event's name and the body are compared there
/// (C3f1 review F1B2-11). `Send` is spelled out: this file has a request of its own by that name.
pub(super) trait Screen: std::marker::Send + Sync {
    fn send(&self, window: &str, event_name: &str, body: &Event);
    fn recovery(&self, _window: &str, _message: &Value) {}
}

impl Screen for AppHandle {
    fn recovery(&self, window: &str, message: &Value) {
        let _ = self.emit_to(window, NOTICE_EVENT, message);
    }

    fn send(&self, window: &str, event_name: &str, body: &Event) {
        let _ = self.emit_to(window, event_name, body);
    }
}

#[derive(Clone)]
struct ServerPeer {
    runtime: Weak<Runtime>,
    screen: Option<Arc<dyn Screen>>,
    generation: Uuid,
    /// The store's transcript writer; none in tests that do not look at transcripts.
    transcripts: Option<transcript::Writer>,
}

impl super::Inner {
    /// A slow request or a child waiting for initialize is not a lost transport.
    pub(super) fn failed_connection(&self) -> Option<Uuid> {
        let connection = self.direct.connection.as_ref()?;
        (connection.ready && connection.rpc.failure().is_some()
            && (connection.child.is_some() || self.direct.recovering == Some(connection.generation)))
            .then_some(connection.generation)
    }

    pub(super) fn recovery_pending(&self) -> bool {
        self.store.as_ref().is_some_and(Store::child_from_earlier_boot) || self.failed_connection().is_some()
    }

    /// Record which turns were in flight before Turns::lost obscures that distinction.
    fn queue_recovery(&mut self, generation: Uuid) -> bool {
        if self.failed_connection() != Some(generation) || self.direct.recovering.is_some() { return false; }
        let Some(data) = self.store.as_ref().and_then(|s| s.view().ok()) else { return false; };
        let Some(child) = data.codex_child().filter(|c| c.generation == generation) else { return false; };
        if self.screen.is_none() {
            self.screen = self.direct.connection.as_ref().and_then(|c| c.peer.screen.clone());
        }
        self.direct.recovering = Some(generation);
        self.direct.uncertain = true;
        for tab in &child.targets {
            let active = self.direct.live.get(tab).is_some_and(|live| {
                live.requests.cards().next().is_some() || !matches!(live.turns.activity(), Activity::Ready | Activity::Closing)
            });
            let reason = if data.conversations.get(tab).is_some_and(|row| row.thread().is_none()) {
                "trial_connection_unsaved"
            } else if active {
                "trial_connection_lost"
            } else {
                "trial_connection_stopped"
            };
            self.direct.resume_errors.insert(*tab, reason);
            self.direct.recovery_generations.insert(*tab, generation);
        }
        self.notify_codex(generation, &child.targets, "stopping");
        true
    }
}

impl Coordinator {
    /// A worker may settle a queued disconnect during its own close, once
    /// unsubscribe/list has returned. Other callers wait for that worker.
    pub(super) fn recover_connection(
        &self, expected: Uuid, owner: Option<Uuid>, retry: bool,
    ) -> Result<(), &'static str> {
        use super::{slots::ChildSlot, CODEX_STOP_FAILED, StoppingSlot};
        let slot = ChildSlot::CODEX;
        let mut state = self.lock();
        let mut waited = false;
        loop {
            // Recheck both generation and transport after every wait. A new
            // connection, even if it too failed, has its own recovery.
            if state.failed_connection() != Some(expected) { return Ok(()); }
            if state.direct.recovering.is_none() && !state.queue_recovery(expected) {
                return Err(CODEX_STOP_FAILED);
            }
            if state.failed_codex == Some(expected) && (waited || !retry) {
                return Err(CODEX_STOP_FAILED);
            }
            if !state.stopping.contains(&slot) && !state.direct.preparing() && state.lifecycle.is_none()
                && (state.worker.is_none() || state.worker == owner) { break; }
            waited = true;
            state = self.0.stopped.wait_timeout(state, std::time::Duration::from_millis(100))
                .unwrap_or_else(|error| error.into_inner()).0;
        }
        let intent = state.store.as_ref().ok_or("trial_store_unavailable")?.codex_stop_record()?
            .filter(|child| child.generation == expected).cloned().ok_or(CODEX_STOP_FAILED)?;
        let Phase::Observed { pid, birth } = intent.phase else { return Err(CODEX_STOP_FAILED); };
        let rpc = state.direct.connection.as_ref().filter(|c| c.generation == expected && c.rpc.failure().is_some())
            .ok_or(CODEX_STOP_FAILED)?.rpc.clone();
        let mut child = state.direct.take_child(expected).ok_or(CODEX_STOP_FAILED)?;
        let mut outstanding = std::mem::take(&mut state.direct.outstanding);
        state.stopping.insert(slot);
        if state.failed_codex.take().is_some() { state.notify_codex(expected, &intent.targets, "stopping"); }
        drop(state);
        let _owner = StoppingSlot { coordinator: self, slot };
        let stopped = super::native_stop::stop_codex(&mut child, pid, birth, &mut outstanding,
            |deadline| rpc.close_failed_codex_input(deadline));
        let mut state = self.lock();
        if state.direct.recovering != Some(expected) { return Err(CODEX_STOP_FAILED); }
        let settled = stopped.and_then(|()| {
            state.store.as_mut().ok_or("trial_store_unavailable")?.clear_stopped_codex(&intent)
        });
        if settled.is_err() {
            state.direct.return_child(expected, child);
            state.direct.outstanding = outstanding;
            state.failed_codex = Some(expected);
            state.notify_codex(expected, &intent.targets, "failed");
            return Err(CODEX_STOP_FAILED);
        }
        // The failed RPC never applies its pending replies. Reset also clears
        // opening, early notices, timers, pending cards and old history leases.
        state.direct.reset_codex();
        state.notify_codex(expected, &intent.targets, "stopped");
        Ok(())
    }

    pub(super) fn finish_failed_connection(&self, owner: Option<Uuid>, retry: bool) -> Result<(), &'static str> {
        let generation = self.lock().failed_connection();
        if let Some(generation) = generation { self.recover_connection(generation, owner, retry)?; }
        Ok(())
    }

    /// A command may inherit stdout. Detect an exited child even when that
    /// pipe has not reached EOF. Do not keep the coordinator or RPC alive.
    fn watch_codex_exit(&self, generation: Uuid) {
        let runtime = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                let Some(runtime) = runtime.upgrade() else { return; };
                let rpc = {
                    let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
                    let Some(connection) = state.direct.connection.as_mut().filter(|c| c.generation == generation)
                        else { return; };
                    if connection.rpc.failure().is_some() { return; }
                    connection.child.as_mut().and_then(|child| child.try_wait().ok().flatten())
                        .map(|_| connection.rpc.clone())
                };
                if let Some(rpc) = rpc {
                    rpc.lose("Codex process exited");
                    return;
                }
            }
        });
    }
}

impl super::Inner {
    /// Only the current owning window sees the identifiers for its tabs.
    pub(super) fn notify_codex(&self, generation: Uuid, targets: &[Uuid], phase: &str) {
        let Some(screen) = self.screen.as_ref().or_else(|| {
            self.direct.connection.as_ref()?.peer.screen.as_ref()
        }) else { return; };
        let Some(store) = self.store.as_ref() else { return; };
        let mut windows: BTreeMap<&str, Vec<Uuid>> = BTreeMap::new();
        for tab in targets {
            let Some(place) = store.codex_notice_place(tab) else { continue; };
            if let Some(window) = self.placements.stop_window(place) {
                windows.entry(window).or_default().push(*tab);
            }
        }
        for (window, tabs) in windows {
            screen.recovery(window, &json!({"codexRecovery":{"generation":generation, "phase":phase, "tabs":tabs}}));
        }
    }
}

impl ServerPeer {
    /// DESIGN-C3 §8.1 (C3f1): streamed text goes to the screen at its paragraph boundaries, at most every
    /// 400 ms, and the rest when it has been idle for 800 ms. Held text goes before any notice that is not
    /// text (C3D-030). The journal records what was sent, so the snapshot matches the screen.
    fn publish(&self, placements: &super::placement::Placements, live: &mut Live, turn: Option<String>, notice: Notice) {
        for (turn, notice) in live.shaper.push(turn, notice) {
            self.publish_now(placements, live, turn, notice);
        }
        self.wake_for(live);
    }

    /// Keeps one task, for the earliest held text of the conversation: an earlier deadline takes the place of
    /// the task asleep, and nothing held calls it off (F1A-04). Without a Tokio runtime (synchronous tests)
    /// the text waits for the next notice that is not text.
    fn wake_for(&self, live: &mut Live) {
        let Some(due) = live.shaper.next_due() else {
            live.wake.cancel();
            return;
        };
        if live.wake.due == Some(due) { return; }
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return; };
        live.wake.cancel();
        live.wake.due = Some(due);
        let generation = live.wake.generation;
        let peer = self.clone();
        let tab = live.reference.tab_id;
        #[cfg(test)]
        let woke = live.wake.woke.clone();
        live.wake.task = Some(handle.spawn(async move {
            tokio::time::sleep_until(tokio::time::Instant::from_std(due)).await;
            #[cfg(test)]
            { woke.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
            peer.paced(tab, due, generation);
        }));
    }

    fn paced(&self, tab: Uuid, due: Instant, generation: u64) {
        let Some(runtime) = self.runtime.upgrade() else { return; };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, .. } = &mut *state;
        let Some(live) = direct.live.get_mut(&tab).filter(|live| live.reference.generation == self.generation) else {
            return;
        };
        // Only the wake-up that is wanted does anything: a later one took this one's place, or what was held
        // has gone out (F1A-04).
        if live.wake.generation != generation || live.wake.due != Some(due) { return; }
        live.wake.due = None;
        live.wake.task = None;
        if live.shaper.next_due().is_none() { return; }
        #[cfg(test)]
        { live.ticks += 1; }
        for (turn, notice) in live.shaper.tick() {
            self.emit(placements, live, turn, notice);
        }
        self.wake_for(live);
    }

    fn publish_start(
        &self, placements: &Placements, live: &mut Live, turn: Option<String>, notice: Notice, checked: Vec<FileEdit>, stamp: Option<i64>,
    ) {
        if let Notice::ToolStarted { item_id, .. } = &notice {
            self.review_edits(placements, live, &turn, Some(item_id), &checked, FileSource::Started(stamp));
        }
        self.publish(placements, live, turn, notice);
    }

    fn publish_now(&self, placements: &Placements, live: &mut Live, turn: Option<String>, notice: Notice) {
        if let Some(turn_id) = &turn {
            match &notice {
                Notice::TurnCompleted { .. } => live.edits.retain(|origin, _| &origin.turn != turn_id),
                // Even a change that needed no approval is finished. Pending cards own their copy.
                Notice::ToolCompleted { item_id, .. } => {
                    live.edits.remove(&Origin { turn: turn_id.clone(), item: item_id.clone() });
                }
                _ => {}
            }
        }
        if let Notice::FileChange { item_id, changes, output: None, .. } = &notice {
            self.review_edits(placements, live, &turn, item_id.as_deref(), changes, FileSource::Preview);
        }
        self.emit(placements, live, turn, notice);
    }

    /// A preview may omit deleted text or line numbers. Only a file start can supply an approval.
    /// A different preview after that start revokes it, even if the card is still waiting for its turn.
    fn review_edits(
        &self, placements: &Placements, live: &mut Live, turn: &Option<String>, item: Option<&str>,
        changes: &[FileEdit], source: FileSource,
    ) {
        let turn_id = turn.as_deref().filter(|id| !id.trim().is_empty());
        let item_id = item.filter(|id| !id.trim().is_empty());
        let matches_origin = |key: &Origin| {
            turn_id.is_none_or(|id| id == key.turn) && item_id.is_none_or(|id| id == key.item)
        };
        let mut confirmed = matches!(source, FileSource::Started(_)) && schema::displayable_edits(changes);
        if let (Some(turn), Some(item)) = (turn_id, item_id) {
            let key = Origin { turn: turn.into(), item: item.into() };
            let (pending, retired) = live.requests.file_start_claims(&key);
            confirmed &= pending <= 1 && !retired;
            if let Some(previous) = live.edits.get_mut(&key) {
                if previous.changes.as_slice() != changes {
                    *previous = Patch::default();
                    confirmed = false;
                }
            } else if let (0, false, FileSource::Started(emitted_at_ms)) = (pending, retired, source) {
                // The card owns its changes once requested. Only unclaimed starts are evictable.
                if live.edits.len() >= 128 {
                    let oldest = live.edits.iter().min_by_key(|(_, patch)| patch.sequence)
                        .map(|(origin, _)| origin.clone());
                    if let Some(oldest) = oldest { live.edits.remove(&oldest); }
                }
                live.edits.insert(key, Patch { sequence: live.journal.sequence, changes: changes.to_vec(), emitted_at_ms });
            }
        } else {
            confirmed = false;
            for (_, patch) in live.edits.iter_mut().filter(|(key, _)| matches_origin(key)) {
                *patch = Patch::default();
            }
        }
        let revise = |card: &Interaction, unpublished: bool| {
            if !matches_origin(live.requests.origin_for(card.request_id)?) { return None; }
            let Prompt::FileApproval { changes: shown, reason, grant_root, request_valid, .. } = &card.prompt else { return None; };
            // No start yet, or a duplicate of the exact content already shown.
            if (matches!(source, FileSource::Preview) && shown.is_empty()) || (!shown.is_empty() && shown.as_slice() == changes) { return None; }
            // Once visible, a disabled card must never become an enabled one.
            let valid = unpublished && *request_valid && confirmed && shown.is_empty();
            Some((card.request_id, Prompt::FileApproval {
                changes: if valid { changes.to_vec() } else { Vec::new() },
                reason: reason.clone(), grant_root: grant_root.clone(),
                request_valid: valid, can_accept: valid,
                patch_emitted_at_ms: match source {
                    FileSource::Started(Some(time)) => Some(time.to_string()),
                    _ => None,
                },
            }))
        };
        let revisions: Vec<_> = live.requests.cards().filter_map(|card| revise(card, false)).collect();
        // A request still waiting for its turn needs the same validation, even if the cache is full.
        let unshown: Vec<_> = live.requests.unpublished().filter_map(|card| revise(card, true)).collect();
        // If the request came first, its card now owns the changes too.
        if !revisions.is_empty() || !unshown.is_empty() {
            if let (Some(turn), Some(item)) = (turn_id, item_id) {
                live.edits.remove(&Origin { turn: turn.into(), item: item.into() });
            }
        }
        let blocked = || Prompt::FileApproval {
            changes: vec![], reason: None, grant_root: None, can_accept: false,
            request_valid: false, patch_emitted_at_ms: None,
        };
        for (previous, prompt) in unshown {
            if live.requests.revise(previous, prompt).is_err() {
                let _ = live.requests.revise(previous, blocked());
            }
        }
        for (previous, prompt) in revisions {
            let revision = live.requests.revise(previous, prompt)
                .or_else(|_| live.requests.revise(previous, blocked()));
            let Ok(current) = revision else { live.turns.lost(); return; };
            self.emit(placements, live, turn.clone(), Notice::RequestResolved { request_id: previous, source: None });
            if let Some(request) = live.requests.card(current).cloned() {
                self.emit(placements, live, turn.clone(), Notice::Approval { request });
            }
        }
    }

    fn emit(&self, placements: &super::placement::Placements, live: &mut Live, turn: Option<String>, notice: Notice) {
        let Some(sequence) = live.journal.sequence.checked_add(1) else {
            live.turns.lost();
            return;
        };
        // DESIGN-C3 §3.3 (C3g step 7): every notice of the conversation passes here; a finished turn
        // goes to its transcript, link 0 until C3d gives conversations a chain.
        // A replay (`session/load`) is the transcript's own content over again: it is shown, marked, and not written (D26).
        let replaying = matches!(live.port, Port::Acp(_)) && live.acp.as_ref().is_some_and(acp::AcpState::replaying);
        if !replaying {
            let completed = if matches!(live.port, Port::Claude) {
                live.transcript.observe_claude_in(&notice, turn.as_deref())
            } else {
                live.transcript.observe_in(&notice, turn.as_deref())
            };
            if let Some(entries) = completed {
                if let Some(writer) = &self.transcripts {
                    writer.append(live.reference.tab_id, 0, entries);
                }
            }
        }
        // The heard-nothing count starts again when the person's answer closes a card (5g).
        if matches!(notice, Notice::RequestResolved { .. }) {
            live.heard = Instant::now();
        }
        let event = Event {
            generation: self.generation, subscription_id: Some(live.reference.subscription_id), sequence,
            thread_id: Some(live.reference.thread_id.clone()), turn_id: turn, replay: replaying, notice,
        };
        live.journal.record(&event);
        if placements.current(&live.binding.window, live.binding.placement) {
            self.deliver(live.binding.window.as_str(), &event);
        }
    }

    /// Hands one notice to the screen through its one operation (`Screen::send`: the window, the event's name
    /// and the body). Tests give the peer a screen of their own (`screen_sink`), so what a window would be
    /// handed is compared with what the journal recorded (C3f1 review F1B-16, F1B2-11).
    fn deliver(&self, window: &str, event: &Event) {
        if let Some(screen) = &self.screen {
            screen.send(window, NOTICE_EVENT, event);
        }
    }

    /// The reply to a send names its turn: the send's own operation takes it, and what waited for that send
    /// goes out. A reply that comes late for a send that ended finds nothing of its own to let out, and leaves
    /// the entries of the send after it alone (C3f1 review F1A3-04).
    fn reply_accepted(
        &self, placements: &super::placement::Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid, turn: &str,
    ) -> Result<(), Refusal> {
        live.turns.acknowledge(operation, turn)?;
        self.settle(placements, live, rpc, operation, turn);
        Ok(())
    }

    /// The write of a send is done. The turn may be named by now (its reply or its start came during the write),
    /// and what waited for it goes out here, before whatever the child sends next (F1A3-03).
    fn committed(
        &self, placements: &super::placement::Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid, boundary: u64,
    ) -> Result<(), Refusal> {
        live.turns.committed(operation, boundary)?;
        if let Some(turn) = live.turns.turn_named(operation) { self.settle(placements, live, rpc, operation, &turn); }
        Ok(())
    }

    /// The send is refused for certain, so its operation ends. The requests that waited for its turn will
    /// never have one: they leave the table, each call that waits for a reply gets an error, and no card is
    /// shown (F1A3-02). A time-out is not this: whether the child took the send is not known then.
    fn refuse_start(live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid) -> Result<(), Refusal> {
        live.turns.reject(operation)?;
        for (_, queued) in live.early.take(operation) {
            if let Queued::Card(native) = queued {
                if live.requests.discard(&native) == Some(false) {
                    Self::end_call(rpc, &native);
                }
            }
        }
        Ok(())
    }

    /// The turn of the send `operation` is named: what waited for that send goes out in the order it came, and a
    /// request that waited for another turn is off the table with its call ended (F1A2-01, 02, 03). A card is
    /// read from the table when its turn comes, so what is shown is the request as it is now, whatever its
    /// size. Only the turn that the send really got settles its order (F1A3-04).
    fn settle(
        &self, placements: &super::placement::Placements, live: &mut Live, rpc: Option<&Arc<Rpc>>, operation: Uuid, turn: &str,
    ) {
        if live.turns.turn_named(operation).as_deref() != Some(turn) {
            return;
        }
        let (queue, refused) = live.take_early(operation, turn);
        for native in &refused {
            Self::end_call(rpc, native);
        }
        for queued in queue {
            match queued {
                Queued::Notice(notice) => self.publish(placements, live, Some(turn.to_owned()), notice),
                Queued::FileStart(notice, checked, stamp) => {
                    self.publish_start(placements, live, Some(turn.to_owned()), notice, checked, stamp);
                }
                Queued::Card(native) => {
                    let Some(card) = live.publish_card(&native) else { continue; };
                    if let Some(receipt) = live.requests.receipt_of(&native) {
                        let _ = live.turns.notice(turn, Progress::Question(receipt.to_string()));
                    }
                    let notice = if matches!(card.prompt, Prompt::Question { .. }) {
                        Notice::Question { request: card }
                    } else {
                        Notice::Approval { request: card }
                    };
                    self.publish(placements, live, Some(turn.to_owned()), notice);
                }
                Queued::Resolved(native) => {
                    let receipt = live.requests.receipt_of(&native);
                    let recorded = live.requests.origin_of(&native).cloned();
                    if let Resolution::Resolved(request_id) = live.requests.settle(&native) {
                        if let Some(key) = recorded { live.edits.remove(&key); }
                        if let Some(receipt) = receipt {
                            live.turns.release(&receipt.to_string());
                        }
                        self.publish(placements, live, Some(turn.to_owned()), Notice::RequestResolved {
                            request_id, source: None,
                        });
                    }
                }
            }
        }
    }

    /// The call of a request that will not be answered ends with an error reply, so the child does not wait
    /// for it. Without a Tokio runtime (synchronous tests) nothing is written.
    fn end_call(rpc: Option<&Arc<Rpc>>, native: &NativeId) {
        let (Some(rpc), Ok(runtime)) = (rpc, tokio::runtime::Handle::try_current()) else { return; };
        let frame = rpc::rpc_error(&json!(native), -32600, "Unconfirmed request");
        let rpc = rpc.clone();
        runtime.spawn(async move {
            let _ = rpc.write(&frame).await;
        });
    }
}

/// Tests: the notices `ServerPeer::deliver` handed to the screen, in the order handed over.
#[cfg(test)]
mod screen_sink {
    use super::{Event, Screen};
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    static SENT: Mutex<Vec<(String, String, Event)>> = Mutex::new(Vec::new());

    /// The screen of a test: it keeps what `Screen::send` is handed, the window, the event's name and the body.
    struct Recorder;

    impl Screen for Recorder {
        fn send(&self, window: &str, name: &str, event: &Event) {
            SENT.lock().unwrap_or_else(|error| error.into_inner()).push((window.to_owned(), name.to_owned(), event.clone()));
        }
    }

    pub(super) fn recorder() -> Option<Arc<dyn Screen>> {
        Some(Arc::new(Recorder))
    }

    /// What reached the screen for one subscription (a conversation's journal), as the screen gets it.
    pub(super) fn of(subscription: Uuid) -> Vec<serde_json::Value> {
        SENT.lock().unwrap_or_else(|error| error.into_inner()).iter()
            .filter(|(_, _, event)| event.subscription_id == Some(subscription))
            .map(|(_, _, event)| serde_json::to_value(event).unwrap()).collect()
    }

    /// The window and the event name each of them was handed under.
    pub(super) fn routes(subscription: Uuid) -> Vec<(String, String)> {
        SENT.lock().unwrap_or_else(|error| error.into_inner()).iter()
            .filter(|(_, _, event)| event.subscription_id == Some(subscription))
            .map(|(window, name, _)| (window.clone(), name.clone())).collect()
    }
}

impl Peer for ServerPeer {
    fn notification(&self, method: &str, params: &Value) -> Result<(), String> {
        self.notification_in(method, params, ApprovalEnvelope::Plain)
    }

    fn notification_in(&self, method: &str, params: &Value, envelope: ApprovalEnvelope) -> Result<(), String> {
        let Some(runtime) = self.runtime.upgrade() else { return Ok(()); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, store, .. } = &mut *state;
        let inbound = codex_port::inbound(method);
        if inbound == Inbound::RateLimits {
            let Some(data) = store.as_ref().and_then(|store| store.view().ok()).filter(|data| data.accounts.codex.verified) else {
                return Ok(());
            };
            let Some(child) = data.codex_child().filter(|child| child.generation == self.generation) else {
                return Ok(());
            };
            let Some(notice @ Notice::RateLimit { .. }) = schema::stream_notice(method, params) else { return Ok(()); };
            for (id, live) in &mut direct.live {
                if live.reference.generation == self.generation && child.targets.contains(id)
                    && data.conversations.get(id).is_some_and(|row| Some(row.account) == data.active_account(row.agent) && !row.archived)
                    && placements.current(&live.binding.window, live.binding.placement)
                {
                    self.emit(placements, live, None, notice.clone());
                }
            }
            return Ok(());
        }
        let Some(thread) = params["threadId"].as_str() else { return Ok(()); };
        let Some(live) = direct.live.values_mut().find(|row| row.reference.generation == self.generation
            && row.reference.thread_id == thread) else {
            if direct.opening_on(self.generation) { return direct.defer(method, params, None, envelope); }
            return Ok(());
        };
        let turn = params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str()).map(str::to_owned);
        if inbound == Inbound::Resolved {
            let Some(id) = NativeId::parse(&params["requestId"]) else { return Ok(()); };
            let origin = match (turn.clone(), schema::string(params, "itemId")) {
                (Some(turn), Some(item)) => Some(Origin { turn, item }),
                _ => None,
            };
            let receipt = live.requests.receipt_of(&id);
            let recorded = live.requests.origin_of(&id).cloned();
            match live.requests.resolve(&id, origin.as_ref()) {
                Resolution::Resolved(request_id) => {
                    if let Some(key) = recorded { live.edits.remove(&key); }
                    // The end counts whether or not it names a turn: the request is the table's own (F1A3-08).
                    if let Some(receipt) = receipt {
                        live.turns.release(&receipt.to_string());
                    }
                    self.publish(placements, live, turn, Notice::RequestResolved { request_id, source: None });
                }
                Resolution::Held(_) => {
                    // Its card has not been shown: its end waits behind the card, in its turn's order and in
                    // the order of the send that holds the card (F1A2-01).
                    if let (Some(operation), Some(origin)) = (live.early.holding_card(&id), live.requests.origin_of(&id).cloned()) {
                        live.early.push(operation, origin.turn, Queued::Resolved(id));
                    }
                }
                Resolution::Ignored | Resolution::Query(_) => {}
            }
            return Ok(());
        }
        let mut checked_start = None;
        let stamp = if let ApprovalEnvelope::EmittedAt(time) = envelope { Some(time) } else { None };
        let (notice, progress) = match inbound {
            Inbound::TurnStarted => (Some(Notice::TurnStarted), Some(Progress::Started)),
            Inbound::TurnCompleted => {
                let status = params["turn"]["status"].as_str().unwrap_or("unknown").to_owned();
                (Some(Notice::TurnCompleted { status: status.clone() }), Some(Progress::Completed(status)))
            }
            Inbound::Item { completed: false } if params["item"]["type"] == "fileChange" => {
                let (notice, checked) = schema::file_start(params, envelope != ApprovalEnvelope::Invalid);
                checked_start = Some(checked);
                (Some(notice), Some(Progress::Delta(String::new())))
            }
            Inbound::Item { completed } => {
                let item = serde_json::from_value::<schema::Item>(params["item"].clone()).ok();
                let notice = item.and_then(|item| item.notice(completed));
                (notice, Some(Progress::Delta(String::new())))
            }
            Inbound::RateLimits | Inbound::Resolved | Inbound::Stream =>
                (schema::stream_notice(method, params), Some(Progress::Delta(String::new()))),
        };
        let Some(mut notice) = notice else { return Ok(()); };
        if let Notice::FileChange { changes, emitted_at_ms, output: None, .. } = &mut notice {
            match envelope {
                ApprovalEnvelope::EmittedAt(ms) => *emitted_at_ms = Some(ms),
                ApprovalEnvelope::Invalid => changes.clear(),
                ApprovalEnvelope::Plain => {}
            }
        }
        if let (Some(turn), Some(progress)) = (turn.as_deref(), progress) {
            let operation = live.turns.active_operation();
            let awaiting = live.turns.awaiting_acceptance();
            let result = live.turns.notice(turn, progress).map_err(|error| format!("{error:?}"))?;
            // This notice named the turn of the send that waited (the list of what waited may have been full:
            // the start that names the turn is taken all the same, F1A3-05).
            let named_now = awaiting && operation.is_some_and(|operation| live.turns.turn_named(operation).as_deref() == Some(turn));
            if result.is_empty() && !named_now {
                if let (true, Some(operation)) = (awaiting, operation) {
                    if live.early.len_of(operation) >= MAX_EARLY_NOTICES
                        || serde_json::to_vec(&notice).map_or(true, |body| body.len() > 16 * 1024)
                    {
                        return Err("trial_early_notices_capacity".into());
                    }
                    let queued = match checked_start {
                        Some(checked) => Queued::FileStart(notice, checked, stamp),
                        None => Queued::Notice(notice),
                    };
                    live.early.push(operation, turn.into(), queued);
                }
                return Ok(());
            }
            let rpc = direct.connection.as_ref().map(|connection| connection.rpc.clone());
            if let Some(operation) = operation {
                self.settle(placements, live, rpc.as_ref(), operation, turn);
            }
        }
        if let Some(checked) = checked_start {
            self.publish_start(placements, live, turn, notice, checked, stamp);
        } else {
            self.publish(placements, live, turn, notice);
        }
        Ok(())
    }

    fn request(&self, method: &str, params: &Value, id: &Value) -> Option<Value> {
        self.request_in(method, params, id, ApprovalEnvelope::Plain)
    }

    fn request_in(&self, method: &str, params: &Value, id: &Value, envelope: ApprovalEnvelope) -> Option<Value> {
        let reject = || Some(rpc::rpc_error(id, -32601, "Unsupported request"));
        let Some(runtime) = self.runtime.upgrade() else { return reject(); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, .. } = &mut *state;
        let Some(thread) = params["threadId"].as_str() else { return reject(); };
        let Some(live) = direct.live.values_mut().find(|row| row.reference.generation == self.generation
            && row.reference.thread_id == thread) else {
            if direct.opening_on(self.generation) && schema::prompt(method, params, Vec::new()).is_some() {
                return match direct.defer(method, params, Some(id.clone()), envelope) {
                    Ok(()) => None,
                    Err(_) => Some(rpc::rpc_error(id, -32600, "Unconfirmed request")),
                };
            }
            return reject();
        };
        let (Some(native), Some(turn), Some(item)) = (
            NativeId::parse(id), schema::string(params, "turnId"), schema::string(params, "itemId"),
        ) else { return reject(); };
        let origin = Origin { turn: turn.clone(), item };
        let patch = live.edits.get(&origin).cloned().unwrap_or_default();
        let Some(mut prompt) = schema::prompt(method, params, patch.changes) else { return reject(); };
        match &mut prompt {
            Prompt::CommandApproval { can_accept, .. } => *can_accept &= envelope == ApprovalEnvelope::Plain,
            Prompt::FileApproval { request_valid, can_accept, patch_emitted_at_ms, .. } => {
                // A file start belongs to just this request, even if the next request reuses its item ID.
                let revoked = live.edits.remove(&origin).is_some_and(|patch| patch.changes.is_empty());
                *request_valid &= !revoked && envelope == ApprovalEnvelope::Plain;
                *can_accept &= *request_valid;
                *patch_emitted_at_ms = patch.emitted_at_ms.map(|time| time.to_string());
            }
            Prompt::Question { .. } => {}
        }
        let question = matches!(&prompt, Prompt::Question { .. });
        // The turn may not be named yet (the reply to the send, or `turn/started`, has not come). The request
        // is on the table at once, with its reply waited for, but as a tentative one: nothing shows it. It
        // stands in the order of the text that came before it, by its id, and is shown when the turn is named
        // (F1A2-01, 02, 03). A full order refuses it before it is taken.
        if live.turns.awaiting_acceptance() {
            let Some(operation) = live.turns.active_operation() else { return reject(); };
            let room = live.early.len_of(operation) < MAX_EARLY_NOTICES;
            if !room {
                return Some(rpc::rpc_error(id, -32600, "Request capacity reached"));
            }
            if live.requests.add_tentative(native.clone(), origin, prompt).is_err() {
                return Some(rpc::rpc_error(id, -32600, "Unconfirmed request"));
            }
            live.early.push(operation, turn, Queued::Card(native));
            return None;
        }
        // The turn is named, and the request is for another: it is ended before it is taken (F1A3-10).
        if live.names_another_turn(&turn) {
            return Some(rpc::rpc_error(id, -32600, "Unconfirmed request"));
        }
        let request = match live.requests.add(native, origin, prompt) {
            Ok(key) => key,
            Err(_) => return Some(rpc::rpc_error(id, -32600, "Unconfirmed request")),
        };
        let Some(receipt) = live.requests.receipt_of_card(request) else { return reject(); };
        let _ = live.turns.notice(&turn, Progress::Question(receipt.to_string()));
        let Some(card) = live.requests.card(request).cloned() else { return reject(); };
        let notice = if question { Notice::Question { request: card } } else { Notice::Approval { request: card } };
        self.publish(placements, live, Some(turn), notice);
        None
    }

    fn lost(&self, _: &str) {
        let Some(runtime) = self.runtime.upgrade() else { return; };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        if !state.direct.connection.as_ref().is_some_and(|connection| connection.generation == self.generation
            && connection.rpc.failure().is_some()) { return; }
        let scheduled = state.queue_recovery(self.generation);
        let super::Inner { direct, placements, .. } = &mut *state;
        if direct.recovering.is_some() && !scheduled { return; }
        direct.uncertain = true;
        for live in direct.live.values_mut().filter(|live| live.reference.generation == self.generation) {
            live.turns.lost();
            if !scheduled {
                self.publish(placements, live, None, Notice::Error {
                    message: "trial_connection_unconfirmed".into(), code: None, will_retry: false,
                });
            }
        }
        drop(state);
        if scheduled {
            let generation = self.generation;
            tokio::task::spawn_blocking(move || {
                let _ = Coordinator(runtime).recover_connection(generation, None, false);
            });
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::window_registry::WindowFragment;
    use tokio::io::{duplex, AsyncWriteExt, BufReader};

    fn c2cf_fixture_place(coordinator: &Coordinator) -> (Place, PlacementRef) {
        let place = Place { workspace_id: "sample-workspace".into(), pane_id: "sample-place".into() };
        let mut state = coordinator.lock();
        state.placements.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({
                "id": place.workspace_id, "name": "Sample",
                "panes": [{"pane_id": place.pane_id, "tabs": []}],
            })],
            ..Default::default()
        }, "", 0);
        let placement = state.placements.reference("main", "", 0, coordinator.generation()).unwrap();
        (place, placement)
    }

    #[test]
    fn c2ff_010_distinguishes_equal_length_history_with_equal_tail() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, placement) = c2cf_fixture_place(&coordinator);
        let tab = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let dir = {
            let mut state = coordinator.lock();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                data.conversations.insert(tab, Conversation {
                    codex_home: None,
                    tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
                    preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)), draft: String::new(),
                    account: data.accounts.codex.account, archived: false,
                });
                Ok(())
            }).unwrap();
            store.directory().join("codex-home/sessions")
        };
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-sample-{thread}.jsonl"));
        let header = json!({"type": "session_meta", "payload": {"id": thread}});
        let rollout = |body: char| {
            let text: String = std::iter::repeat(body).take(65_600).collect();
            let message = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":text}});
            let suffix = json!({"type":"fixture","text":"x".repeat(80)});
            format!("{header}\n{message}\n{suffix}\n")
        };
        std::fs::write(&path, rollout('A')).unwrap();
        let first = coordinator.history_at("main", placement, tab, None, None).unwrap();
        let unchanged = coordinator.history_at("main", placement, tab, None, None).unwrap();
        assert_eq!(first["boundary"], unchanged["boundary"]);
        std::fs::write(&path, rollout('B')).unwrap();
        let changed = coordinator.history_at("main", placement, tab, None, None).unwrap();
        assert_eq!(first["boundary"]["fixedEnd"], changed["boundary"]["fixedEnd"]);
        assert_ne!(first["boundary"], changed["boundary"]);
    }

    #[test]
    fn samehome3_missing_home_kind_preserves_text_and_marks_the_old_tab_read_only() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, placement) = c2cf_fixture_place(&coordinator);
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let old = {
            let mut state = coordinator.lock();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                let mut saved = json!(Conversation {
                    codex_home: Some(CodexHome::Terminal),
                    tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(), preferences: Default::default(),
                    agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)), draft: "keep text".into(),
                    account: data.accounts.codex.account, archived: false,
                });
                saved.as_object_mut().unwrap().remove("codexHome");
                data.conversations.insert(tab, serde_json::from_value(saved).unwrap());
                Ok(())
            }).unwrap();
            store.directory().join("codex-home")
        };
        let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(status["draft"], "keep text");
        assert_eq!(status["hasHistory"], true);
        assert!(status["legacyCodex"].is_object());
        {
            let state = coordinator.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            let row = &data.conversations[&tab];
            for existing in [Some(tab), None] {
                assert_eq!(codex_record_for_start(data, &row.place, existing, row.allocation).unwrap_err(), "trial_legacy_codex");
            }
            assert!(data.codex_child().is_none());
        }
        assert!(status["legacyCodex"]["home"].is_null());
        assert!(!old.exists());
        let sessions = old.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let header = json!({"type":"session_meta","payload":{"id":thread}});
        let item = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"saved reply"}});
        let path = sessions.join(format!("rollout-sample-{thread}.jsonl"));
        let bytes = format!("{header}\n{item}\n");
        std::fs::write(&path, &bytes).unwrap();
        let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(status["legacyCodex"]["threadId"], thread.to_string());
        assert_eq!(status["legacyCodex"]["home"], json!(dunce::canonicalize(&old).unwrap()));
        let page = coordinator.history_at("main", placement, tab, None, None).unwrap();
        assert_eq!(page["page"]["records"][0]["row"]["payload"]["content"], "saved reply");
        assert_eq!(page["page"]["start"], "0");
        assert!(page["page"].get("text").is_none());
        assert_eq!(std::fs::read_to_string(path).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(old).unwrap().count(), 1);
    }

    #[test]
    fn samehome_restart_restores_the_draft_after_an_interrupted_account_switch() {
        let (runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, _) = c2cf_fixture_place(&coordinator);
        let tab = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, Conversation {
                codex_home: Some(CodexHome::Terminal),
                tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
                preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())),
                draft: "saved before switching".into(), account: data.accounts.codex.account, archived: false,
            });
            Ok(())
        }).unwrap();
        let mut switching = super::super::Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap();
        switching.record_switch_intent().unwrap();
        drop(switching);
        drop(coordinator);
        let trial = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let restarted = Coordinator::from_boot(&trial).unwrap();
        let (_, placement) = c2cf_fixture_place(&restarted);
        assert_eq!(restarted.project_tabs("main", placement).unwrap()[0]["tabId"], tab.to_string());
        let status = restarted.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(status["draft"], "saved before switching");
        assert_eq!(status["hasHistory"], true);
        restarted.save_draft("main", placement, tab, "edited after restart".into()).unwrap();
        assert_eq!(restarted.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].draft,
            "edited after restart");
    }

    #[test]
    fn a_seventeenth_stopped_tab_evicts_only_an_idle_reader_and_the_old_tab_can_continue() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, placement) = c2cf_fixture_place(&coordinator);
        let tabs: Vec<_> = (0..=MAX_HISTORY_LEASES).map(|_| (Uuid::new_v4(), Uuid::new_v4())).collect();
        let folder = {
            let mut state = coordinator.lock();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                for &(tab, thread) in &tabs {
                    data.conversations.insert(tab, Conversation {
                        tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                        preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)),
                        account: data.accounts.codex.account, draft: String::new(), archived: false,
                        codex_home: Some(CodexHome::Terminal),
                    });
                }
                Ok(())
            }).unwrap();
            store.directory().join("terminal-fixture/sessions")
        };
        std::fs::create_dir_all(&folder).unwrap();
        for (_, thread) in &tabs {
            let header = json!({"type":"session_meta","payload":{"id":thread}});
            let mut rows = format!("{header}\n");
            for n in 0..61 {
                let event = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":format!("reply {n}")}});
                rows.push_str(&format!("{event}\n"));
            }
            std::fs::write(folder.join(format!("rollout-fixture-{thread}.jsonl")), rows).unwrap();
        }
        let open = |index: usize| coordinator.history_at("main", placement, tabs[index].0, None, None).unwrap();
        let id = |page: &Value| Uuid::parse_str(page["lease"].as_str().unwrap()).unwrap();
        let earlier = |index: usize, page: &Value| coordinator.history_at(
            "main", placement, tabs[index].0, Some(id(page)), page["page"]["start"].as_str(),
        );
        let pages: Vec<_> = (0..MAX_HISTORY_LEASES).map(open).collect();
        // Hold the oldest open as if its file were being read, then refresh the next oldest.
        let held = coordinator.lock().direct.history.get_mut(&id(&pages[0])).unwrap().reader.take().unwrap();
        let kept = earlier(1, &pages[1]).unwrap();
        let last = open(MAX_HISTORY_LEASES);
        assert_eq!(last["page"]["records"].as_array().unwrap().len(), 30);
        {
            let mut state = coordinator.lock();
            let entries = &mut state.direct.history;
            assert_eq!(entries.len(), MAX_HISTORY_LEASES);
            entries.get_mut(&id(&pages[0])).unwrap().reader = Some(held);
            assert!(entries.contains_key(&id(&kept)));
            assert!(!entries.contains_key(&id(&pages[2])));
        }
        assert_eq!(earlier(2, &pages[2]).unwrap_err(), "trial_history_lease_stale");
        let reopened = open(2);
        assert_eq!(reopened["boundary"], pages[2]["boundary"]);
        let previous = earlier(2, &reopened).unwrap();
        assert_eq!(previous["page"]["next"], pages[2]["page"]["start"]);
        assert_eq!(previous["page"]["records"][0]["row"]["payload"]["content"], "reply 1");
        assert_eq!(previous["page"]["records"][29]["row"]["payload"]["content"], "reply 30");
    }

    #[test]
    fn c2cf_native_releases_history_slots_after_stopped_tabs_are_closed() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, placement) = c2cf_fixture_place(&coordinator);
        let rollout_dir = coordinator.lock().store.as_ref().unwrap().directory().join("codex-home/sessions");
        std::fs::create_dir_all(&rollout_dir).unwrap();
        let tabs: Vec<_> = (0..=MAX_HISTORY_LEASES).map(|_| (Uuid::new_v4(), Uuid::new_v4())).collect();
        {
            let mut state = coordinator.lock();
            state.store.as_mut().unwrap().edit(|data| {
                for (tab, thread) in &tabs {
                    data.conversations.insert(*tab, Conversation {
                        codex_home: None,
                        tab: *tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                        preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(*thread)), draft: String::new(),
                        account: data.accounts.codex.account, archived: false,
                    });
                }
                Ok(())
            }).unwrap();
        }
        for (_, thread) in &tabs {
            let header = json!({"type": "session_meta", "payload": {"id": thread}});
            let mut rows = format!("{header}\n");
            for i in 0..31 {
                let payload = json!({"type":"message","role":"assistant","content":format!("line {i}")});
                rows.push_str(&format!("{}\n", json!({"type":"response_item","payload":payload})));
            }
            std::fs::write(rollout_dir.join(format!("rollout-sample-{thread}.jsonl")), rows).unwrap();
        }
        for (index, (tab, _)) in tabs.iter().enumerate() {
            let result = coordinator.history_at("main", placement, *tab, None, None);
            assert!(result.is_ok(), "could not open stopped history {}: {result:?}", index + 1);
            let reply = result.unwrap();
            let records = reply["page"]["records"].as_array().unwrap();
            assert_eq!(records.len(), 30);
            assert_eq!(records[0]["row"]["payload"]["content"], "line 1");
            assert_eq!(records[29]["row"]["payload"]["content"], "line 30");
            assert_eq!(reply["page"]["next"], reply["boundary"]["fixedEnd"]);
            if index == MAX_HISTORY_LEASES {
                let lease = Uuid::parse_str(reply["lease"].as_str().unwrap()).unwrap();
                let complete = coordinator.history_at(
                    "main", placement, *tab, Some(lease), reply["page"]["start"].as_str(),
                ).unwrap();
                assert_eq!(complete["page"]["next"], reply["page"]["start"]);
                assert_eq!(complete["page"]["start"], "0");
                assert_eq!(complete["page"]["records"][0]["row"]["payload"]["content"], "line 0");
                assert!(coordinator.lock().direct.history.is_empty());

                coordinator.history_at("main", placement, *tab, None, None).unwrap();
                coordinator.serialize_placement().invalidate("main");
                assert!(coordinator.lock().direct.history.is_empty());
            }
            coordinator.lock().store.as_mut().unwrap().edit(|data| {
                data.conversations.get_mut(tab).unwrap().archived = true;
                Ok(())
            }).unwrap();
        }
    }

    #[tokio::test]
    async fn c2cf_native_records_one_local_response_on_a_committed_write() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (_, placement) = c2cf_fixture_place(&coordinator);
        let generation = Uuid::new_v4();
        let tab = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let fixture = coordinator.attach_waiting_fixture(generation, &[(tab, thread, "main".into(), placement)]);
        let native_id = NativeId::Number(514);
        let origin = Origin { turn: "sample-turn".into(), item: "sample-request-item".into() };
        let (rpc, peer, conversation, request_id) = {
            let mut state = coordinator.lock();
            let connection = state.direct.connection.as_ref().unwrap();
            let rpc = connection.rpc.clone();
            let peer = connection.peer.clone();
            let live = state.direct.live.get_mut(&tab).unwrap();
            let request_id = live.requests.add(native_id.clone(), origin.clone(), Prompt::CommandApproval {
                command: Some("sample command".into()), cwd: None, reason: None, network_context: None,
                additional_permissions: None, approval_details: None, can_accept: false,
            }).unwrap();
            (rpc, peer, live.reference.clone(), request_id)
        };
        let consumed = tokio::spawn(async move {
            let mut reader = BufReader::new(fixture);
            let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            assert_eq!(frame["id"], 514);
            assert!(frame.get("result").is_some());
            reader.into_inner()
        });
        coordinator.respond_owned(Binding::new("main", placement), rpc, Respond {
            actor: Actor { document: Document { proof: Uuid::new_v4() }, publication_id: None },
            conversation, request_id, answer: Answer::Decline,
        }).await.unwrap();
        let _fixture = consumed.await.unwrap();
        // The matching late resolution must not duplicate the local acknowledgement.
        peer.notification("serverRequest/resolved", &json!({
            "threadId": thread, "turnId": origin.turn, "itemId": origin.item, "requestId": 514,
        })).unwrap();
        let state = coordinator.lock();
        let live = &state.direct.live[&tab];
        assert!(live.requests.cards().next().is_none());
        let snapshot = serde_json::to_value(live.journal.snapshot_notices()).unwrap();
        let resolved: Vec<_> = snapshot.as_array().unwrap().iter()
            .filter(|event| event["kind"] == "requestResolved").collect();
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0]["requestId"], request_id.to_string());
        assert_eq!(resolved[0]["source"], "localUi");
        assert_eq!(resolved[0]["turnId"], "sample-turn");
    }

    /// Review F-05: a draft refused while its conversation is being sent has its own code; no
    /// reservation holds it, so the busy words would say something untrue.
    #[test]
    fn c3g_a_draft_refused_while_sending_has_its_own_code() {
        let (_root, coordinator) = super::super::lifecycle_tests::boot();
        let tab = Uuid::new_v4();
        let label = "main";
        let place = Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-place".into() };
        let placement = {
            let mut state = coordinator.lock();
            state.placements.accept(&WindowFragment {
                window_label: label.into(),
                workspaces: vec![json!({"id":place.workspace_id,"panes":[{"pane_id":place.pane_id,"tabs":[]}]} )],
                ..Default::default()
            }, "", 0);
            let placement = state.placements.reference(label, "", 0, coordinator.generation()).unwrap();
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, Conversation {
                    codex_home: Some(CodexHome::Terminal),
                    tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
                    preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())),
                    draft: "saved".into(), account: data.accounts.codex.account, archived: false,
                });
                Ok(())
            }).unwrap();
            let mut live = Live::new(Binding::new(label, placement), Uuid::new_v4(), tab, "sample-thread".into());
            live.turns.begin(Uuid::new_v4(), Default::default()).unwrap();
            state.direct.live.insert(tab, live);
            placement
        };
        assert_eq!(coordinator.save_draft(label, placement, tab, "typed while sending".into()), Err("trial_conversation_sending"));
        coordinator.lock().direct.live.clear();
        coordinator.save_draft(label, placement, tab, "typed after".into()).unwrap();
        assert_eq!(coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].draft, "typed after");
    }

    #[test]
    fn samehome_account_change_keeps_the_tab_and_draft_but_discards_a_stale_history_lease() {
        let (_root, coordinator) = super::super::lifecycle_tests::boot();
        let tab = Uuid::new_v4();
        let lease = Uuid::new_v4();
        let allocation = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let label = "main";
        let place = Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-place".into() };
        let placement = {
            let mut state = coordinator.lock();
            state.placements.accept(&WindowFragment {
                window_label: label.into(),
                workspaces: vec![json!({"id":place.workspace_id,"panes":[{"pane_id":place.pane_id,"tabs":[]}]} )],
                ..Default::default()
            }, "", 0);
            let placement = state.placements.reference(label, "", 0, coordinator.generation()).unwrap();
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, Conversation {
                    codex_home: Some(CodexHome::Terminal),
                    tab, allocation, place, cwd: "/fixture".into(),
                    preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)),
                    draft: "synthetic draft".into(), account: data.accounts.codex.account, archived: false,
                });
                Ok(())
            }).unwrap();
            state.direct.history.insert(lease, HistoryLease {
                owner: Binding::new(label, placement), tab, allocation, thread, legacy: false, last_used: Instant::now(), reader: None,
            });
            placement
        };
        // The tab carries its agent, so a switch of another agent's account leaves it alone (review F-01).
        let tabs = coordinator.project_tabs(label, placement).unwrap();
        assert_eq!((tabs.len(), &tabs[0]["agent"]), (1, &json!("codex")));
        assert_eq!(coordinator.conversation_status(label, placement, tab, None).unwrap()["draft"], "synthetic draft");
        // Review F-13 (1): the other agents' switches leave Codex's tab, history lease and this boot's
        // Codex child alone (design 3.1: a switch covers only its agent).
        let child = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(super::super::store::ChildIntent { operation: Uuid::new_v4(), generation: child,
                phase: super::super::store::Phase::Observed { pid: 4242, birth: 4343 }, targets: vec![tab], boot_session: None }));
            Ok(())
        }).unwrap();
        for agent in [AgentKind::Claude, AgentKind::Grok, AgentKind::Gemini] {
            let mut switch = super::super::Lifecycle::acquire_for(&coordinator, Some(agent)).unwrap();
            switch.record_switch_intent().unwrap();
            switch.finish_switch_as(Ok(()), super::super::SwitchOutcome::Changed, |_| {}).unwrap();
        }
        assert_eq!((coordinator.project_tabs(label, placement).unwrap().len(), coordinator.lock().direct.history.len()), (1, 1));
        assert_eq!(coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().map(|row| row.generation), Some(child));
        coordinator.lock().store.as_mut().unwrap().edit(|data| { data.set_codex_child(None); Ok(()) }).unwrap();
        super::super::Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap().finish_switch(Ok(()), |_| {}).unwrap();
        assert_eq!(coordinator.project_tabs(label, placement).unwrap(), tabs);
        assert_eq!(coordinator.conversation_status(label, placement, tab, None).unwrap()["draft"], "synthetic draft");
        assert!(coordinator.history_at(label, placement, tab, Some(lease), None).is_err());
        assert!(coordinator.lock().direct.history.is_empty());
        assert_eq!(coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].draft,
            "synthetic draft");
    }

    #[test]
    fn c2b_acceptance_scopes_account_limits_to_current_owned_conversations() {
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let generation = Uuid::new_v4();
        let children = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let place = Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-place".into() };
        let fragment = WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({"id":place.workspace_id,"panes":[{"pane_id":place.pane_id,"tabs":[]}]} )],
            ..Default::default()
        };
        {
            let mut state = coordinator.lock();
            state.placements.accept(&fragment, "", 0);
            let current = state.placements.reference("main", "", 0, coordinator.generation()).unwrap();
            state.store.as_mut().unwrap().edit(|data| {
                data.accounts.codex.verified = true;
                data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                    phase: Phase::Observed { pid: 1, birth: 1 }, targets: children.to_vec(), boot_session: None }));
                for (index, tab) in children.iter().copied().enumerate() {
                    data.conversations.insert(tab, Conversation {
                        codex_home: Some(CodexHome::Terminal),
                        tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                        preferences: Preferences::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())), draft: String::new(),
                        account: if index == 1 { Uuid::new_v4() } else { data.accounts.codex.account }, archived: false,
                    });
                }
                Ok(())
            }).unwrap();
            for (index, tab) in children.iter().copied().enumerate() {
                let binding = Binding::new(if index == 2 { "stale-window" } else { "main" }, current);
                state.direct.live.insert(tab, Live::new(binding, generation, tab, format!("fixture-thread-{index}")));
            }
        }
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: None };
        peer.notification("account/rateLimits/updated", &json!({"rateLimits":{
            "limitId":"fixture-limit","primary":{"usedPercent":21.0}
        }})).unwrap();
        let state = coordinator.lock();
        let sequences: Vec<_> = children.iter().map(|id| state.direct.live[id].journal.sequence).collect();
        assert_eq!(sequences, [1, 0, 0]);
        let pulse = state.direct.live[&children[0]].journal.replay(0).unwrap();
        assert!(matches!(&pulse[0].notice, Notice::RateLimit { limits } if limits.name.as_deref() == Some("fixture-limit")));
    }

    #[test]
    fn c3g_a_finished_turn_is_added_to_the_conversation_s_transcript() {
        // DESIGN-C3 §3.3 (C3g step 7): every notice of a live conversation passes `emit`; a finished
        // turn's messages, tool lines and end go to `<tab>.0.jsonl` through the store's writer.
        use super::super::transcript::{self, Entry};
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let (generation, tab, other) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let writer = {
            let mut state = coordinator.lock();
            let placement = PlacementRef { generation: coordinator.generation(), revision: Uuid::new_v4() };
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, "fixture-thread".into()));
            state.direct.live.insert(other, Live::new(Binding::new("main", placement), generation, other, "other-thread".into()));
            state.store.as_ref().unwrap().transcripts().clone()
        };
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: Some(writer.clone()) };
        let thread = "fixture-thread";
        peer.notification("turn/started", &json!({"threadId":thread})).unwrap();
        peer.notification("item/completed", &json!({"threadId":thread, "item":{
            "type":"userMessage", "id":"u1", "content":[{"type":"text", "text":"サンプル企画の表を作って"}]}})).unwrap();
        peer.notification("item/agentMessage/delta", &json!({"threadId":thread, "itemId":"a1", "delta":"作り"})).unwrap();
        peer.notification("item/completed", &json!({"threadId":thread, "item":{
            "type":"commandExecution", "id":"c1", "command":"cargo test --lib", "status":"completed",
            "aggregatedOutput":"not kept", "exitCode":0}})).unwrap();
        peer.notification("item/completed", &json!({"threadId":thread, "item":{
            "type":"agentMessage", "id":"a1", "text":"作りました"}})).unwrap();
        peer.notification("item/completed", &json!({"threadId":"other-thread", "item":{
            "type":"agentMessage", "id":"o1", "text":"別の会話"}})).unwrap();
        writer.flush();
        assert!(transcript::read(writer.directory(), tab, 0).unwrap().is_empty(), "written only when the turn ends");
        peer.notification("turn/completed", &json!({"threadId":thread, "turn":{"status":"completed"}})).unwrap();
        writer.flush();
        assert_eq!(transcript::read(writer.directory(), tab, 0).unwrap(), [
            Entry::User { text: "サンプル企画の表を作って".into(), cut: false, item_id: None, cancelled: false, turn_id: None },
            Entry::Tool { line: "cargo test --lib".into(), status: Some("completed".into()), turn_id: None, item_id: None },
            Entry::Agent { text: "作りました".into(), cut: false, turn_id: None, item_id: None },
            Entry::TurnEnd { status: "completed".into() },
        ]);
        // Another conversation's notices are not in this one's transcript, and its turn has not ended.
        assert!(transcript::read(writer.directory(), other, 0).unwrap().is_empty());
    }

    #[tokio::test]
    async fn c3f1_streamed_text_is_paced_and_goes_before_what_follows_it() {
        // DESIGN-C3 §8.1 and C3D-030 (C3f1 step 1): text waits for its paragraph boundary, the held rest
        // goes out by itself when idle, nothing that is not text overtakes text written before it, and
        // the snapshot is what was sent.
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let (generation, tab) = (Uuid::new_v4(), Uuid::new_v4());
        {
            let mut state = coordinator.lock();
            let placement = PlacementRef { generation: coordinator.generation(), revision: Uuid::new_v4() };
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, "fixture-thread".into()));
            // The turn is one this conversation sent: its request reached Codex, and `turn/started` names it.
            let turns = &mut state.direct.live.get_mut(&tab).unwrap().turns;
            let operation = Uuid::new_v4();
            turns.begin(operation, Default::default()).unwrap();
            turns.writing(operation).unwrap();
            turns.committed(operation, 0).unwrap();
        }
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: None };
        let sent = || -> Vec<String> {
            let state = coordinator.lock();
            state.direct.live[&tab].journal.replay(0).unwrap().iter().map(|event| match &event.notice {
                Notice::MessageDelta { item_id, text } => format!("{item_id}:{text}"),
                other => serde_json::to_value(other).unwrap()["kind"].as_str().unwrap().to_owned(),
            }).collect()
        };
        async fn until(wanted: usize, sent: &dyn Fn() -> Vec<String>) {
            for _ in 0..80 {
                if sent().len() >= wanted { return; }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        let thread = "fixture-thread";
        peer.notification("turn/started", &json!({"threadId":thread, "turn":{"id":"t1"}})).unwrap();
        peer.notification("item/agentMessage/delta", &json!({"threadId":thread, "turnId":"t1", "itemId":"a1", "delta":"段落\n\n次"})).unwrap();
        assert_eq!(sent(), ["turnStarted"], "held until its batch");
        until(2, &sent).await;
        assert_eq!(sent(), ["turnStarted", "a1:段落\n\n"], "the paragraph boundary");
        until(3, &sent).await;
        assert_eq!(sent(), ["turnStarted", "a1:段落\n\n", "a1:次"], "the rest when idle");
        peer.notification("item/agentMessage/delta", &json!({"threadId":thread, "turnId":"t1", "itemId":"a2", "delta":"確かめます"})).unwrap();
        peer.notification("item/started", &json!({"threadId":thread, "turnId":"t1", "item":{
            "type":"commandExecution", "id":"c1", "command":"cargo test --lib", "status":"inProgress"}})).unwrap();
        assert_eq!(sent()[3..], ["a2:確かめます", "toolStarted"], "the text goes before the tool at once");
        // What was sent adds up to what Codex wrote, and the snapshot a reopened screen starts from is
        // that same text.
        let joined = |item: &str| sent().iter().filter_map(|row| row.strip_prefix(&format!("{item}:")).map(str::to_owned)).collect::<String>();
        assert_eq!((joined("a1"), joined("a2")), ("段落\n\n次".to_owned(), "確かめます".to_owned()));
        let snapshot = coordinator.lock().direct.live[&tab].journal.snapshot();
        let text = |item: &str| snapshot.iter().find(|row| row.turn_id.as_deref() == Some("t1") && row.item_id == item).map(|row| row.text.clone());
        assert_eq!((text("a1").as_deref(), text("a2").as_deref()), (Some("段落\n\n次"), Some("確かめます")));
        assert_eq!(coordinator.lock().direct.live[&tab].shaper.next_due(), None, "nothing is left held");
    }

    #[tokio::test]
    async fn synthetic_server_start_binds_only_its_reply_to_the_durable_tab() {
        let operation = Uuid::new_v4();
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let label = "main";
        let cwd = dunce::canonicalize(runtime.path()).unwrap();
        let place = Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-place".into() };
        let app = WindowFragment {
            window_label: label.into(),
            workspaces: vec![json!({"id":place.workspace_id,"panes":[{"pane_id":place.pane_id,"cwd":cwd,"tabs":[]}]} )],
            ..Default::default()
        };
        let tab = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let generation = Uuid::new_v4();
        let record = Conversation {
            codex_home: Some(CodexHome::Terminal),
            tab, allocation: Uuid::new_v4(), place, cwd: cwd.clone(),
            preferences: Preferences::default(), agent: AgentKind::Codex, session: None, draft: "synthetic draft".into(),
            account: Uuid::new_v4(), archived: false,
        };
        let (left, right) = duplex(8192);
        let (reader, writer) = tokio::io::split(left);
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: None });
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, reader, writer, peer.clone());
        let accepted = {
            let mut state = coordinator.lock();
            state.placements.accept(&app, "", 0);
            state.direct.connection = Some(Connection {
                generation, rpc: rpc.clone(), child: None, peer, version: Some("0.171.0".into()), ready: true,
            });
            state.direct.opening.insert(tab, operation);
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, record.clone());
                data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                    phase: Phase::Observed { pid: 1, birth: 1 }, targets: vec![tab], boot_session: None }));
                Ok(())
            }).unwrap();
            state.placements.reference(label, "", 0, coordinator.generation()).unwrap()
        };
        let server = tokio::spawn(async move {
            let mut peer = BufReader::new(right);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "thread/start");
            let mut response = serde_json::to_vec(&json!({
                "id":frame["id"], "result":{"thread":{"id":thread,"cwd":cwd},"model":"fixture-model"}
            })).unwrap();
            response.push(b'\n');
            peer.get_mut().write_all(&response).await.unwrap();
        });
        let status = coordinator.open_thread(label, accepted, record, rpc, operation, None).await.unwrap();
        server.await.unwrap();
        assert_eq!(status["conversation"]["tabId"], tab.to_string());
        assert_eq!(status["conversation"]["threadId"], thread.to_string());
        let state = coordinator.lock();
        assert!(!state.direct.opening.contains_key(&tab));
        assert_eq!(state.store.as_ref().unwrap().view().unwrap().conversations[&tab].thread(), Some(thread));
    }

    /// An open as `start` leaves it just before `open_thread`: the ledger's target and the opening mark
    /// set, on a fixture connection. `cwd` is the folder the record names.
    pub(super) fn opening_fixture(cwd: &std::path::Path) -> (tempfile::TempDir, Coordinator, Conversation, PlacementRef, Arc<Rpc>, Uuid,
        tokio::io::DuplexStream) {
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let place = Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-place".into() };
        let app = WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({"id":place.workspace_id,"panes":[{"pane_id":place.pane_id,"cwd":cwd,"tabs":[]}]} )],
            ..Default::default()
        };
        let (tab, generation, operation) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let record = Conversation {
            codex_home: Some(CodexHome::Terminal),
            tab, allocation: Uuid::new_v4(), place, cwd: cwd.to_owned(),
            preferences: Preferences::default(), agent: AgentKind::Codex, session: None, draft: String::new(),
            account: Uuid::new_v4(), archived: false,
        };
        let (left, right) = duplex(8192);
        let (reader, writer) = tokio::io::split(left);
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: None });
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, reader, writer, peer.clone());
        let accepted = {
            let mut state = coordinator.lock();
            state.placements.accept(&app, "", 0);
            state.direct.connection = Some(Connection {
                generation, rpc: rpc.clone(), child: None, peer, version: Some("0.171.0".into()), ready: true,
            });
            state.direct.opening.insert(tab, operation);
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, record.clone());
                data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                    phase: Phase::Observed { pid: 1, birth: 1 }, targets: vec![tab], boot_session: None }));
                Ok(())
            }).unwrap();
            state.placements.reference("main", "", 0, coordinator.generation()).unwrap()
        };
        (runtime, coordinator, record, accepted, rpc, operation, right)
    }

    /// The open's mark and the ledger's target, for the tab.
    fn opening_state(coordinator: &Coordinator, tab: Uuid) -> (bool, bool) {
        let state = coordinator.lock();
        let targeted = state.store.as_ref().unwrap().view().unwrap().codex_child().is_some_and(|child| child.targets.contains(&tab));
        (state.direct.opening.contains_key(&tab), targeted)
    }

    async fn lost_while_closing(during_list: bool, before_confirm: bool) {
        use super::super::{close::{Close, Scope}, native_stop::tests::attach};
        let folder = tempfile::tempdir().unwrap();
        let (_rt, coordinator, mut record, placement, _rpc, _op, _side) = opening_fixture(folder.path());
        let (tab, thread) = (record.tab, Uuid::new_v4());
        record.session = Some(SessionId::Codex(thread));
        let (_, _, generation, side) = attach(&coordinator, vec![tab]);
        let id = {
            let mut state = coordinator.lock();
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, record);
                Ok(())
            }).unwrap();
            state.direct.opening.clear();
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, thread.to_string()));
            let plan = Close::prepare(|_| None, |tab| state.direct.can_unload(tab), &state.placements,
                state.store.as_ref().unwrap(), "main", placement, Scope::Window, Vec::new(), false).unwrap();
            let id = plan.operation();
            state.close = Some(plan);
            state.worker = Some(id);
            id
        };
        if before_confirm {
            coordinator.lose_fixture_connection();
            let state = coordinator.lock();
            let plan = state.close.as_ref().unwrap();
            let store = state.store.as_ref().unwrap();
            assert!(state.direct.can_close(tab));
            assert!(plan.check_implicit_exit_with(true, store, &|slot| state.direct.preparing_for_close(slot)).is_ok());
            // Authorization to run the worker is not authorization to destroy the window.
            assert!(plan.check_implicit_exit_with(true, store, &|slot| state.direct.acp_preparing(slot)).is_err());
        }
        let server = async {
            if before_confirm { return; }
            let mut peer = BufReader::new(side);
            let request = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(request["method"], "thread/unsubscribe");
            if during_list {
                let result = json!({"id":request["id"], "result":{"status":"unsubscribed"}});
                peer.get_mut().write_all(format!("{result}\n").as_bytes()).await.unwrap();
                let request = rpc::read_frame(&mut peer).await.unwrap().unwrap();
                assert_eq!(request["method"], "thread/loaded/list");
            }
            drop(peer);
        };
        let (outcome, ()) = tokio::join!(coordinator.unload_close_targets(id), server);
        coordinator.end_worker(id);
        let child = coordinator.lock().direct.take_child(generation);
        if let Some(mut child) = child { let _ = child.kill().await; }
        outcome.expect("the same close can finish after a verified stop");
        let state = coordinator.lock();
        assert_eq!(state.close.as_ref().unwrap().pending_trial_tabs().count(), 0);
        assert!(state.store.as_ref().unwrap().view().unwrap().codex_child().is_none());
    }

    #[tokio::test]
    async fn recovery5_close_during_unsubscribe_finishes_the_same_plan() {
        lost_while_closing(false, false).await;
    }

    #[tokio::test]
    async fn recovery5_close_lost_before_confirmation_may_run_worker_but_not_destroy_the_window() {
        lost_while_closing(false, true).await;
    }

    #[tokio::test]
    async fn recovery5_close_during_loaded_list_finishes_the_same_plan() {
        lost_while_closing(true, false).await;
    }

    #[tokio::test]
    async fn recovery5_lost_drops_the_rpc_writer_and_later_writes_fail_promptly() {
        use tokio::io::AsyncReadExt;
        let (_dir, coordinator) = super::super::lifecycle_tests::boot();
        let (_, _, generation, _pipe) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        let peer = coordinator.lock().direct.connection.as_ref().unwrap().peer.clone();
        let (input, _sender) = duplex(1024);
        let (writer, mut observer) = duplex(1024);
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, input, writer, peer);
        let _old = std::mem::replace(&mut coordinator.lock().direct.connection.as_mut().unwrap().rpc, rpc.clone());
        let frame = json!({"method":"test","params":{}});
        rpc.write(&frame).await.unwrap();
        let mut bytes = [0; 256];
        assert!(observer.read(&mut bytes).await.unwrap() > 0);
        rpc.lose("fixture cannot write");
        let eof = tokio::time::timeout(std::time::Duration::from_secs(4), observer.read(&mut bytes)).await;
        assert_eq!(eof.expect("stdin was not dropped").unwrap(), 0);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(500), rpc.write(&frame)).await.unwrap().is_err());
    }

    #[tokio::test]
    async fn recovery5_child_exit_with_an_open_output_pipe_still_releases_the_generation() {
        let (_dir, coordinator) = super::super::lifecycle_tests::boot();
        let (_, _, generation, _open_pipe) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        coordinator.watch_codex_exit(generation);
        let rpc = {
            let mut state = coordinator.lock();
            let connection = state.direct.connection.as_mut().unwrap();
            connection.child.as_mut().unwrap().start_kill().unwrap();
            connection.rpc.clone()
        };
        tokio::time::timeout(std::time::Duration::from_secs(12), async {
            while coordinator.lock().direct.connection.is_some() {
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        }).await.expect("detect exit independently of the RPC reader");
        assert!(rpc.failure().is_some());
        assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().is_none());
    }

    #[tokio::test]
    async fn recovery5_partial_write_stops_only_after_a_real_failure_and_waits_for_preparation() {
        let (_dir, coordinator) = super::super::lifecycle_tests::boot();
        let (pid, _, generation, _pipe) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        let peer = coordinator.lock().direct.connection.as_ref().unwrap().peer.clone();
        let (input, _sender) = duplex(1024);
        let (writer, receiver) = duplex(4);
        let rpc = Rpc::spawn_for_test(generation, rpc::Dialect::Codex, input, writer, peer.clone(),
            std::time::Duration::from_millis(120));
        let _old = std::mem::replace(&mut coordinator.lock().direct.connection.as_mut().unwrap().rpc, rpc.clone());
        let preparation = Uuid::new_v4();
        {
            let mut state = coordinator.lock();
            state.direct.connection.as_mut().unwrap().ready = false;
            state.direct.preparing = Some(preparation);
        }
        super::super::native_stop::reap_broken(&coordinator, false);
        assert!(coordinator.lock().direct.holds_child(generation, pid));
        coordinator.lock().direct.connection.as_mut().unwrap().ready = true;
        assert!(rpc.write(&json!({"method":"test","params":{"long":"partial frame"}})).await.is_err());
        assert!(rpc.failure().is_some());
        peer.lost("duplicate");
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        assert!(coordinator.lock().direct.holds_child(generation, pid));
        drop(PreparingMark { coordinator: coordinator.clone(), preparation });
        for _ in 0..200 {
            if coordinator.lock().direct.connection.is_none() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        drop(receiver);
        let child = coordinator.lock().direct.take_child(generation);
        if let Some(mut child) = child { let _ = child.kill().await; }
        assert!(coordinator.lock().direct.connection.is_none());
    }

    #[tokio::test]
    async fn recovery5_a_disconnect_inside_an_account_switch_respects_its_reservation() {
        let (_dir, coordinator) = super::super::lifecycle_tests::boot();
        let (pid, _, generation, _side) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        let lease = {
            let mut state = coordinator.lock();
            let id = Uuid::new_v4();
            state.lifecycle = Some(id);
            state.switching = Some(AgentKind::Codex);
            super::super::Lifecycle { coordinator: coordinator.clone(), id, agent: Some(AgentKind::Codex),
                previous_switch_uncertainty: None }
        };
        coordinator.lose_fixture_connection();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(coordinator.lock().direct.holds_child(generation, pid));
        drop(lease);
        for _ in 0..200 {
            if coordinator.lock().direct.connection.is_none() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let child = coordinator.lock().direct.take_child(generation);
        if let Some(mut child) = child { let _ = child.kill().await; }
        assert!(coordinator.lock().direct.connection.is_none());
    }

    #[tokio::test]
    async fn recovery5_an_unread_pipe_cannot_block_stopping_or_a_quit_indefinitely() {
        let (_dir, coordinator) = super::super::lifecycle_tests::boot();
        let (_, _, generation, _pipe) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        let peer = coordinator.lock().direct.connection.as_ref().unwrap().peer.clone();
        let (input, _sender) = duplex(1024);
        let (writer, _reader) = duplex(1);
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, input, writer, peer);
        let _old = std::mem::replace(&mut coordinator.lock().direct.connection.as_mut().unwrap().rpc, rpc.clone());
        let frame = json!({"method":"test","params":{"long":"blocked"}});
        let mut blocked = Box::pin(rpc.write(&frame));
        assert!(tokio::time::timeout(std::time::Duration::from_millis(50), &mut blocked).await.is_err());
        rpc.lose("fixture");
        let worker = coordinator.clone();
        let start = std::time::Instant::now();
        let result = tokio::task::spawn_blocking(move || super::super::reserve_quit(&worker)).await.unwrap();
        let elapsed = start.elapsed();
        drop(result.expect("quit waits for one recovery"));
        drop(blocked);
        assert!(elapsed >= std::time::Duration::from_millis(4700) && elapsed < std::time::Duration::from_secs(8),
            "the writer and child have a single five-second budget: {elapsed:?}");
        assert!(coordinator.lock().direct.connection.is_none());
    }

    #[tokio::test]
    async fn recovery5_a_late_account_read_leaves_an_existing_turn_connected() {
        let (_rt, coordinator) = super::super::lifecycle_tests::boot();
        let (generation, tab, check) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let (local, remote) = duplex(8192);
        let (reader, writer) = tokio::io::split(local);
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: None });
        let rpc = Rpc::spawn_for_test(generation, rpc::Dialect::Codex, reader, writer, peer.clone(),
            std::time::Duration::from_millis(80));
        coordinator.lock().direct.connection = Some(Connection {
            generation, rpc: rpc.clone(), child: None, peer, version: None, ready: true,
        });
        coordinator.bind_fixture_live(tab, generation);
        coordinator.start_fixture_turn(tab);
        coordinator.lock().direct.preparing = Some(check);
        let before = coordinator.account_snapshot().unwrap();
        assert!(coordinator.run_preparation(check, rpc.clone(), false, before).await.is_err());
        assert!(rpc.failure().is_none(), "a slow account read is local to that start");
        let mut remote = BufReader::new(remote);
        let frame = rpc::read_frame(&mut remote).await.unwrap().unwrap();
        assert_eq!(frame["method"], "account/read");
        let response = json!({"id":frame["id"], "result":{"account":null,"requiresOpenaiAuth":false}});
        remote.get_mut().write_all(format!("{response}\n").as_bytes()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(rpc.failure().is_none() && !coordinator.lock().direct.uncertain);
        assert_eq!(coordinator.account_snapshot().unwrap(), before);
    }

    #[tokio::test]
    async fn recovery5_a_late_open_cannot_bind_a_new_generation_or_take_its_mark() {
        let folder = tempfile::tempdir().unwrap();
        let (_rt, coordinator, record, placement, rpc, first, side) = opening_fixture(folder.path());
        let (tab, cwd, later) = (record.tab, record.cwd.clone(), Uuid::new_v4());
        let request = coordinator.open_thread("main", placement, record, rpc, first, None);
        let server = async {
            let mut peer = BufReader::new(side);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            let generation = Uuid::new_v4();
            let new_side = coordinator.attach_waiting_fixture(generation, &[]);
            {
                let mut state = coordinator.lock();
                state.direct.opening.insert(tab, later);
                state.store.as_mut().unwrap().edit(|data| {
                    data.codex_child_mut().unwrap().generation = generation;
                    Ok(())
                }).unwrap();
            }
            let body = json!({"thread":{"id":Uuid::new_v4(),"cwd":cwd},"model":"late"});
            let reply = json!({"id":frame["id"],"result":body});
            peer.get_mut().write_all(format!("{reply}\n").as_bytes()).await.unwrap();
            (peer, new_side)
        };
        let (reply, _io) = tokio::join!(request, server);
        assert!(reply.is_err());
        let state = coordinator.lock();
        assert_eq!(state.direct.opening.get(&tab), Some(&later));
        assert!(!state.direct.live.contains_key(&tab));
        assert!(state.store.as_ref().unwrap().view().unwrap().conversations[&tab].thread().is_none());
    }

    #[tokio::test]
    async fn recovery5_terminal_only_the_same_open_terminal_in_another_window_is_reported() {
        let cwd = tempfile::tempdir().unwrap();
        let (_rt, coordinator, row, placement, _rpc, _io, _out) = opening_fixture(cwd.path());
        let thread = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.get_mut(&row.tab).unwrap().session = Some(SessionId::Codex(thread));
            Ok(())
        }).unwrap();
        for (kind, id, expected) in [("codex", Uuid::new_v4(), false), ("claude", thread, false), ("codex", thread, true)] {
            coordinator.lock().placements.accept(&WindowFragment {
                window_label: "second".into(),
                workspaces: vec![json!({"id":"other", "panes":[{"pane_id":"other-pane", "tabs":[{
                    "tab_id":"pty","session_id":"shell","agent_kind":kind,"agent_session_id":id
                }]}]})], ..Default::default()
            }, "other", 1);
            let status = coordinator.conversation_status("main", placement, row.tab, None).unwrap();
            assert_eq!(status["terminalOpen"] == true, expected);
        }
        coordinator.lock().placements.destroyed("second");
        assert_ne!(coordinator.conversation_status("main", placement, row.tab, None).unwrap()["terminalOpen"], true);
    }

    #[tokio::test]
    async fn recovery5_lost_releases_live_idle_and_opening_tabs_without_replay() {
        let cwd = tempfile::tempdir().unwrap();
        let (_rt, coordinator, row, placement, _old, _op, _io) = opening_fixture(cwd.path());
        let (busy, idle, opening) = (Uuid::new_v4(), Uuid::new_v4(), row.tab);
        let (_, _, generation, transport) = super::super::native_stop::tests::attach(&coordinator, vec![busy, idle, opening]);
        for tab in [busy, idle] {
            let mut record = row.clone();
            record.tab = tab;
            record.session = Some(SessionId::Codex(Uuid::new_v4()));
            record.draft = "unaccepted text".into();
            coordinator.lock().store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, record);
                Ok(())
            }).unwrap();
            coordinator.bind_fixture_live(tab, generation);
        }
        coordinator.start_fixture_turn(busy);
        let peer = coordinator.lock().direct.connection.as_ref().unwrap().peer.clone();
        drop(transport);
        for _ in 0..200 {
            if opening_state(&coordinator, opening) == (false, false) { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let child = coordinator.lock().direct.take_child(generation);
        if let Some(mut child) = child { let _ = child.kill().await; }
        assert_eq!(opening_state(&coordinator, opening), (false, false));
        for (tab, reason) in [(busy, "trial_connection_lost"), (idle, "trial_connection_stopped"),
                              (opening, "trial_connection_unsaved")] {
            let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
            assert_eq!(status["activity"], "stopped");
            assert_eq!(status["reason"], reason);
            if tab != opening { assert_eq!(status["draft"], "unaccepted text"); }
        }
        let (_, _, next, _transport) = super::super::native_stop::tests::attach(&coordinator, Vec::new());
        peer.lost("late duplicate");
        tokio::task::yield_now().await;
        let child = coordinator.lock().direct.take_child(next);
        let mut child = child.expect("a stale failure must not take the next generation");
        child.kill().await.unwrap();
    }

    #[tokio::test]
    async fn recovery5_retry_after_a_failed_stop_save_resumes_the_same_conversation() {
        let folder = tempfile::tempdir().unwrap();
        let (_runtime, coordinator, mut row, placement, _old, _mark, _io) = opening_fixture(folder.path());
        let (tab, thread, worker) = (row.tab, Uuid::new_v4(), Uuid::new_v4());
        row.session = Some(SessionId::Codex(thread));
        row.draft = "unsent draft".into();
        let (pid, birth, generation, _transport) = super::super::native_stop::tests::attach(&coordinator, vec![tab]);
        {
            let mut state = coordinator.lock();
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, row);
                Ok(())
            }).unwrap();
            state.direct.opening.remove(&tab);
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, thread.to_string()));
            // Only this worker may finish the stop while the thread-local save failure is armed.
            state.worker = Some(worker);
        }
        coordinator.lose_fixture_connection();
        let first = super::super::store::fail_saves_for_test(|| coordinator.finish_failed_connection(Some(worker), false));
        coordinator.lock().worker = None;
        assert_eq!(first, Err(super::super::CODEX_STOP_FAILED));
        let failed = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(failed["reason"], "trial_connection_stop_failed");
        assert_eq!(failed["recoveryGeneration"], generation.to_string());
        assert_eq!(failed["draft"], "unsent draft");
        assert!(coordinator.lock().direct.connection.as_ref().unwrap().child.as_ref().unwrap().id().is_none());

        // A passive check cannot authorize the retry. The explicit resume can.
        assert_eq!(coordinator.finish_failed_connection(None, false), Err(super::super::CODEX_STOP_FAILED));
        coordinator.finish_failed_connection(None, true).unwrap();
        let stopped = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(stopped["activity"], "stopped");
        assert_eq!(stopped["hasHistory"], true);
        assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().is_none());

        assert_ne!(connection::birth(pid), Some(birth), "the old child is gone before starting its replacement");
        let (next, operation) = (Uuid::new_v4(), Uuid::new_v4());
        let side = coordinator.attach_waiting_fixture(next, &[]);
        let (record, rpc) = {
            let mut state = coordinator.lock();
            state.direct.opening.insert(tab, operation);
            let record = state.store.as_mut().unwrap().edit(|data| {
                data.set_codex_child(Some(ChildIntent { operation, generation: next,
                    phase: Phase::Observed { pid: 4242, birth: 7 }, targets: vec![tab], boot_session: None }));
                Ok(data.conversations[&tab].clone())
            }).unwrap();
            (record, state.direct.connection.as_ref().unwrap().rpc.clone())
        };
        let cwd = record.cwd.clone();
        let server = tokio::spawn(async move {
            let mut peer = BufReader::new(side);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "thread/resume");
            assert_eq!(frame["params"]["threadId"], thread.to_string());
            let answer = json!({"id":frame["id"],"result":{"thread":{"id":thread,"cwd":cwd},"model":"fake"}});
            peer.get_mut().write_all(format!("{answer}\n").as_bytes()).await.unwrap();
            peer
        });
        let opened = coordinator.open_thread("main", placement, record, rpc.clone(), operation, None).await.unwrap();
        let mut peer = server.await.unwrap();
        assert_eq!(opened["conversation"]["threadId"], thread.to_string());
        let resumed = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(resumed["resumed"], true);
        assert_eq!(resumed["draft"], "unsent draft");
        let reference = coordinator.lock().direct.live[&tab].reference.clone();
        assert_eq!(reference.generation, next);
        let send = coordinator.send_codex(Binding::new("main", placement), rpc, reference, Uuid::new_v4(),
            "unsent draft".into(), Default::default());
        let (receipt, ()) = tokio::join!(send, async {
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "turn/start");
            assert_eq!(frame["params"]["threadId"], thread.to_string());
            assert_eq!(frame["params"]["input"][0]["text"], "unsent draft");
            let answer = json!({"id":frame["id"],"result":{"turn":{"id":"accepted"}}});
            peer.get_mut().write_all(format!("{answer}\n").as_bytes()).await.unwrap();
        });
        receipt.unwrap();
        assert_eq!(coordinator.conversation_status("main", placement, tab, None).unwrap()["draft"], "");
        assert!(tokio::time::timeout(std::time::Duration::from_millis(20), rpc::read_frame(&mut peer)).await.is_err());
    }

    #[tokio::test]
    async fn samehome_codex_reopens_the_same_thread_and_accepts_a_turn_with_each_new_child() {
        use super::super::{shared_stop::{EarlierChildren, Scope, Source, StoppedGroup}, Lifecycle};
        // Simulate observed stops without starting a real process.
        struct Stop;
        impl Source for Stop {
            fn confirm(&mut self, _: &Scope) -> bool { true }
            fn request_stop(&mut self, _: &Scope) -> Result<(), &'static str> { Ok(()) }
            fn wait_for_stop(&mut self, scope: &Scope) -> Result<StoppedGroup, &'static str> {
                Ok(StoppedGroup(scope.clone()))
            }
        }
        let (runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, placement) = c2cf_fixture_place(&coordinator);
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let cwd = dunce::canonicalize(runtime.path()).unwrap();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, Conversation {
                codex_home: Some(CodexHome::Terminal),
                tab, allocation: Uuid::new_v4(), place, cwd: cwd.clone(), preferences: Default::default(),
                agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)),
                draft: String::new(), account: data.accounts.codex.account, archived: false,
            });
            Ok(())
        }).unwrap();
        let mut transports = Vec::new();
        for login in ["B", "A"] {
            coordinator.save_draft("main", placement, tab, login.into()).unwrap();
            {
                let mut lease = Lifecycle::acquire_scoped(&coordinator, Some(AgentKind::Codex), EarlierChildren::Stop,
                    Some(&mut Stop), std::time::Duration::from_secs(5)).unwrap();
                lease.record_switch_intent().unwrap();
                lease.finish_switch(Ok(()), |_| {}).unwrap();
            }
            assert_eq!(coordinator.conversation_status("main", placement, tab, None).unwrap()["draft"], login);
            let (generation, operation) = (Uuid::new_v4(), Uuid::new_v4());
            let side = coordinator.attach_waiting_fixture(generation, &[]);
            let (record, rpc) = {
                let mut state = coordinator.lock();
                state.direct.opening.insert(tab, operation);
                let record = state.store.as_mut().unwrap().edit(|data| {
                    data.confirm_account();
                    data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                        phase: Phase::Observed { pid: 4242, birth: 7 }, targets: vec![tab], boot_session: None }));
                    Ok(data.conversations[&tab].clone())
                }).unwrap();
                (record, state.direct.connection.as_ref().unwrap().rpc.clone())
            };
            let folder = cwd.clone();
            let server = tokio::spawn(async move {
                let mut peer = BufReader::new(side);
                for method in ["thread/resume", "turn/start"] {
                    let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
                    assert_eq!(frame["method"], method);
                    assert_eq!(frame["params"]["threadId"], thread.to_string());
                    let body = if method == "thread/resume" {
                        json!({"thread":{"id":thread,"cwd":folder},"model":"fake"})
                    } else {
                        assert_eq!(frame["params"]["input"][0]["text"], login);
                        json!({"turn":{"id":"accepted"}})
                    };
                    let answer = json!({"id":frame["id"],"result":body});
                    peer.get_mut().write_all(format!("{answer}\n").as_bytes()).await.unwrap();
                }
                peer
            });
            let opened = coordinator.open_thread("main", placement, record, rpc.clone(), operation, None).await.unwrap();
            assert_eq!(opened["conversation"]["threadId"], thread.to_string());
            let reference = coordinator.lock().direct.live[&tab].reference.clone();
            assert_eq!(reference.generation, generation);
            exists(&coordinator.lock(), &Binding::new("main", placement), &reference).unwrap();
            let (method, params) = codex_port::start_turn(&reference.thread_id, login, &Preferences::default(), None);
            assert_eq!(rpc.short(method, params).await.unwrap()["turn"]["id"], "accepted");
            transports.push(server.await.unwrap());
        }
    }

    #[tokio::test]
    async fn samehome_a_previous_login_cannot_queue_frames_for_a_resuming_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let (_root, coordinator, _, _, _, _, _transport) = opening_fixture(dir.path());
        let old = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation: Uuid::new_v4(), transcripts: None };
        let params = json!({"threadId":"same-id","turnId":"old","itemId":"item","delta":"old login"});
        old.notification("item/agentMessage/delta", &params).unwrap();
        assert!(coordinator.lock().direct.early.is_empty());
        assert!(old.request("item/commandExecution/requestApproval", &params, &json!(123)).is_some());
        assert!(coordinator.lock().direct.early.is_empty());
    }

    #[tokio::test]
    async fn samepolicy_codex_reports_the_effective_policy_and_does_not_override_permissions() {
        for (policy, resume) in [("never", false), ("never", true), ("on-request", false), ("on-failure", true)] {
            let folder = tempfile::tempdir().unwrap();
            let (_root, coordinator, mut record, placement, rpc, operation, side) = opening_fixture(folder.path());
            let (tab, thread) = (record.tab, Uuid::new_v4());
            let cwd = record.cwd.clone();
            if resume {
                record.session = Some(SessionId::Codex(thread));
                coordinator.lock().store.as_mut().unwrap().edit(|data| {
                    data.conversations.insert(tab, record.clone());
                    Ok(())
                }).unwrap();
            }
            let server = tokio::spawn(async move {
                let mut peer = BufReader::new(side);
                let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
                assert_eq!(frame["method"], if resume { "thread/resume" } else { "thread/start" });
                for key in ["approvalPolicy", "approval_policy", "sandbox", "sandboxPolicy", "config", "permissions"] {
                    assert!(frame["params"].get(key).is_none());
                }
                let body = json!({"thread":{"id":thread,"cwd":cwd}, "model":"fake", "approvalPolicy":policy});
                let response = json!({"id":frame["id"], "result":body});
                peer.get_mut().write_all(format!("{response}\n").as_bytes()).await.unwrap();
                peer
            });
            let opened = coordinator.open_thread("main", placement, record, rpc, operation, None).await.unwrap();
            let _peer = server.await.unwrap();
            let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
            for result in [opened, status] {
                assert_eq!(result["noApproval"] == true, policy == "never");
            }
            let (_, params) = codex_port::start_turn(&thread.to_string(), "send", &Preferences::default(), None);
            for key in ["approvalPolicy", "sandboxPolicy", "permissions"] { assert!(params.get(key).is_none()); }
        }
    }

    #[tokio::test]
    async fn samepolicy_active_terminal_writer_keeps_the_draft_and_reports_a_specific_reason() {
        let folder = tempfile::tempdir().unwrap();
        let (_root, coordinator, mut record, placement, rpc, operation, side) = opening_fixture(folder.path());
        let (tab, thread) = (record.tab, Uuid::new_v4());
        record.session = Some(SessionId::Codex(thread));
        record.draft = "after the terminal closes".into();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, record.clone());
            Ok(())
        }).unwrap();
        let server = tokio::spawn(async move {
            let mut peer = BufReader::new(side);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "thread/resume");
            let response = json!({"id":frame["id"],"error":{"code":-32603,
                "message":"cannot resume thread: rollout already has an active writer (private path)"}});
            peer.get_mut().write_all(format!("{response}\n").as_bytes()).await.unwrap();
        });
        let error = coordinator.open_thread("main", placement, record, rpc, operation, None).await.unwrap_err();
        server.await.unwrap();
        let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(opening_state(&coordinator, tab), (false, false));
        assert_eq!(status["draft"], "after the terminal closes");
        assert_eq!(error, "trial_thread_active_writer");
        assert_eq!(status["reason"], "trial_thread_active_writer");
        assert!(!status.to_string().contains("private path"));
    }

    #[tokio::test]
    async fn compressed_history_restored_by_resume_is_pageable_after_the_first_turn() {
        let folder = tempfile::tempdir().unwrap();
        let (_runtime, coordinator, mut record, placement, rpc, operation, side) = opening_fixture(folder.path());
        let (tab, thread) = (record.tab, Uuid::new_v4());
        record.session = Some(SessionId::Codex(thread));
        let directory = {
            let mut state = coordinator.lock();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                data.conversations.insert(tab, record.clone());
                Ok(())
            }).unwrap();
            store.directory().to_owned()
        };
        let sessions = super::super::default_account::terminal_home(&directory).unwrap().join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let path = sessions.join(format!("rollout-sample-{thread}.jsonl"));
        std::fs::write(path.with_extension("jsonl.zst"), b"compressed fixture").unwrap();
        assert_eq!(coordinator.history_at("main", placement, tab, None, None).unwrap_err(), "trial_history_compressed");

        let message = |role: &str, text: &str| format!("{}\n", json!({"type":"response_item",
            "payload":{"type":"message","role":role,"content":text}}));
        let mut archive = format!("{}\n", json!({"type":"session_meta","payload":{"id":thread}}));
        for i in 0..31 { archive += &message("assistant", &format!("saved {i}")); }
        let mut peer = BufReader::new(side);
        let cwd = record.cwd.clone();
        let (opened, ()) = tokio::join!(coordinator.open_thread("main", placement, record, rpc.clone(), operation, None), async {
            let request = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(request["method"], "thread/resume");
            assert_eq!(request["params"]["threadId"], thread.to_string());
            // The child, not the reader, restores the file before acknowledging resume.
            std::fs::write(&path, &archive).unwrap();
            let reply = json!({"id":request["id"],"result":{"thread":{"id":thread,"cwd":cwd},"model":"fake"}});
            peer.get_mut().write_all(format!("{reply}\n").as_bytes()).await.unwrap();
        });
        opened.unwrap();
        assert_eq!(coordinator.conversation_status("main", placement, tab, None).unwrap()["resumed"], true);
        let reference = {
            let state = coordinator.lock();
            let live = &state.direct.live[&tab];
            assert_eq!(live.archive_floor, None);
            live.reference.clone()
        };
        let latest = coordinator.history_at("main", placement, tab, None, None).unwrap();
        assert_eq!(latest["boundary"]["fixedEnd"], archive.len().to_string());
        assert_eq!(latest["boundary"]["subscriptionId"], reference.subscription_id.to_string());
        assert_eq!(latest["page"]["records"].as_array().unwrap().len(), 30);
        assert_eq!(latest["page"]["records"][29]["row"]["payload"]["content"], "saved 30");

        let send = coordinator.send_codex(Binding::new("main", placement), rpc, reference,
            Uuid::new_v4(), "new question".into(), Default::default());
        let (receipt, ()) = tokio::join!(send, async {
            let request = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(request["method"], "turn/start");
            assert_eq!(request["params"]["input"][0]["text"], "new question");
            let reply = json!({"id":request["id"],"result":{"turn":{"id":"new"}}});
            peer.get_mut().write_all(format!("{reply}\n").as_bytes()).await.unwrap();
        });
        receipt.unwrap();
        let child = coordinator.lock().direct.connection.as_ref().unwrap().peer.clone();
        child.notification("turn/started", &json!({"threadId":thread,"turn":{"id":"new"}})).unwrap();
        for item in [
            json!({"type":"userMessage","id":"question","content":[{"type":"text","text":"new question"}]}),
            json!({"type":"agentMessage","id":"reply","text":"new reply"}),
        ] {
            child.notification("item/completed", &json!({"threadId":thread,"turnId":"new","item":item})).unwrap();
        }
        child.notification("turn/completed", &json!({"threadId":thread,"turn":{"id":"new","status":"completed"}})).unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        let appended = message("user", "new question") + &message("assistant", "new reply");
        std::io::Write::write_all(&mut file, appended.as_bytes()).unwrap();

        let lease = Uuid::parse_str(latest["lease"].as_str().unwrap()).unwrap();
        let first = coordinator.history_at("main", placement, tab, Some(lease), latest["page"]["start"].as_str()).unwrap();
        assert_eq!(first["boundary"], latest["boundary"]);
        assert_eq!(first["page"]["start"], "0");
        let mut texts = Vec::new();
        for page in [&first, &latest] {
            for row in page["page"]["records"].as_array().unwrap() {
                texts.push(row["row"]["payload"]["content"].as_str().unwrap().to_owned());
            }
        }
        let live = coordinator.lock().direct.live[&tab].journal.snapshot();
        texts.extend(live.into_iter().map(|row| row.text));
        let mut expected: Vec<_> = (0..31).map(|i| format!("saved {i}")).collect();
        expected.extend(["new question".to_owned(), "new reply".to_owned()]);
        assert_eq!(texts, expected);
    }

    #[test]
    fn samepolicy_resume_finds_the_history_boundary_even_with_more_than_one_batch_of_files() {
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let directory = coordinator.lock().store.as_ref().unwrap().directory().to_owned();
        let shared = super::super::default_account::terminal_home(&directory).unwrap().join("sessions");
        let old = directory.join("codex-home/sessions");
        let thread = Uuid::new_v4();
        let name = format!("rollout-sample-{thread}.jsonl");
        let header = json!({"type":"session_meta","payload":{"id":thread}});
        let bytes = format!("{header}\n");
        for root in [&shared, &old] { std::fs::create_dir_all(root).unwrap(); }
        std::fs::write(old.join(&name), format!("{header}\n{{}}\n")).unwrap();
        for index in 0..145 {
            std::fs::write(shared.join(format!("other-{index}.jsonl")), b"{}\n").unwrap();
        }
        std::fs::write(shared.join(name), &bytes).unwrap();
        let scan = coordinator.resume_rollout(thread).unwrap().unwrap();
        assert_eq!(scan.history(Uuid::nil(), 0).unwrap().fixed_end(), bytes.len() as u64);
    }

    #[tokio::test]
    async fn samehome_refused_codex_resume_keeps_the_session_and_draft_and_explains_the_failure() {
        let dir = tempfile::tempdir().unwrap();
        let (_root, coordinator, mut record, placement, rpc, operation, side) = opening_fixture(dir.path());
        let (tab, thread) = (record.tab, Uuid::new_v4());
        record.session = Some(SessionId::Codex(thread));
        record.draft = "retry me".into();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, record.clone());
            Ok(())
        }).unwrap();
        let server = tokio::spawn(async move {
            let mut peer = BufReader::new(side);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "thread/resume");
            assert_eq!(frame["params"]["threadId"], thread.to_string());
            let response = json!({"id":frame["id"],"error":{"code":-32002,"message":"private child text"}});
            peer.get_mut().write_all(format!("{response}\n").as_bytes()).await.unwrap();
        });
        let refused = coordinator.open_thread("main", placement, record, rpc, operation, None).await.unwrap_err();
        server.await.unwrap();
        assert_eq!(opening_state(&coordinator, tab), (false, false));
        let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(status["draft"], "retry me");
        assert_eq!(status["reason"], "trial_resume_refused");
        assert_eq!(refused, "trial_resume_refused");
        assert_eq!(coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].thread(), Some(thread));
    }

    #[tokio::test]
    async fn c3g_review_r2_a_start_that_fails_before_sending_takes_back_its_target_and_mark() {
        // Review SA2-14: the folder is removed after the start checked it, and the reply table is full.
        // Nothing was sent, so the tab is free to open again and the writer's slot is not held.
        let folder = tempfile::tempdir().unwrap();
        let gone = folder.path().join("sample-project");
        std::fs::create_dir(&gone).unwrap();
        let (_runtime, coordinator, record, accepted, rpc, operation, _peer) = opening_fixture(&gone);
        let tab = record.tab;
        std::fs::rename(&gone, folder.path().join("moved")).unwrap();
        let refused = coordinator.open_thread("main", accepted, record, rpc, operation, None).await;
        assert_eq!(refused.err().as_deref(), Some("trial_cwd_unavailable"));
        assert_eq!(opening_state(&coordinator, tab), (false, false));

        let cwd = dunce::canonicalize(folder.path()).unwrap();
        let (_runtime, coordinator, record, accepted, rpc, operation, _peer) = opening_fixture(&cwd);
        let tab = record.tab;
        rpc.fill_pending_for_test();
        let refused = coordinator.open_thread("main", accepted, record, rpc, operation, None).await;
        assert!(refused.is_err());
        assert_eq!(opening_state(&coordinator, tab), (false, false));
    }

    #[tokio::test]
    async fn c3g_review_r2_a_start_whose_frame_was_written_keeps_its_target_and_mark() {
        // Review SA2-14: the frame reached Codex and the connection ended before a reply. Whether the
        // thread opened is not known, so nothing is taken back.
        let folder = tempfile::tempdir().unwrap();
        let cwd = dunce::canonicalize(folder.path()).unwrap();
        let (_runtime, coordinator, record, accepted, rpc, operation, right) = opening_fixture(&cwd);
        let tab = record.tab;
        let server = tokio::spawn(async move {
            let mut peer = BufReader::new(right);
            let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
            assert_eq!(frame["method"], "thread/start");
        });
        let unknown = coordinator.open_thread("main", accepted, record, rpc, operation, None).await;
        server.await.unwrap();
        assert!(unknown.is_err());
        assert_eq!(opening_state(&coordinator, tab), (true, true));
    }

    #[test]
    fn c3g_review_r2_every_writer_in_use_says_the_limit_and_a_tab_being_opened_says_busy() {
        // Review SB2-09: the ninth conversation is told the limit; the same tab opened twice is busy.
        let mut direct = Direct::default();
        let tabs: Vec<Uuid> = (0..WRITERS).map(|_| Uuid::new_v4()).collect();
        for tab in &tabs[..WRITERS - 1] {
            direct.opening.insert(*tab, Uuid::new_v4());
        }
        assert_eq!(writer_refusal(&direct, tabs[WRITERS - 1]), None);
        assert_eq!(writer_refusal(&direct, tabs[0]).as_deref(), Some("trial_writer_busy"));
        direct.opening.insert(tabs[WRITERS - 1], Uuid::new_v4());
        assert_eq!(writer_refusal(&direct, Uuid::new_v4()).as_deref(), Some("trial_writers_full:8"));
        assert_eq!(writer_refusal(&direct, tabs[3]).as_deref(), Some("trial_writer_busy"));
    }

    #[tokio::test]
    async fn c3g_review_r2_an_older_open_does_not_take_back_a_newer_open_s_mark() {
        // Review SA2-14: the tab's mark names the open that set it.
        let folder = tempfile::tempdir().unwrap();
        let cwd = dunce::canonicalize(folder.path()).unwrap();
        let (_runtime, coordinator, record, _accepted, _rpc, operation, _peer) = opening_fixture(&cwd);
        coordinator.undo_unsent_open(record.tab, Uuid::new_v4());
        assert_eq!(opening_state(&coordinator, record.tab), (true, true));
        coordinator.undo_unsent_open(record.tab, operation);
        assert_eq!(opening_state(&coordinator, record.tab), (false, false));
    }

    #[tokio::test]
    async fn c3g_review_r2_a_preparation_dropped_while_it_waits_lets_go_of_only_its_own_mark() {
        // Review SA2-15: the account check waits for a reply that does not come, and the screen's request is
        // dropped. The mark goes with it; an older preparation's end does not take a newer one's mark.
        let (_runtime, coordinator) = super::super::lifecycle_tests::boot();
        let _transport = coordinator.attach_waiting_fixture(Uuid::new_v4(), &[]);
        let first = Uuid::new_v4();
        let (rpc, before) = {
            let mut state = coordinator.lock();
            let before = Checked::of(state.store.as_ref().unwrap().view().unwrap());
            assert!(!before.confirmed(), "the account check sends a request");
            state.direct.preparing = Some(first);
            (state.direct.connection.as_ref().unwrap().rpc.clone(), before)
        };
        let waiting = coordinator.run_preparation(first, rpc, false, before);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(200), waiting).await.is_err(), "it waits");
        assert!(!coordinator.lock().direct.preparing(), "the dropped preparation let go of its mark");
        let second = Uuid::new_v4();
        coordinator.lock().direct.preparing = Some(second);
        drop(PreparingMark { coordinator: coordinator.clone(), preparation: first });
        assert_eq!(coordinator.lock().direct.preparing, Some(second));
    }

    // ---- C3f1 stage review, round 1: the order and the count of what reaches the screen (F1A-01, 02, 04, 06,
    // F1B-16). The screen's receiver (`screen_sink`) stands in for the window; every check compares what it
    // got with what the journal recorded.

    /// A conversation on a fixture connection, with a placement that is current, so notices are handed to the
    /// screen's receiver.
    struct Seat {
        _runtime: tempfile::TempDir,
        coordinator: Coordinator,
        peer: Arc<ServerPeer>,
        placement: PlacementRef,
        tab: Uuid,
        thread: String,
    }

    fn c3f1_seat() -> (Seat, tokio::io::DuplexStream) {
        let (runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (_, placement) = c2cf_fixture_place(&coordinator);
        let (generation, tab, thread) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let fixture = coordinator.attach_waiting_fixture(generation, &[(tab, thread, "main".into(), placement)]);
        let peer = { coordinator.lock().direct.connection.as_ref().unwrap().peer.clone() };
        (Seat { _runtime: runtime, coordinator, peer, placement, tab, thread: thread.to_string() }, fixture)
    }

    fn describe(event: &Value) -> String {
        match event["kind"].as_str().unwrap() {
            "messageDelta" => format!("messageDelta:{}:{}", event["itemId"].as_str().unwrap(), event["text"].as_str().unwrap()),
            other => other.to_owned(),
        }
    }

    impl Seat {
        /// A turn was sent and its request reached Codex; `turn/started` has not named it yet.
        fn begin_turn(&self) {
            let operation = Uuid::new_v4();
            let mut state = self.coordinator.lock();
            let turns = &mut state.direct.live.get_mut(&self.tab).unwrap().turns;
            turns.begin(operation, Default::default()).unwrap();
            turns.writing(operation).unwrap();
            turns.committed(operation, 0).unwrap();
        }

        fn publish(&self, turn: &str, notice: Notice) {
            let mut guard = self.coordinator.lock();
            let state = &mut *guard;
            let live = state.direct.live.get_mut(&self.tab).unwrap();
            self.peer.publish(&state.placements, live, Some(turn.to_owned()), notice);
        }

        fn note(&self, method: &str, params: Value) {
            self.peer.notification(method, &params).unwrap();
        }

        fn subscription(&self) -> Uuid {
            self.coordinator.lock().direct.live[&self.tab].reference.subscription_id
        }

        fn journal(&self) -> Vec<Value> {
            let state = self.coordinator.lock();
            let events = state.direct.live[&self.tab].journal.replay(0).unwrap();
            events.iter().map(|event| serde_json::to_value(event).unwrap()).collect()
        }

        /// What the journal recorded, one word a notice; the screen must have got exactly the same.
        fn described(&self) -> Vec<String> {
            let journal = self.journal();
            assert_eq!(screen_sink::of(self.subscription()), journal, "the screen gets what the journal records, in order and once");
            assert_eq!(screen_sink::routes(self.subscription()),
                vec![("main".to_owned(), "mycmux://agent-wire-notice".to_owned()); journal.len()],
                "every notice goes to the conversation's window under the event the screen listens to");
            journal.iter().map(describe).collect()
        }

        fn ticks(&self) -> usize {
            self.coordinator.lock().direct.live[&self.tab].ticks
        }

        fn text_of(&self, item: &str) -> Option<String> {
            let state = self.coordinator.lock();
            let snapshot = state.direct.live[&self.tab].journal.snapshot();
            snapshot.iter().find(|row| row.item_id == item).map(|row| row.text.clone())
        }

        async fn until(&self, wanted: usize) {
            for _ in 0..300 {
                if self.journal().len() >= wanted { return; }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            panic!("not {wanted} notices after 3 s: {:?}", self.described());
        }
    }

    fn c3f1_delta(item: &str, text: &str) -> Notice {
        Notice::MessageDelta { item_id: item.into(), text: text.into() }
    }

    #[tokio::test]
    async fn c3f1_r1_01_a_local_answer_goes_after_the_text_written_before_it() {
        // F1A-01: the screen answers while text waits for its 50 ms batch. The resolution goes through the
        // door every other notice goes through, so the text goes first, as when the child resolves the request.
        let (seat, fixture) = c3f1_seat();
        let origin = Origin { turn: "t1".into(), item: "c1".into() };
        let (rpc, conversation, request_id) = {
            let mut state = seat.coordinator.lock();
            let rpc = state.direct.connection.as_ref().unwrap().rpc.clone();
            let live = state.direct.live.get_mut(&seat.tab).unwrap();
            let request_id = live.requests.add(NativeId::Number(514), origin, Prompt::CommandApproval {
                command: Some("sample command".into()), cwd: None, reason: None, network_context: None,
                additional_permissions: None, approval_details: None, can_accept: false,
            }).unwrap();
            (rpc, live.reference.clone(), request_id)
        };
        seat.publish("t1", c3f1_delta("a1", "答える前の本文"));
        assert!(seat.described().is_empty(), "the text waits for its batch");
        let consumed = tokio::spawn(async move {
            let mut reader = BufReader::new(fixture);
            rpc::read_frame(&mut reader).await.unwrap().unwrap();
            reader.into_inner()
        });
        seat.coordinator.respond_owned(Binding::new("main", seat.placement), rpc, Respond {
            actor: Actor { document: Document { proof: Uuid::new_v4() }, publication_id: None },
            conversation, request_id, answer: Answer::Decline,
        }).await.unwrap();
        let _fixture = consumed.await.unwrap();
        assert_eq!(seat.described(), ["messageDelta:a1:答える前の本文", "requestResolved"]);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert_eq!(seat.described().len(), 2, "nothing more comes");
    }

    #[tokio::test]
    async fn c3f1_r1_02_a_request_that_comes_before_its_turn_is_known_waits_behind_the_text_before_it() {
        // F1A-02: the turn id is not known yet. The text and the approval arrive in that order, and the
        // screen gets them in that order once the turn is named; text of another turn is never shown.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        let thread = seat.thread.clone();
        seat.note("item/agentMessage/delta", json!({"threadId": thread, "turnId": "t1", "itemId": "a1", "delta": "確かめます"}));
        seat.note("item/agentMessage/delta", json!({"threadId": thread, "turnId": "t2", "itemId": "x1", "delta": "別のターンの本文"}));
        let reply = seat.peer.request("item/commandExecution/requestApproval", &json!({
            "threadId": thread, "turnId": "t1", "itemId": "c1", "command": "cargo test"}), &json!(7));
        assert!(reply.is_none(), "the request waits for the screen's answer");
        assert_eq!(seat.coordinator.lock().direct.live[&seat.tab].requests.rows().count(), 1, "the request is taken at once");
        assert_eq!(seat.described(), Vec::<String>::new(), "nothing is shown before the turn is known");
        seat.note("turn/started", json!({"threadId": thread, "turn": {"id": "t1"}}));
        assert_eq!(seat.described(), ["messageDelta:a1:確かめます", "approval", "turnStarted"]);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert_eq!(seat.described().len(), 3, "the other turn's text never comes");
    }

    #[tokio::test]
    async fn c3f1_r1_04_one_wake_up_serves_the_earliest_held_text() {
        // F1A-04: 50 ms (a1's batch) -> 850 ms (a1's idle delivery) -> 100 ms (a2's batch). The earlier
        // deadline takes the place of the later one; a wake-up that is no longer wanted does nothing.
        let (seat, _fixture) = c3f1_seat();
        seat.publish("t1", c3f1_delta("a1", "A\n\nB"));
        seat.until(1).await;
        seat.publish("t1", c3f1_delta("a2", "x"));
        tokio::time::sleep(std::time::Duration::from_millis(1_200)).await;
        assert_eq!(seat.described(), ["messageDelta:a1:A\n\n", "messageDelta:a1:B", "messageDelta:a2:x"]);
        // a1's batch, a2's batch, a1's idle delivery, a2's idle delivery.
        assert!(seat.ticks() <= 4, "{} wake-ups ran", seat.ticks());
    }

    #[tokio::test]
    async fn c3f1_r1_04_a_wake_up_after_everything_went_out_runs_nothing() {
        let (seat, _fixture) = c3f1_seat();
        seat.publish("t1", c3f1_delta("a1", "短い"));
        seat.publish("t1", Notice::ToolStarted { item_id: "c1".into(), tool: Tool {
            name: "commandExecution".into(), status: None, command: Some("cargo test".into()), command_label: None, cwd: None,
            output: None, exit_code: None, changes: Vec::new(),
        } });
        assert_eq!(seat.described(), ["messageDelta:a1:短い", "toolStarted"], "the text went before the tool");
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(seat.ticks(), 0, "nothing was held when the batch came due");
        assert_eq!(seat.described().len(), 2);
    }

    #[tokio::test]
    async fn c3f1_r1_16_text_goes_to_the_screen_before_each_kind_of_notice_once_and_in_order() {
        // F1B-16: approval, question, resolution by the child, and the lost connection each take the text
        // written before them along, and the screen's copy is the journal's.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        let thread = seat.thread.clone();
        let text = |item: &str, delta: &str| seat.note("item/agentMessage/delta",
            json!({"threadId": thread, "turnId": "t1", "itemId": item, "delta": delta}));
        seat.note("turn/started", json!({"threadId": thread, "turn": {"id": "t1"}}));
        text("a1", "確かめます");
        seat.peer.request("item/commandExecution/requestApproval", &json!({
            "threadId": thread, "turnId": "t1", "itemId": "c1", "command": "cargo test"}), &json!(1));
        assert_eq!(seat.described(), ["turnStarted", "messageDelta:a1:確かめます", "approval"]);
        text("a2", "質問の前");
        seat.peer.request("item/tool/requestUserInput", &json!({
            "threadId": thread, "turnId": "t1", "itemId": "q1",
            "questions": [{"id": "q", "header": "確認", "question": "続けますか", "options": null}]}), &json!(2));
        assert_eq!(seat.described()[3..], ["messageDelta:a2:質問の前", "question"]);
        text("a3", "解決の前");
        seat.note("serverRequest/resolved", json!({"threadId": thread, "turnId": "t1", "itemId": "c1", "requestId": 1}));
        assert_eq!(seat.described()[5..], ["messageDelta:a3:解決の前", "requestResolved"]);
        text("a4", "切断の前");
        seat.coordinator.lose_fixture_connection();
        assert_eq!(seat.described()[7..], ["messageDelta:a4:切断の前", "error"]);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(seat.described().len(), 9, "nothing is sent twice or late");
    }

    #[tokio::test]
    async fn c3f1_r1_16_batch_idle_end_and_a_missing_full_text_reach_the_screen_once() {
        // F1B-16 (and F1A-03, F1A-06 on the way in): a batch, the idle delivery, a completion that carries
        // its text, one that does not, one that empties the text on purpose, and a reasoning start.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        let thread = seat.thread.clone();
        let item = |method: &str, item: Value| seat.note(method, json!({"threadId": thread, "turnId": "t1", "item": item}));
        let text = |id: &str, delta: &str| seat.note("item/agentMessage/delta",
            json!({"threadId": thread, "turnId": "t1", "itemId": id, "delta": delta}));
        seat.note("turn/started", json!({"threadId": thread, "turn": {"id": "t1"}}));
        text("a1", "段落\n\n次");
        assert_eq!(seat.described(), ["turnStarted"], "held for its batch");
        seat.until(2).await;
        assert_eq!(seat.described(), ["turnStarted", "messageDelta:a1:段落\n\n"], "the paragraph boundary");
        seat.until(3).await;
        assert_eq!(seat.described()[2], "messageDelta:a1:次", "the rest when idle");
        let ticks = seat.ticks();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        assert_eq!((seat.described().len(), seat.ticks()), (3, ticks), "nothing is held, so nothing wakes");
        item("item/completed", json!({"type": "agentMessage", "id": "a1", "text": "段落\n\n次"}));
        assert_eq!(seat.described()[3..], ["messageCompleted"]);
        // F1A-03: a completion without its text keeps what was written.
        text("a2", "短い");
        item("item/completed", json!({"type": "agentMessage", "id": "a2"}));
        assert_eq!(seat.described()[4..], ["messageDelta:a2:短い", "messageCompleted"]);
        assert_eq!(seat.text_of("a2").as_deref(), Some("短い"));
        // F1A-03: an empty full text on purpose empties it, in the journal and on the screen.
        text("a3", "訂正される本文");
        item("item/started", json!({"type": "commandExecution", "id": "c9", "command": "cargo test", "status": "inProgress"}));
        assert_eq!(seat.described()[6..], ["messageDelta:a3:訂正される本文", "toolStarted"]);
        item("item/completed", json!({"type": "agentMessage", "id": "a3", "text": ""}));
        assert_eq!(seat.described()[8..], ["messageCompleted"]);
        assert_eq!(seat.text_of("a3").as_deref(), Some(""));
        assert_eq!(seat.journal().last().unwrap()["cleared"], json!(true));
        // F1A-06: a reasoning start follows the text before it.
        text("a4", "考える前");
        item("item/started", json!({"type": "reasoning", "id": "r1"}));
        assert_eq!(seat.described()[9..], ["messageDelta:a4:考える前", "reasoning"]);
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        assert_eq!(seat.described().len(), 11, "nothing is sent twice or late");
    }

    #[tokio::test]
    async fn c3f1_r1_16_a_wake_up_of_an_earlier_connection_sends_nothing_to_the_new_one() {
        // F1B-16: the conversation is rebound to a new connection while text is held; the old wake-up comes
        // and sends nothing, not to the new conversation and not to the old one.
        let (seat, _fixture) = c3f1_seat();
        let old = seat.subscription();
        seat.publish("t1", c3f1_delta("a1", "古い本文"));
        let (new, thread) = {
            let mut state = seat.coordinator.lock();
            let generation = Uuid::new_v4();
            let live = Live::new(Binding::new("main", seat.placement), generation, seat.tab, seat.thread.clone());
            let new = live.reference.subscription_id;
            state.direct.live.insert(seat.tab, live);
            (new, seat.thread.clone())
        };
        assert_ne!(new, old);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(screen_sink::of(old).is_empty() && screen_sink::of(new).is_empty(), "nothing reached the screen for {thread}");
        assert_eq!(seat.ticks(), 0);
    }

    // ---- C3f1 stage review, round 2: a request that comes while the turn is being confirmed (F1A2-01, 02, 03),
    // the wake-up of a state that is gone (F1A2-05), what the transcript keeps of a message (F1A2-04) and the
    // one door to the window (F1B2-11).

    impl Seat {
        /// The requests a status read shows the screen.
        fn shown_requests(&self) -> usize {
            let state = self.coordinator.lock();
            state.direct.live[&self.tab].status("sample-cwd".into(), None).pending.len()
        }

        /// The requests on the table, shown or not.
        fn received(&self) -> usize {
            self.coordinator.lock().direct.live[&self.tab].requests.rows().count()
        }

        /// A command approval from the child.
        fn ask(&self, id: i64, turn: &str, item: &str, command: &str) -> Option<Value> {
            self.peer.request("item/commandExecution/requestApproval", &json!({
                "threadId": self.thread, "turnId": turn, "itemId": item, "command": command}), &json!(id))
        }

        /// The child says the request is over (`serverRequest/resolved`).
        fn child_resolves(&self, id: i64, turn: &str, item: &str) {
            self.note("serverRequest/resolved", json!({"threadId": self.thread, "turnId": turn, "itemId": item, "requestId": id}));
        }

        fn say(&self, turn: &str, item: &str, delta: &str) {
            self.note("item/agentMessage/delta", json!({"threadId": self.thread, "turnId": turn, "itemId": item, "delta": delta}));
        }

        /// `turn/started` names the turn the send is waiting for.
        fn name_turn(&self, turn: &str) {
            self.note("turn/started", json!({"threadId": self.thread, "turn": {"id": turn}}));
        }

        /// One word for each notice the screen got; consecutive pieces of text count once.
        fn kinds(&self) -> Vec<String> {
            let mut kinds: Vec<String> = self.described().iter().map(|row| row.split(':').next().unwrap().to_owned()).collect();
            kinds.dedup();
            kinds
        }

        fn activity(&self) -> Value {
            let state = self.coordinator.lock();
            serde_json::to_value(state.direct.live[&self.tab].turns.activity()).unwrap()
        }
    }

    include!("direct/delivery_tests.rs");

    fn c3f1_actor() -> Actor {
        Actor { document: Document { proof: Uuid::new_v4() }, publication_id: None }
    }

    #[tokio::test]
    async fn c3f1_r2_01_a_request_the_child_resolves_before_its_turn_is_named_goes_out_in_its_place() {
        // F1A2-01: text, a question, the child's own resolution, then the turn is named. The screen gets
        // them in that order; the resolution does not overtake the text or the card it is about, so the
        // card is not shown as unanswered after it was resolved.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        seat.say("t1", "a1", "確かめます");
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none(), "the call waits for an answer");
        seat.child_resolves(7, "t1", "c1");
        assert_eq!(seat.described(), Vec::<String>::new(), "nothing goes out before the turn is named");
        seat.name_turn("t1");
        assert_eq!(seat.described(), ["messageDelta:a1:確かめます", "approval", "requestResolved", "turnStarted"]);
        let journal = seat.journal();
        assert_eq!(journal[1]["request"]["requestId"], journal[2]["requestId"], "the resolution names the card that was shown");
        assert_eq!((seat.received(), seat.shown_requests()), (0, 0), "nothing is left on the table");
        assert_eq!(seat.activity(), json!("turning"), "the turn does not wait for an answer");
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert_eq!(seat.described().len(), 4, "nothing more comes");
    }

    #[tokio::test]
    async fn c3f1_r2_01_the_screen_can_answer_only_a_request_it_was_shown() {
        // F1A2-01: a request taken before its turn is named is on the table (its reply is waited for) but
        // the screen cannot answer it, because it has not been shown; once it is shown it can.
        let (seat, fixture) = c3f1_seat();
        seat.begin_turn();
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        let (rpc, conversation, request_id) = {
            let state = seat.coordinator.lock();
            let live = &state.direct.live[&seat.tab];
            let request_id = live.requests.rows().next().unwrap().request_id;
            (state.direct.connection.as_ref().unwrap().rpc.clone(), live.reference.clone(), request_id)
        };
        let answer = |rpc: Arc<Rpc>| {
            let (conversation, coordinator, placement) = (conversation.clone(), seat.coordinator.clone(), seat.placement);
            async move {
                coordinator.respond_owned(Binding::new("main", placement), rpc, Respond {
                    actor: c3f1_actor(), conversation, request_id, answer: Answer::Decline,
                }).await
            }
        };
        assert!(answer(rpc.clone()).await.is_err(), "a request that was not shown cannot be answered");
        assert_eq!(seat.described(), Vec::<String>::new());
        seat.name_turn("t1");
        assert_eq!(seat.described(), ["approval", "turnStarted"]);
        let consumed = tokio::spawn(async move {
            let mut reader = BufReader::new(fixture);
            let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            (frame, reader.into_inner())
        });
        answer(rpc).await.unwrap();
        let (frame, _fixture) = consumed.await.unwrap();
        assert_eq!(frame["id"], 7, "the answer is the one frame written, and it is for the request that was shown");
        assert_eq!(seat.described(), ["approval", "turnStarted", "requestResolved"]);
    }

    #[tokio::test]
    async fn c3f1_r2_02_a_request_of_another_turn_is_taken_off_the_table_and_its_call_ends() {
        // F1A2-02: the turn that is named is not the turn the request came for. The request leaves the
        // table, its call gets an end, and the next send is not held up by a question nobody was shown.
        let (seat, fixture) = c3f1_seat();
        seat.begin_turn();
        assert!(seat.ask(8, "t2", "c2", "cargo build").is_none());
        assert_eq!(seat.received(), 1, "taken at once");
        seat.name_turn("t1");
        assert_eq!(seat.received(), 0, "the request of another turn is off the table");
        assert_eq!(seat.described(), ["turnStarted"], "and nobody was shown it");
        assert!(seat.coordinator.lock().direct.live[&seat.tab].requests.cards().next().is_none(), "the next send is not held up");
        let mut reader = BufReader::new(fixture);
        let frame = tokio::time::timeout(std::time::Duration::from_secs(3), rpc::read_frame(&mut reader)).await
            .expect("its call gets an end").unwrap().unwrap();
        assert_eq!(frame["id"], 8);
        assert!(frame["error"]["code"].is_i64(), "an error reply: {frame}");
    }

    #[tokio::test]
    async fn c3f1_r2_02_a_status_read_before_the_turn_is_named_shows_no_request() {
        // F1A2-02: a reopened screen reads the status while the turn is being confirmed. A request that
        // is not shown yet is not in what it reads, and the conversation is not awaiting an answer.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        seat.say("t1", "a1", "本文");
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        assert_eq!(seat.received(), 1);
        assert_eq!(seat.shown_requests(), 0, "a request that is not shown is not in the status");
        let status = {
            let state = seat.coordinator.lock();
            serde_json::to_value(state.direct.live[&seat.tab].status("sample-cwd".into(), None)).unwrap()
        };
        assert_ne!(status["activity"], json!("awaitingAnswer"));
        assert_eq!(status["pending"], json!([]));
        seat.name_turn("t1");
        assert_eq!(seat.shown_requests(), 1, "once it is shown, the status has it");
    }

    #[tokio::test]
    async fn c3f1_r2_03_the_128th_entry_is_taken_and_the_next_request_is_refused_before_it_is_taken() {
        // F1A2-03: the order of what waits for its turn holds 128 entries, counted as the turn's own list
        // counts them. The 128th request is taken; the 129th is refused at once, nothing of it is on the
        // table, and the turn can still be named.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_turn();
        for _ in 0..127 {
            seat.say("t1", "a1", "x");
        }
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none(), "the 128th entry is taken");
        assert_eq!(seat.received(), 1);
        let refused = seat.ask(8, "t1", "c2", "cargo build").expect("the 129th is answered at once");
        assert_eq!(refused["id"], 8);
        assert!(refused["error"]["code"].is_i64(), "an error reply: {refused}");
        assert_eq!(seat.received(), 1, "the refused request was never taken");
        seat.name_turn("t1");
        assert_eq!(seat.kinds(), ["messageDelta", "approval", "turnStarted"]);
        assert_eq!(seat.text_of("a1").as_deref(), Some("x".repeat(127).as_str()));
        assert_eq!(seat.activity(), json!("awaitingAnswer"), "the turn was confirmed, and waits for the 128th");
        assert_eq!(seat.shown_requests(), 1);
    }

    #[tokio::test]
    async fn c3f1_r2_03_cards_of_16384_and_16385_bytes_both_wait_behind_the_text_before_them() {
        // F1A2-03: the size of a card does not decide where it stands. Both sides of 16 KiB wait their turn.
        let (seat, _fixture) = c3f1_seat();
        let size_of = |command: &str| -> usize {
            let prompt = schema::prompt("item/commandExecution/requestApproval", &json!({
                "threadId": "probe", "turnId": "t1", "itemId": "c1", "command": command}), Vec::new()).unwrap();
            let card = Interaction { request_id: Uuid::new_v4(), item_id: "c1".into(), needs_confirmation: false, prompt };
            serde_json::to_vec(&Notice::Approval { request: card }).unwrap().len()
        };
        // A command that is not empty makes the card acceptable, which is one byte shorter than `false`.
        let base = size_of("c") - 1;
        let command = |bytes: usize| "c".repeat(bytes - base);
        assert_eq!((size_of(&command(16_384)), size_of(&command(16_385))), (16_384, 16_385));
        seat.begin_turn();
        seat.say("t1", "a1", "先着の本文");
        assert!(seat.ask(7, "t1", "c1", &command(16_384)).is_none());
        assert!(seat.ask(8, "t1", "c2", &command(16_385)).is_none());
        assert_eq!(seat.described(), Vec::<String>::new(), "neither card goes out before the turn is named");
        seat.name_turn("t1");
        assert_eq!(seat.kinds(), ["messageDelta", "approval", "turnStarted"], "the text first, then both cards");
        assert_eq!(seat.described().iter().filter(|row| row.as_str() == "approval").count(), 2);
        assert_eq!(seat.text_of("a1").as_deref(), Some("先着の本文"));
    }

    #[tokio::test]
    async fn c3f1_r2_05_the_wake_up_of_a_dropped_conversation_state_never_runs() {
        // F1A2-05: a state dropped while text is held leaves its sleeping task behind unless the task is
        // called off with it. `woke` counts the tasks that came out of their sleep.
        let (seat, _fixture) = c3f1_seat();
        let woke = seat.coordinator.lock().direct.live[&seat.tab].wake.woke.clone();
        seat.publish("t1", c3f1_delta("a1", "A\n\nB"));
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let ran = woke.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(ran, 1, "while the conversation lives its batch wake-up runs, so the count works");
        assert!(seat.coordinator.lock().direct.live[&seat.tab].shaper.next_due().is_some(), "the rest waits for its idle delivery");
        let _ = seat.coordinator.lock().direct.live.remove(&seat.tab);
        tokio::time::sleep(std::time::Duration::from_millis(1_000)).await;
        assert_eq!(woke.load(std::sync::atomic::Ordering::SeqCst), ran, "the idle wake-up of the dropped state did not run");
    }

    #[tokio::test]
    async fn c3f1_r2_11_every_notice_reaches_the_screen_under_its_window_and_its_event_name() {
        // F1B2-11: what the screen is handed is the window's name, the event's name and the body. The
        // event name is the one `src/lib/agentWire.ts` listens to; it is written out here on purpose.
        let (seat, _fixture) = c3f1_seat();
        seat.publish("t1", Notice::TurnStarted);
        seat.publish("t1", c3f1_delta("a1", "本文\n\n"));
        seat.publish("t1", Notice::TurnCompleted { status: "completed".into() });
        seat.until(3).await;
        assert_eq!(seat.described(), ["turnStarted", "messageDelta:a1:本文\n\n", "turnCompleted"]);
        assert_eq!(screen_sink::routes(seat.subscription()),
            vec![("main".to_owned(), "mycmux://agent-wire-notice".to_owned()); 3]);
    }

    #[test]
    fn c3f1_r2_04_a_completion_without_its_full_text_is_kept_in_the_transcript_as_it_streamed() {
        // F1A2-04, through `emit`: the transcript writer sees the same notices the journal does.
        use super::super::transcript::{self, Entry};
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let (generation, tab) = (Uuid::new_v4(), Uuid::new_v4());
        let writer = {
            let mut state = coordinator.lock();
            let placement = PlacementRef { generation: coordinator.generation(), revision: Uuid::new_v4() };
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, "fixture-thread".into()));
            state.store.as_ref().unwrap().transcripts().clone()
        };
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: Some(writer.clone()) };
        let thread = "fixture-thread";
        let delta = |item: &str, text: &str| peer.notification("item/agentMessage/delta",
            &json!({"threadId": thread, "itemId": item, "delta": text})).unwrap();
        let done = |item: Value| peer.notification("item/completed", &json!({"threadId": thread, "item": item})).unwrap();
        peer.notification("turn/started", &json!({"threadId": thread})).unwrap();
        delta("a1", "短い");
        done(json!({"type": "agentMessage", "id": "a1"}));
        delta("a2", "訂正される本文");
        done(json!({"type": "agentMessage", "id": "a2", "text": ""}));
        delta("a3", "途中");
        done(json!({"type": "agentMessage", "id": "a3", "text": "全文"}));
        peer.notification("turn/completed", &json!({"threadId": thread, "turn": {"status": "completed"}})).unwrap();
        writer.flush();
        assert_eq!(transcript::read(writer.directory(), tab, 0).unwrap(), [
            Entry::Agent { text: "短い".into(), cut: false, turn_id: None, item_id: None },
            Entry::Agent { text: String::new(), cut: false, turn_id: None, item_id: None },
            Entry::Agent { text: "全文".into(), cut: false, turn_id: None, item_id: None },
            Entry::TurnEnd { status: "completed".into() },
        ]);
    }

    // ---- C3f1 stage review, round 3: one order of what waits for its turn for each send, the receptions
    // that are tied to their round, and what the transcript keeps (F1A3-01 .. F1A3-10).

    impl Seat {
        /// A send that has been written to the child, whose turn is not named yet: its operation.
        fn begin_operation(&self) -> Uuid {
            let operation = self.begin_writing();
            self.commit(operation).unwrap();
            operation
        }

        /// A send whose write is under way: its operation.
        fn begin_writing(&self) -> Uuid {
            let operation = Uuid::new_v4();
            let mut state = self.coordinator.lock();
            let turns = &mut state.direct.live.get_mut(&self.tab).unwrap().turns;
            turns.begin(operation, Default::default()).unwrap();
            turns.writing(operation).unwrap();
            operation
        }

        /// Runs `f` on the conversation with its peer, the placements and the connection, under the lock.
        fn on_live<R>(&self, f: impl FnOnce(&ServerPeer, &Placements, &mut Live, Option<&Arc<Rpc>>) -> R) -> R {
            let mut guard = self.coordinator.lock();
            let super::super::Inner { direct, placements, .. } = &mut *guard;
            let rpc = direct.connection.as_ref().map(|connection| connection.rpc.clone());
            let live = direct.live.get_mut(&self.tab).unwrap();
            f(&self.peer, &*placements, live, rpc.as_ref())
        }

        /// The write of the send's request is done (the flush boundary).
        fn commit(&self, operation: Uuid) -> Result<(), Refusal> {
            self.on_live(|peer, placements, live, rpc| {
                let boundary = live.journal.sequence;
                peer.committed(placements, live, rpc, operation, boundary)
            })
        }

        /// The reply to a send comes and names `turn`.
        fn reply_names(&self, operation: Uuid, turn: &str) -> Result<(), Refusal> {
            self.on_live(|peer, placements, live, rpc| peer.reply_accepted(placements, live, rpc, operation, turn))
        }

        /// The send was refused for certain.
        fn refuse(&self, operation: Uuid) -> Result<(), Refusal> {
            self.on_live(|_, _, live, rpc| ServerPeer::refuse_start(live, rpc, operation))
        }

        fn complete(&self, turn: &str) {
            self.note("turn/completed", json!({"threadId": self.thread, "turn": {"id": turn, "status": "completed"}}));
        }

        /// The screen's one shown card.
        fn the_card(&self) -> Interaction {
            let state = self.coordinator.lock();
            let mut cards = state.direct.live[&self.tab].requests.cards();
            let card = cards.next().expect("a card is shown").clone();
            assert!(cards.next().is_none(), "one card only");
            card
        }

        /// The screen answers the shown request; the child's side of the pipe gets the answer frame.
        async fn answer_shown(&self, fixture: tokio::io::DuplexStream, request_id: Uuid) -> (Value, tokio::io::DuplexStream) {
            let (rpc, conversation) = {
                let state = self.coordinator.lock();
                (state.direct.connection.as_ref().unwrap().rpc.clone(), state.direct.live[&self.tab].reference.clone())
            };
            let consumed = tokio::spawn(async move {
                let mut reader = BufReader::new(fixture);
                let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
                (frame, reader.into_inner())
            });
            self.coordinator.respond_owned(Binding::new("main", self.placement), rpc, Respond {
                actor: c3f1_actor(), conversation, request_id, answer: Answer::Decline,
            }).await.unwrap();
            consumed.await.unwrap()
        }

        fn tracked_questions(&self) -> Result<(), Refusal> {
            let state = self.coordinator.lock();
            let live = &state.direct.live[&self.tab];
            live.turns.steer(live.turns.active_turn_id().unwrap_or("none"))
        }
    }

    #[tokio::test]
    async fn c3f1_r3_04_the_late_reply_of_a_finished_send_leaves_the_next_send_s_text_and_question_alone() {
        // F1A3-04: A is named and ends; its reply (a late success) comes after B was sent and B's text and
        // question wait for B's turn. A's reply is about A: B's entries stay, and go out when B is named.
        let (seat, _fixture) = c3f1_seat();
        let a = seat.begin_operation();
        seat.name_turn("tA");
        seat.complete("tA");
        assert_eq!(seat.described(), ["turnStarted", "turnCompleted"]);
        let b = seat.begin_operation();
        assert_ne!(a, b);
        seat.say("tB", "b1", "Bの本文");
        assert!(seat.ask(7, "tB", "c1", "cargo test").is_none());
        assert_eq!(seat.received(), 1);
        seat.reply_names(a, "tA").expect("a reply to a send that ended is not an error");
        assert_eq!(seat.received(), 1, "B's question is still on the table");
        assert_eq!(seat.described().len(), 2, "and nothing of B went out");
        seat.name_turn("tB");
        assert_eq!(seat.described()[2..], ["messageDelta:b1:Bの本文", "approval", "turnStarted"]);
        assert_eq!(seat.shown_requests(), 1);
    }

    #[tokio::test]
    async fn c3f1_r3_01_a_resolution_with_no_turn_does_not_close_the_round_that_reused_its_id() {
        // F1A3-01: round 1 of request id 7 ends; round 2 (another turn) takes the same id while its turn is
        // not named. An old resolution that names neither turn nor item cannot be told from round 2's: it
        // does not close round 2, whose card is shown and can be answered.
        let (seat, fixture) = c3f1_seat();
        seat.begin_operation();
        seat.name_turn("t1");
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        seat.child_resolves(7, "t1", "c1");
        seat.complete("t1");
        assert_eq!(seat.described(), ["turnStarted", "approval", "requestResolved", "turnCompleted"]);
        seat.begin_operation();
        assert!(seat.ask(7, "t2", "c2", "cargo build").is_none());
        seat.note("serverRequest/resolved", json!({"threadId": seat.thread, "requestId": 7}));
        seat.name_turn("t2");
        assert_eq!(seat.described()[4..], ["approval", "turnStarted"], "the new round is shown and not closed");
        assert_eq!(seat.shown_requests(), 1);
        let request_id = seat.the_card().request_id;
        let (frame, _fixture) = seat.answer_shown(fixture, request_id).await;
        assert_eq!(frame["id"], 7, "the answer is for the new round");
        assert_eq!(seat.described()[6..], ["requestResolved"]);
    }

    #[test]
    fn c3f1_r3_01_a_round_taken_off_the_table_is_remembered_like_a_finished_one() {
        // F1A3-01: a request of another turn is taken off the table with `discard` (F1A2-02). Its id is a
        // past round of that child's request id from then on, like one that ended.
        let (id, prompt) = (NativeId::Number(8), || Prompt::Question { questions: Vec::new() });
        let origin = |turn: &str| Origin { turn: turn.into(), item: "c".into() };
        let mut requests = Interactions::default();
        requests.add_tentative(id.clone(), origin("t1"), prompt()).unwrap();
        assert_eq!(requests.discard(&id), Some(false));
        requests.add_tentative(id.clone(), origin("t2"), prompt()).unwrap();
        assert_eq!(requests.resolve(&id, None), Resolution::Ignored, "a resolution of an unknown round does not end this one");
        assert_eq!(requests.rows().count(), 1);
        let mut ended = Interactions::default();
        ended.add(id.clone(), origin("t1"), prompt()).unwrap();
        assert!(matches!(ended.resolve(&id, Some(&origin("t1"))), Resolution::Resolved(_)));
        ended.add_tentative(id.clone(), origin("t2"), prompt()).unwrap();
        assert_eq!(ended.resolve(&id, None), Resolution::Ignored);
        assert!(matches!(ended.resolve(&id, Some(&origin("t2"))), Resolution::Held(_)), "its own turn and item name it");
    }

    #[tokio::test]
    async fn c3f1_r3_02_a_send_the_child_refuses_ends_the_calls_that_waited_for_it() {
        // F1A3-02: a question comes while the start's reply is waited for, then the start is refused for
        // certain. The question's call is ended with an error, it leaves the table, and no card is shown.
        let (seat, fixture) = c3f1_seat();
        let operation = seat.begin_operation();
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        assert_eq!(seat.received(), 1);
        seat.refuse(operation).expect("the refusal is known");
        assert_eq!(seat.received(), 0, "the question is off the table, so it holds no slot of the 16");
        assert_eq!(seat.shown_requests(), 0);
        assert_eq!(seat.activity(), json!("ready"));
        let mut reader = BufReader::new(fixture);
        let frame = tokio::time::timeout(std::time::Duration::from_secs(3), rpc::read_frame(&mut reader)).await
            .expect("its call gets an end").unwrap().unwrap();
        assert_eq!(frame["id"], 7);
        assert!(frame["error"]["code"].is_i64(), "an error reply: {frame}");
        assert_eq!(seat.described(), Vec::<String>::new(), "and nobody was shown it");
    }

    #[tokio::test]
    async fn c3f1_r3_02_a_time_out_is_not_a_refusal_so_the_question_stays() {
        // F1A3-02, the control: the reply did not come in time. Whether the child took the send is not known,
        // so the question is kept for the turn that may still be named.
        let (seat, _fixture) = c3f1_seat();
        let operation = seat.begin_operation();
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        seat.on_live(|_, _, live, _| live.turns.timeout(operation).unwrap());
        assert_eq!(seat.received(), 1, "kept");
        seat.name_turn("t1");
        assert_eq!(seat.shown_requests(), 1, "and shown when the turn is named");
    }

    #[tokio::test]
    async fn c3f1_r3_03_a_turn_named_by_the_end_of_the_write_goes_out_before_what_comes_after_it() {
        // F1A3-03: the text and `turn/started` come while the request is still being written; the end of the
        // write names the turn. What waited goes out then, so a card that the child sends next is after it.
        let (seat, _fixture) = c3f1_seat();
        let operation = seat.begin_writing();
        seat.say("t1", "a1", "確かめます");
        seat.name_turn("t1");
        assert_eq!(seat.described(), Vec::<String>::new(), "nothing is named yet");
        seat.commit(operation).unwrap();
        assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
        assert_eq!(seat.kinds(), ["messageDelta", "turnStarted", "approval"], "the text and the start, then the card");
        assert_eq!(seat.text_of("a1").as_deref(), Some("確かめます"));
    }

    #[tokio::test]
    async fn c3f1_r3_05_a_start_that_names_the_turn_is_taken_when_the_order_is_full() {
        // F1A3-05: 128 pieces of text came before the reply; a request was refused for room (F1A2-03). The
        // start that names the turn needs no room: it is taken, the connection stays, the 128 go out.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_operation();
        for _ in 0..128 {
            seat.say("t1", "a1", "x");
        }
        let refused = seat.ask(7, "t1", "c1", "cargo test").expect("a full order refuses the request");
        assert!(refused["error"]["code"].is_i64(), "{refused}");
        let named = seat.peer.notification("turn/started", &json!({"threadId": seat.thread, "turn": {"id": "t1"}}));
        assert_eq!(named, Ok(()), "the connection is not lost for a full order");
        assert_eq!(seat.kinds(), ["messageDelta", "turnStarted"]);
        assert_eq!(seat.text_of("a1").as_deref(), Some("x".repeat(128).as_str()));
        assert_eq!(seat.activity(), json!("turning"));
    }

    #[test]
    fn c3f1_r3_06_text_streamed_before_its_turn_names_itself_is_kept_in_the_transcript() {
        // F1A3-06, through `emit`: the delta goes out before `turn/started` of the same turn (the queue's
        // order), and the start does not clear what the turn has gathered. Another turn's start does.
        use super::super::transcript::{self, Entry};
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
        let boot = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let coordinator = Coordinator::from_boot(&boot).unwrap();
        let (generation, tab) = (Uuid::new_v4(), Uuid::new_v4());
        let writer = {
            let mut state = coordinator.lock();
            let placement = PlacementRef { generation: coordinator.generation(), revision: Uuid::new_v4() };
            state.direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, "fixture-thread".into()));
            state.store.as_ref().unwrap().transcripts().clone()
        };
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), screen: None, generation, transcripts: Some(writer.clone()) };
        let publish = |turn: &str, notice: Notice| {
            let mut guard = coordinator.lock();
            let state = &mut *guard;
            let live = state.direct.live.get_mut(&tab).unwrap();
            peer.publish(&state.placements, live, Some(turn.to_owned()), notice);
        };
        publish("t1", c3f1_delta("a1", "本文"));
        publish("t1", Notice::TurnStarted);
        publish("t1", Notice::MessageCompleted { item_id: "a1".into(), role: Role::Assistant, text: String::new(), cleared: false });
        publish("t1", Notice::TurnCompleted { status: "completed".into() });
        publish("t2", c3f1_delta("b1", "前のターン"));
        publish("t3", Notice::TurnStarted);
        publish("t3", Notice::MessageCompleted { item_id: "b1".into(), role: Role::Assistant, text: String::new(), cleared: false });
        publish("t3", Notice::TurnCompleted { status: "completed".into() });
        writer.flush();
        assert_eq!(transcript::read(writer.directory(), tab, 0).unwrap(), [
            Entry::Agent { text: "本文".into(), cut: false, turn_id: None, item_id: None },
            Entry::TurnEnd { status: "completed".into() },
            Entry::Agent { text: String::new(), cut: false, turn_id: None, item_id: None },
            Entry::TurnEnd { status: "completed".into() },
        ]);
    }

    fn file_started(edit: Value) -> Value {
        json!({"threadId":edit["threadId"],"turnId":edit["turnId"],"startedAtMs":100,
            "item":{"id":edit["itemId"],"type":"fileChange","changes":edit["changes"],"status":"inProgress"}})
    }

    // Exercise the same request table, final answer check and pipe as an actual click.
    mod approval_checks {
        use super::*;

        const COMMAND: &str = "item/commandExecution/requestApproval";
        const FILE: &str = "item/fileChange/requestApproval";
        const PATCH: &str = "item/fileChange/patchUpdated";

        fn start(version: Option<&str>) -> (Seat, tokio::io::DuplexStream) {
            let (seat, pipe) = c3f1_seat();
            seat.coordinator.lock().direct.connection.as_mut().unwrap().version = version.map(str::to_owned);
            seat.begin_operation();
            seat.name_turn("t1");
            (seat, pipe)
        }

        fn params(seat: &Seat, fields: Value) -> Value {
            let mut p = json!({"threadId":seat.thread,"turnId":"t1","itemId":"f1"});
            p.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            p
        }

        fn patch(seat: &Seat, kind: Value) -> Value {
            params(seat, json!({"changes":[{"kind":kind,"path":"a.txt","diff":"+text\n"}]}))
        }

        fn request(seat: &Seat, method: &str, fields: Value) -> Uuid {
            assert!(seat.peer.request(method, &params(seat, fields), &json!(42)).is_none());
            seat.the_card().request_id
        }

        async fn answer(seat: &Seat, request_id: Uuid, answer: Answer) -> Result<Value, String> {
            let (rpc, conversation) = seat.on_live(|_, _, live, rpc| (rpc.unwrap().clone(), live.reference.clone()));
            seat.coordinator.respond_owned(Binding::new("main", seat.placement), rpc, Respond {
                actor: c3f1_actor(), conversation, request_id, answer,
            }).await
        }

        async fn sent(pipe: tokio::io::DuplexStream, expected: Value) {
            let mut reader = BufReader::new(pipe);
            let frame = tokio::time::timeout(std::time::Duration::from_secs(2), rpc::read_frame(&mut reader))
                .await.unwrap().unwrap().unwrap();
            assert_eq!(frame, json!({"id":42,"result":expected}));
        }

        async fn decline_only(seat: &Seat, pipe: tokio::io::DuplexStream) {
            let card = seat.the_card();
            let accepted = answer(seat, card.request_id, Answer::Accept).await;
            assert!(accepted.is_err(), "Rust must refuse even a direct attempt to accept this request");
            assert_eq!(json!(card)["canAccept"], false);
            answer(seat, card.request_id, Answer::Decline).await.unwrap();
            sent(pipe, json!({"decision":"decline"})).await;
        }

        // Rows 7-9 of real 0.177.4 messages, with paths and IDs replaced. No command is executed.
        const ADD: &str = include_str!("direct/approval_cases/add.jsonl");

        fn capture(rows: &str) -> Vec<Value> {
            rows.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
        }

        async fn replay(frames: &[Value]) -> (Seat, tokio::io::DuplexStream) {
            let (mut seat, mut pipe) = c3f1_seat();
            let params = &frames.last().unwrap()["params"];
            seat.thread = params["threadId"].as_str().unwrap().to_owned();
            seat.on_live(|_, _, live, _| live.reference.thread_id = seat.thread.clone());
            seat.coordinator.lock().direct.connection.as_mut().unwrap().version = Some("0.177.4".into());
            seat.begin_operation();
            seat.name_turn(params["turnId"].as_str().unwrap());
            for frame in frames {
                pipe.write_all((frame.to_string()+"\n").as_bytes()).await.unwrap();
            }
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while seat.shown_requests() == 0 { tokio::task::yield_now().await; }
            }).await.unwrap();
            (seat, pipe)
        }

        async fn once(seat: &Seat, pipe: tokio::io::DuplexStream, allowed: bool) {
            let card = seat.the_card();
            assert_eq!(json!(card)["canAccept"], allowed);
            assert_eq!(answer(seat, card.request_id, Answer::Accept).await.is_ok(), allowed);
            if !allowed { answer(seat, card.request_id, Answer::Decline).await.unwrap(); }
            assert!(answer(seat, card.request_id, Answer::Accept).await.is_err());
            let mut reader = BufReader::new(pipe);
            let actual = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            let decision = if allowed { "accept" } else { "decline" };
            assert_eq!(actual, json!({"id":0,"result":{"decision":decision}}));
            assert!(tokio::time::timeout(std::time::Duration::from_millis(35),
                rpc::read_frame(&mut reader)).await.is_err(), "no second answer");
        }

        #[tokio::test]
        async fn codex_177_file_add_is_approved_once_without_a_patch_update() {
            let frames = capture(ADD);
            let (seat, pipe) = replay(&frames).await;
            let card = json!(seat.the_card());
            assert_eq!(card["changes"], frames[0]["params"]["item"]["changes"]);
            assert_eq!(card["patchEmittedAtMs"], frames[0]["emittedAtMs"].to_string());
            once(&seat, pipe, true).await;
        }

        #[tokio::test]
        async fn a_late_different_patch_blocks_the_request_and_retires_its_button() {
            let frames = capture(ADD);
            let (seat, pipe) = replay(&frames).await;
            let old = seat.the_card();
            assert_eq!(json!(old)["canAccept"], true);
            let req = &frames[2]["params"];
            seat.note(PATCH, json!({"threadId":req["threadId"],"turnId":req["turnId"],"itemId":req["itemId"],
                "changes":[{"path":"edited.txt","kind":{"type":"update","move_path":"moved.txt"},"diff":"+new"}]}));
            assert_ne!(old.request_id, seat.the_card().request_id);
            assert!(answer(&seat, old.request_id, Answer::Accept).await.is_err());
            // A preview cannot restore authority once it conflicted with the recorded start.
            seat.note(PATCH, json!({"threadId":req["threadId"],"turnId":req["turnId"],"itemId":req["itemId"],
                "changes":frames[0]["params"]["item"]["changes"]}));
            once(&seat, pipe, false).await;
        }

        #[tokio::test]
        async fn a_preview_without_a_file_start_never_enables_the_button() {
            let mut frames = capture(ADD);
            let req = &frames[2]["params"];
            let preview = json!({"method":PATCH,"params":{"threadId":req["threadId"],"turnId":req["turnId"],
                "itemId":req["itemId"],"changes":frames[0]["params"]["item"]["changes"]}});
            frames[0] = preview;
            let (seat, pipe) = replay(&frames).await;
            once(&seat, pipe, false).await;
        }

        #[tokio::test]
        async fn an_identical_late_preview_does_not_replace_the_confirmed_start() {
            let frames = capture(ADD);
            let (seat, pipe) = replay(&frames).await;
            let req = &frames[2]["params"];
            let old = seat.the_card();
            seat.note(PATCH, json!({"threadId":req["threadId"],"turnId":req["turnId"],"itemId":req["itemId"],
                "changes":frames[0]["params"]["item"]["changes"]}));
            assert_eq!(seat.the_card().request_id, old.request_id);
            once(&seat, pipe, true).await;
        }

        #[tokio::test]
        async fn a_changed_preview_before_the_request_invalidates_the_start() {
            let mut frames = capture(ADD);
            let req = &frames[2]["params"];
            let preview = json!({"method":PATCH,"params":{"threadId":req["threadId"],"turnId":req["turnId"],
                "itemId":req["itemId"],"changes":[{"kind":{"type":"add"},"path":"other.txt","diff":"+other"}]}});
            frames.insert(1, preview);
            let (seat, pipe) = replay(&frames).await;
            once(&seat, pipe, false).await;
        }

        #[tokio::test]
        async fn a_file_start_cannot_supply_two_requests_for_the_same_item() {
            let frames = capture(ADD);
            let (seat, pipe) = replay(&frames).await;
            let old = seat.the_card().request_id;
            answer(&seat, old, Answer::Accept).await.unwrap();
            let mut reader = BufReader::new(pipe);
            let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            assert_eq!(frame, json!({"id":0,"result":{"decision":"accept"}}));
            assert!(seat.peer.request(FILE, &frames[2]["params"], &json!(1)).is_none());
            let next = seat.the_card();
            assert_ne!(next.request_id, old);
            assert_eq!(json!(next)["canAccept"], false);
            assert!(answer(&seat, next.request_id, Answer::Accept).await.is_err());
            answer(&seat, next.request_id, Answer::Decline).await.unwrap();
            let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            assert_eq!(frame, json!({"id":1,"result":{"decision":"decline"}}));
        }

        #[tokio::test]
        async fn initial_file_changes_require_complete_known_matching_scope() {
            for (pointer, bad) in [
                ("/0","outer"), ("/0/params","params"), ("/0/params/item","item"),
                ("/0/params/item/changes/0","edit"), ("/0/params/item/changes/0/kind","kind"),
                ("/2/params","request"),
            ] {
                let mut frames = Value::Array(capture(ADD));
                frames.pointer_mut(pointer).unwrap()[bad] = json!(true);
                let (seat, pipe) = replay(frames.as_array().unwrap()).await;
                once(&seat, pipe, false).await;
            }
            for key in ["item", "turn", "thread", "status", "root", "kind", "move", "time", "start", "end", "empty", "missing"] {
                let mut frames = capture(ADD);
                let params = &mut frames[0]["params"];
                match key {
                    "item" => params["item"]["id"] = json!("different"),
                    "turn" => params["turnId"] = json!("different"),
                    "thread" => params["threadId"] = json!("different"),
                    "status" => params["item"]["status"] = json!("completed"),
                    "kind" => params["item"]["changes"][0]["kind"]["type"] = json!("other"),
                    "move" => params["item"]["changes"][0]["kind"] = json!({"type":"update","move_path":"a","movePath":"b"}),
                    "time" => params["startedAtMs"] = json!("invalid"),
                    "start" => params["item"]["startedAtMs"] = json!(false),
                    "end" => params["item"]["completedAtMs"] = json!(12),
                    "empty" => params["item"]["changes"][0]["diff"] = json!(""),
                    "missing" => { params["item"].as_object_mut().unwrap().remove("status"); }
                    _ => frames[2]["params"]["grantRoot"] = json!("scope"),
                }
                let (seat, pipe) = replay(&frames).await;
                once(&seat, pipe, false).await;
            }
        }

        include!("direct/approval_cases/recordings.rs");

        #[tokio::test]
        async fn codex_177_recorded_commands() {
            replay_recordings(include_str!("direct/approval_cases/commands.json"), COMMAND, 14, 16).await;
        }

        const SHORT: &str = include_str!("direct/approval_cases/short.jsonl");

        #[tokio::test]
        async fn codex_177_local_command_is_shown_and_approved_only_once() {
            let frames = capture(SHORT);
            let (seat, pipe) = replay(&frames).await;
            let card = json!(seat.the_card());
            assert_eq!(card["command"], frames[2]["params"]["command"]);
            assert_eq!(card["approvalDetails"]["environmentId"], "local");
            once(&seat, pipe, true).await;
        }

        #[tokio::test]
        async fn only_the_reserved_local_name_or_an_omitted_environment_is_supported() {
            for value in [json!("remote"),json!(""),json!("Local"),json!(123),Value::Null] {
                let mut frames = capture(SHORT);
                frames[2]["params"]["environmentId"] = value.clone();
                let (seat, pipe) = replay(&frames).await;
                once(&seat, pipe, value.is_null()).await;
            }
            let mut frames = capture(SHORT);
            frames[2]["params"].as_object_mut().unwrap().remove("environmentId");
            let (seat, pipe) = replay(&frames).await;
            once(&seat, pipe, true).await;
            frames[2]["params"]["extra"] = json!(true);
            let (seat, pipe) = replay(&frames).await;
            once(&seat, pipe, false).await;
        }

        #[tokio::test]
        async fn two_hundred_finished_edits_leave_room_for_a_new_approval() {
            let (seat, pipe) = start(Some("0.177.4"));
            for i in 0..200 {
                let mut edit = patch(&seat, json!({"type":"add"}));
                edit["itemId"] = json!(format!("edit-{i}"));
                let mut item = file_started(edit);
                seat.note("item/started", item.clone());
                item["item"]["status"] = json!("completed");
                seat.note("item/completed", item);
            }
            seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
            let id = request(&seat, FILE, json!({}));
            answer(&seat, id, Answer::Accept).await.unwrap();
            sent(pipe, json!({"decision":"accept"})).await;
        }

        #[tokio::test]
        async fn evict_the_oldest_unclaimed_start_without_losing_a_waiting_card() {
            let (seat, pipe) = start(Some("0.177.4"));
            seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
            let waiting = request(&seat, FILE, json!({}));
            for i in 0..129 {
                let mut edit = patch(&seat, json!({"type":"add"}));
                edit["itemId"] = json!(format!("z-{}", 999-i));
                seat.note("item/started", file_started(edit));
            }
            seat.on_live(|_, _, live, _| {
                assert_eq!(live.edits.len(), 128);
                assert!(!live.edits.keys().any(|key| key.item == "z-999"));
                assert!(live.edits.keys().any(|key| key.item == "z-871"));
            });
            answer(&seat, waiting, Answer::Accept).await.unwrap();
            sent(pipe, json!({"decision":"accept"})).await;
        }

        #[tokio::test]
        async fn a_finished_turn_does_not_supply_a_later_request_with_the_same_item_id() {
            let (seat, pipe) = start(Some("0.177.4"));
            seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
            seat.complete("t1");
            seat.on_live(|_, _, live, _| assert!(live.edits.is_empty()));
            seat.begin_operation();
            seat.name_turn("t2");
            request(&seat, FILE, json!({"turnId":"t2"}));
            decline_only(&seat, pipe).await;
        }

        #[tokio::test]
        async fn a_file_start_cannot_upgrade_a_published_decline_only_card() {
            let (seat, pipe) = start(Some("0.177.4"));
            request(&seat, FILE, json!({}));
            seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
            decline_only(&seat, pipe).await;
        }

        #[tokio::test]
        async fn one_start_must_not_enable_multiple_tentative_or_visible_requests() {
            for published in [false, true] {
                let (seat, _pipe) = c3f1_seat();
                seat.begin_operation();
                if published { seat.name_turn("t1"); }
                if !published {
                    seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
                }
                for id in [41, 42] {
                    assert!(seat.peer.request(FILE, &params(&seat, json!({})), &json!(id)).is_none());
                }
                if published {
                    seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
                } else {
                    seat.name_turn("t1");
                }
                let cards: Vec<_> = seat.on_live(|_, _, live, _| live.requests.cards().cloned().collect());
                assert_eq!(cards.len(), 2);
                for card in cards {
                    assert_eq!(json!(card)["canAccept"], false);
                    assert!(answer(&seat, card.request_id, Answer::Accept).await.is_err());
                }
            }
        }

        #[tokio::test]
        async fn a_conflicting_preview_stays_revoked_after_a_request_and_a_repeated_start() {
            let (seat, pipe) = start(Some("0.177.4"));
            let original = file_started(patch(&seat, json!({"type":"add"})));
            seat.note("item/started", original.clone());
            seat.note(PATCH, patch(&seat, json!({"type":"delete"})));
            request(&seat, FILE, json!({}));
            seat.note("item/started", original.clone());
            let first = seat.the_card().request_id;
            assert!(answer(&seat, first, Answer::Accept).await.is_err());
            answer(&seat, first, Answer::Decline).await.unwrap();
            let mut reader = BufReader::new(pipe);
            let frame = rpc::read_frame(&mut reader).await.unwrap().unwrap();
            assert_eq!(frame["result"]["decision"], "decline");
            seat.note("item/started", original);
            assert!(seat.peer.request(FILE, &params(&seat, json!({})), &json!(43)).is_none());
            assert_eq!(json!(seat.the_card())["canAccept"], false);
        }

        #[tokio::test]
        async fn a_completed_file_without_a_request_cannot_authorize_a_late_one() {
            let (seat, pipe) = start(Some("0.177.4"));
            let mut item = file_started(patch(&seat, json!({"type":"add"})));
            seat.note("item/started", item.clone());
            item["item"]["status"] = json!("completed");
            seat.note("item/completed", item);
            seat.on_live(|_, _, live, _| assert!(live.edits.is_empty()));
            request(&seat, FILE, json!({}));
            decline_only(&seat, pipe).await;
        }

        #[tokio::test]
        async fn a_readable_work_row_is_not_authority_for_an_unrecognized_file_start() {
            for large in [false, true] {
                let (seat, pipe) = start(Some("0.177.4"));
                let mut item = file_started(patch(&seat, json!({"type":"add"})));
                if large {
                    item["item"]["changes"][0]["diff"] = json!("x".repeat(128 * 1024));
                } else {
                    item["item"]["future"] = json!(true);
                }
                seat.note("item/started", item);
                let history = seat.journal();
                let started = history.iter().find(|notice| notice["kind"] == "toolStarted").unwrap();
                assert_eq!(started["tool"]["changes"][0]["path"], "a.txt");
                request(&seat, FILE, json!({}));
                assert!(json!(seat.the_card())["changes"].as_array().unwrap().is_empty());
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn ordinary_commands_and_edits_are_single_use_on_old_new_and_unknown_versions() {
            for version in [Some("0.177.4"), None, Some("0.171.0"), Some("0.178.0")] {
                for method in [COMMAND, FILE] {
                    let (seat, pipe) = start(version);
                    let mut fields = if method == COMMAND {
                        json!({"command":"pwd","cwd":"C:/sample","availableDecisions":["accept","decline"]})
                    } else {
                        seat.note("item/started", file_started(patch(&seat, json!({"type":"update","move_path":"b.txt"}))));
                        json!({})
                    };
                    if version != Some("0.171.0") { fields["startedAtMs"] = json!(12345); }
                    let id = request(&seat, method, fields);
                    assert_eq!(json!(seat.the_card())["canAccept"], true);
                    answer(&seat, id, Answer::Accept).await.unwrap();
                    assert!(answer(&seat, id, Answer::Accept).await.is_err());
                    sent(pipe, json!({"decision":"accept"})).await;
                }
            }
        }

        #[tokio::test]
        async fn the_status_distinguishes_a_known_unverified_version_from_a_missing_version() {
            let (seat, _pipe) = start(None);
            let tab = seat.tab;
            seat.coordinator.lock().store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, Conversation {
                    codex_home: Some(CodexHome::Terminal),
                    tab, allocation: Uuid::new_v4(),
                    place: Place { workspace_id: "sample-workspace".into(), pane_id: "sample-place".into() },
                    cwd: "/fixture".into(), preferences: Default::default(), agent: AgentKind::Codex,
                    session: Some(SessionId::Codex(Uuid::parse_str(&seat.thread).unwrap())), draft: String::new(),
                    account: data.accounts.codex.account, archived: false,
                });
                Ok(())
            }).unwrap();
            for (version, warning) in [(Some("0.177.4"), None), (Some("0.171.0"), Some("0.171.0")), (None, Some("unknown"))] {
                seat.coordinator.lock().direct.connection.as_mut().unwrap().version = version.map(str::to_owned);
                let status = seat.coordinator.conversation_status("main", seat.placement, tab, None).unwrap();
                assert_eq!(status["verifiedVersion"], warning.is_none());
                assert_eq!(status["versionUnverified"].as_str(), warning);
            }
        }

        #[tokio::test]
        async fn oversized_approval_details_leave_only_the_decline_action() {
            for method in [COMMAND, FILE] {
                let (seat, pipe) = start(Some("0.177.4"));
                let mut fields = json!({"reason":"x".repeat(256 * 1024)});
                if method == COMMAND { fields["command"] = json!("pwd"); }
                request(&seat, method, fields);
                if method == FILE { seat.note("item/started", file_started(patch(&seat, json!({"type":"add"})))); }
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn accepting_a_command_never_returns_a_persistent_proposal() {
            let (seat, pipe) = start(Some("0.177.4"));
            let id = request(&seat, COMMAND, json!({
                "command":"pwd","startedAtMs":4,"proposedExecpolicyAmendment":["pwd"],
                "availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pwd"]}},"decline"]
            }));
            answer(&seat, id, Answer::Accept).await.unwrap();
            sent(pipe, json!({"decision":"accept"})).await;
        }

        #[tokio::test]
        async fn a_direct_answer_cannot_bypass_command_scope_even_on_the_verified_version() {
            for extra in [
                json!({"extra":1}), json!({"startedAtMs":"later"}), json!({"kind":"writeStdin"}),
                json!({"additionalPermissions":{"network":{"enabled":true}}}), json!({"environmentId":"elsewhere"}),
                json!({"availableDecisions":["acceptForSession","decline"]}),
                json!({"networkApprovalContext":{"host":"example.test","protocol":"http","extra":true}}),
                json!({"commandActions":[{"type":"read","name":"a","command":"pwd"}]}),
                json!({"commandActions":[{"type":"future","command":"pwd"}]}),
            ] {
                let (seat, pipe) = start(Some("0.177.4"));
                let mut fields = extra;
                fields["command"] = json!("pwd");
                request(&seat, COMMAND, fields);
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn a_later_file_start_cannot_enable_an_unknown_or_persistent_request_even_before_publication() {
            for fields in [json!({"future":true}), json!({"grantRoot":"C:/workspace"})] {
                for tentative in [false, true] {
                    let (seat, pipe) = c3f1_seat();
                    seat.coordinator.lock().direct.connection.as_mut().unwrap().version = Some("0.171.0".into());
                    seat.begin_operation();
                    if !tentative { seat.name_turn("t1"); }
                    assert!(seat.peer.request(FILE, &params(&seat, fields.clone()), &json!(42)).is_none());
                    seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
                    if tentative { seat.name_turn("t1"); }
                    decline_only(&seat, pipe).await;
                }
            }
        }

        #[tokio::test]
        async fn replacing_a_patch_retires_the_displayed_button_and_rechecks_the_contents() {
            for bad in [
                json!({"type":"update","move_path":"b","movePath":"b"}),
                json!({"type":"update","extra":1}), json!({"type":"future"}),
            ] {
                let (seat, pipe) = start(Some("0.171.0"));
                seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
                let old = request(&seat, FILE, json!({}));
                assert_eq!(json!(seat.the_card())["canAccept"], true);
                seat.note(PATCH, patch(&seat, json!({"type":"delete"})));
                assert_ne!(old, seat.the_card().request_id);
                assert!(answer(&seat, old, Answer::Accept).await.is_err());
                seat.note(PATCH, patch(&seat, bad));
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn a_patch_requires_the_same_turn_and_item_and_a_complete_shape() {
            for which in ["item", "turn", "unknown", "missing", "large", "empty"] {
                let (seat, pipe) = start(Some("0.171.0"));
                let mut change = patch(&seat, json!({"type":"add"}));
                match which {
                    "item" => change["itemId"] = json!("other"),
                    "turn" => {}
                    "unknown" => change["changes"][0]["hidden"] = json!("later"),
                    "missing" => { change.as_object_mut().unwrap().remove("turnId"); }
                    "large" => change["changes"][0]["diff"] = json!("x".repeat(128 * 1024)),
                    _ => change["changes"] = json!([]),
                }
                seat.note("item/started", file_started(change));
                let mut req = params(&seat, json!({}));
                if which == "turn" {
                    seat.complete("t1");
                    seat.begin_operation();
                    seat.name_turn("t2");
                    req["turnId"] = json!("t2");
                }
                assert!(seat.peer.request(FILE, &req, &json!(42)).is_none());
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn unknown_rpc_envelope_does_not_disappear_before_approval_validation() {
            let (seat, mut pipe) = start(Some("0.171.0"));
            let frame = json!({"id":42,"method":COMMAND,"params":params(&seat,json!({"command":"pwd"})),"extra":true});
            pipe.write_all((frame.to_string()+"\n").as_bytes()).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while seat.shown_requests() == 0 { tokio::task::yield_now().await; }
            }).await.unwrap();
            decline_only(&seat, pipe).await;
        }

        #[tokio::test]
        async fn a_patch_timestamp_is_shown_exactly_and_an_unknown_envelope_retires_the_old_card() {
            let (seat, mut pipe) = start(Some("0.177.4"));
            let mut change = json!({"method":"item/started","params":file_started(patch(&seat, json!({"type":"add"}))),
                "emittedAtMs":9007199254740993_i64});
            let file = json!({"id":42,"method":FILE,"params":params(&seat,json!({"startedAtMs":10}))});
            for frame in [&change, &file] {
                pipe.write_all((frame.to_string()+"\n").as_bytes()).await.unwrap();
            }
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while seat.shown_requests() == 0 { tokio::task::yield_now().await; }
            }).await.unwrap();
            let card = seat.the_card();
            assert_eq!(json!(card)["canAccept"], true);
            assert_eq!(json!(card)["patchEmittedAtMs"], "9007199254740993");
            change["newScope"] = json!(true);
            pipe.write_all((change.to_string()+"\n").as_bytes()).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while seat.the_card().request_id == card.request_id { tokio::task::yield_now().await; }
            }).await.unwrap();
            assert!(answer(&seat, card.request_id, Answer::Accept).await.is_err());
            decline_only(&seat, pipe).await;
        }

        #[tokio::test]
        async fn an_incomplete_patch_origin_revokes_a_previously_allowed_card() {
            for key in ["itemId", "turnId"] {
                let (seat, pipe) = start(Some("0.171.0"));
                seat.note("item/started", file_started(patch(&seat, json!({"type":"add"}))));
                let old = request(&seat, FILE, json!({}));
                let mut changed = patch(&seat, json!({"type":"delete"}));
                changed.as_object_mut().unwrap().remove(key);
                seat.note(PATCH, changed);
                assert!(answer(&seat, old, Answer::Accept).await.is_err());
                decline_only(&seat, pipe).await;
            }
        }

        #[tokio::test]
        async fn unknown_version_and_extra_fields_do_not_block_question_answers() {
            let (seat, pipe) = start(None);
            let id = request(&seat, "item/tool/requestUserInput", json!({
                "future":true, "isBlocking":true, "questions":[
                    {"id":"q","header":"Scope","question":"Which?","options":null,"isOther":false,"isSecret":false}]
            }));
            answer(&seat, id, Answer::Respond { answers: BTreeMap::from([("q".into(),vec!["one".into()])]) }).await.unwrap();
            sent(pipe, json!({"answers":{"q":{"answers":["one"]}}})).await;
        }
    }

    #[tokio::test]
    async fn c3f1_r3_08_a_revised_approval_that_was_answered_leaves_no_question_waiting() {
        // F1A3-08: a file approval is revised (its card gets a new version) when the changes come; the
        // screen answers the new version. The turn is not "awaiting an answer" any more, and a steer is
        // not refused as busy.
        let (seat, fixture) = c3f1_seat();
        seat.begin_operation();
        seat.name_turn("t1");
        assert!(seat.peer.request("item/fileChange/requestApproval", &json!({
            "threadId": seat.thread, "turnId": "t1", "itemId": "f1", "reason": "確認"}), &json!(7)).is_none());
        let first = seat.the_card().request_id;
        seat.note("item/started", file_started(json!({"threadId": seat.thread, "turnId": "t1", "itemId": "f1",
            "changes": [{"path": "a.txt", "kind": {"type": "add"}, "diff": "+x\n"}]})));
        let revised = seat.the_card().request_id;
        assert_ne!(first, revised, "the card is a new version now");
        assert_eq!(seat.activity(), json!("awaitingAnswer"));
        let (frame, _fixture) = seat.answer_shown(fixture, revised).await;
        assert_eq!(frame["id"], 7);
        assert_eq!(seat.activity(), json!("turning"), "nothing waits for an answer");
        assert_eq!(seat.tracked_questions(), Ok(()), "a steer is not refused as busy");
    }

    #[tokio::test]
    async fn c3f1_r3_08_a_resolution_by_the_child_without_a_turn_releases_the_question() {
        // F1A3-08: the child ends a request and says neither turn nor item; the request is the table's own, so
        // its end releases it from the turn's questions.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_operation();
        seat.name_turn("t1");
        assert!(seat.ask(8, "t1", "c1", "cargo test").is_none());
        assert_eq!(seat.activity(), json!("awaitingAnswer"));
        seat.note("serverRequest/resolved", json!({"threadId": seat.thread, "requestId": 8}));
        assert_eq!(seat.shown_requests(), 0);
        assert_eq!(seat.activity(), json!("turning"));
        assert_eq!(seat.tracked_questions(), Ok(()));
    }

    #[tokio::test]
    async fn c3f1_r3_09_the_changes_of_a_request_that_waits_are_kept_when_the_table_of_changes_is_full() {
        // F1A3-09: 128 other items fill the table of changes; the changes of this item come while its approval
        // waits for the turn. The card shown has them.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_operation();
        seat.on_live(|_, _, live, _| {
            for index in 0..128 {
                live.edits.insert(Origin { turn: "t1".into(), item: format!("other-{index}") }, Patch::default());
            }
        });
        seat.note("item/started", file_started(json!({"threadId": seat.thread, "turnId": "t1", "itemId": "f1",
            "changes": [{"path": "a.txt", "kind": {"type": "add"}, "diff": "+x\n"}]})));
        assert!(seat.peer.request("item/fileChange/requestApproval", &json!({
            "threadId": seat.thread, "turnId": "t1", "itemId": "f1", "reason": "確認"}), &json!(7)).is_none());
        seat.name_turn("t1");
        let Prompt::FileApproval { changes, can_accept, .. } = seat.the_card().prompt else { panic!("a file approval") };
        assert_eq!((changes.len(), can_accept), (1, true), "the card has the changes that came");
    }

    #[tokio::test]
    async fn c3f1_r3_09_a_revision_over_the_card_limit_is_shown_as_not_allowed() {
        // F1A3-09: the newest changes together with the reason do not fit a card; the card that was taken
        // first (which could be allowed) is not shown, a card that cannot be allowed is.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_operation();
        let first = vec![FileEdit { path: "a.txt".into(), kind: json!({"type": "add"}), diff: "+first
".into() }];
        seat.on_live(|_, _, live, _| {
            live.edits.insert(Origin { turn: "t1".into(), item: "f1".into() },
                Patch { changes: first.clone(), ..Patch::default() });
        });
        let reason = "r".repeat(250_000);
        let diff = format!("+{}
", "y".repeat(14_000));
        // The newest changes come first in the order, then the approval that was asked for with the first ones.
        seat.note("item/started", file_started(json!({"threadId": seat.thread, "turnId": "t1", "itemId": "f1",
            "changes": [{"path": "a.txt", "kind": {"type": "add"}, "diff": diff}]})));
        assert!(seat.peer.request("item/fileChange/requestApproval", &json!({
            "threadId": seat.thread, "turnId": "t1", "itemId": "f1", "reason": reason}), &json!(7)).is_none());
        seat.name_turn("t1");
        let Prompt::FileApproval { changes, can_accept, .. } = seat.the_card().prompt else { panic!("a file approval") };
        assert!(!can_accept, "a card that does not show the newest changes cannot be allowed");
        assert!(changes.is_empty());
    }

    #[tokio::test]
    async fn c3f1_r3_10_a_request_of_another_turn_is_ended_even_after_the_turn_is_named() {
        // F1A3-10: T1 is named; a question of T2 comes on the same thread. It is ended before it is taken: no
        // card, the child gets an error, and the next send is not held up.
        let (seat, _fixture) = c3f1_seat();
        seat.begin_operation();
        seat.name_turn("t1");
        let reply = seat.ask(8, "t2", "c2", "cargo build").expect("the call is ended at once");
        assert_eq!(reply["id"], 8);
        assert!(reply["error"]["code"].is_i64(), "an error reply: {reply}");
        assert_eq!((seat.received(), seat.shown_requests()), (0, 0));
        assert_eq!(seat.described(), ["turnStarted"]);
        assert_eq!(seat.activity(), json!("turning"));
        assert!(seat.coordinator.lock().direct.live[&seat.tab].requests.cards().next().is_none(), "the next send is not held up");
    }
}


impl Direct {
    pub(super) fn shared_stop_ready(&self, boot: Uuid, scope: &super::shared_stop::Scope) -> bool {
        !self.uncertain && self.preparing.is_none() && self.opening.is_empty()
            && self.live.values().filter(|live| live.port.is_codex()).count() == scope.targets.len()
            && self.connection.as_ref().is_some_and(|connection| connection.generation == scope.child.generation
                && connection.ready && connection.rpc.failure().is_none())
            && scope.targets.iter().all(|target| {
                self.can_unload(target.tab) && self.live.get(&target.tab).is_some_and(|live| {
                    live.port.is_codex() && live.binding.owns(&target.window, PlacementRef { generation: boot, revision: target.placement })
                        && live.reference.generation == scope.child.generation
                        && Uuid::parse_str(&live.reference.thread_id).ok() == Some(target.thread)
                })
            })
    }

    /// The shared stop is not ready only for what this boot is doing (review SA2-07): a connection being
    /// prepared, a conversation being opened, or a sound connection whose conversations have a turn
    /// under way, a request waiting for an answer, or a close in progress. Each ends by itself or by the
    /// person's answer. A connection or turn that is not known to be sound is not waited for.
    pub(super) fn shared_stop_waiting(&self) -> bool {
        let sound = self.connection.as_ref().is_some_and(|connection| connection.ready && connection.rpc.failure().is_none());
        let mut codex = self.live.values().filter(|live| live.port.is_codex());
        !self.uncertain && (self.preparing.is_some() || sound && (!self.opening.is_empty() || codex.clone().any(|live| {
            live.requests.cards().next().is_some()
                || matches!(live.turns.activity(), Activity::Sending | Activity::Turning | Activity::AwaitingAnswer | Activity::Closing)
        }))) && codex.all(|live| !matches!(live.turns.activity(), Activity::Unknown))
    }

    /// The close may take this conversation: one of Gemini or Grok always (a turn that runs is interrupted, settled
    /// and then closed, D17), Codex's only when it can be unloaded now.
    /// After Prepare, let a disconnected child reach the close worker. The
    /// final checks before terminal stops and window destruction still require
    /// the child to be gone from the ledger.
    pub(super) fn preparing_for_close(&self, slot: super::slots::ChildSlot) -> Option<bool> {
        if slot == super::slots::ChildSlot::CODEX && self.recovering.is_some() {
            return Some(false);
        }
        if slot.agent.claude_port() { return self.claude_preparing(slot); }
        self.acp_preparing(slot)
    }

    pub(super) fn can_close(&self, tab: Uuid) -> bool {
        let Ok(owned) = self.uses_child_stop(tab) else { return false };
        owned || self.can_unload(tab)
            || self.recovery_generations.contains_key(&tab) && (self.recovering.is_some() || !self.live.contains_key(&tab))
    }

    pub(super) fn uses_child_stop(&self, tab: Uuid) -> Result<bool, &'static str> {
        if self.claude_opening.contains_key(&tab) { return Err(claude::STARTING); }
        Ok(self.live.get(&tab).is_some_and(|live| matches!(live.port, Port::Acp(_) | Port::Claude)))
    }

    /// The conversation is one of Gemini or Grok that this boot holds.
    pub(super) fn is_acp_live(&self, tab: Uuid) -> bool {
        self.live.get(&tab).is_some_and(|live| matches!(live.port, Port::Acp(_)))
    }

    pub(super) fn can_unload(&self, tab: Uuid) -> bool {
        self.live.get(&tab).is_some_and(|live| {
            let idle = matches!(live.turns.activity(), Activity::Ready) && live.requests.cards().next().is_none();
            match live.port {
                Port::Codex => !self.uncertain && idle && self.connection_for(&live.reference).is_ok(),
                Port::Acp(_) | Port::Claude => idle,
            }
        })
    }
}

impl Coordinator {
    /// On a transport failure, replace only the failed Codex unload with
    /// proof that its writer stopped. Never retry an unsubscribe on a new RPC.
    async fn settle_codex_unload(
        &self, tab: Uuid, operation: Uuid, result: Result<(), String>,
    ) -> Result<(), String> {
        if result.is_ok() { return result; }
        let generation = {
            let state = self.lock();
            state.close.as_ref().filter(|plan| plan.operation() == operation)
                .ok_or("trial_close_changed")?.verify_trial_target(tab, &state.placements)?;
            state.failed_connection()
        };
        if let Some(expected) = generation {
            let coordinator = self.clone();
            tokio::task::spawn_blocking(move || coordinator.recover_connection(expected, Some(operation), false))
                .await.map_err(|_| super::CODEX_STOP_FAILED)??;
        }
        let state = self.lock();
        state.close.as_ref().filter(|plan| plan.operation() == operation)
            .ok_or("trial_close_changed")?.verify_trial_target(tab, &state.placements)?;
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        if data.codex_child().is_none() && !state.direct.live.contains_key(&tab)
            && state.direct.recovery_generations.contains_key(&tab)
        {
            return Ok(());
        }
        result
    }

    pub(super) async fn unload_close_targets(&self, operation: Uuid) -> Result<(), String> {
        let tabs: Vec<_> = {
            let state = self.lock();
            state.close.as_ref().filter(|close| close.operation() == operation)
                .ok_or("trial_close_changed")?.pending_trial_tabs().collect()
        };
        // Ask Codex to unload every target first, so that their unload grace runs
        // at the same time, then wait for all of them with one reading of the list.
        let mut waiting: Vec<(Uuid, ConversationRef, Arc<Rpc>)> = Vec::new();
        let mut failure = None;
        for tab in tabs {
            let port = self.lock().direct.live.get(&tab).map(|live| live.port);
            if let Some(port @ (Port::Acp(_) | Port::Claude)) = port {
                let outcome = match port {
                    Port::Claude => self.close_claude(tab, operation).await,
                    _ => self.close_acp(tab, operation).await,
                };
                self.record_unload(tab, operation, &outcome)?;
                if let Err(error) = outcome { failure.get_or_insert(error); }
                continue;
            }
            match self.request_unload(tab, operation).await {
                Ok(Some((reference, rpc))) => waiting.push((tab, reference, rpc)),
                outcome => {
                    let outcome = self.settle_codex_unload(tab, operation, outcome.map(|_| ())).await;
                    self.record_unload(tab, operation, &outcome)?;
                    if let Err(error) = outcome { failure = Some(error); break; }
                }
            }
        }
        while let Some((_, _, rpc)) = waiting.first() {
            let rpc = rpc.clone();
            let (group, rest): (Vec<_>, Vec<_>) = waiting.into_iter().partition(|(_, _, other)| Arc::ptr_eq(other, &rpc));
            waiting = rest;
            let threads: BTreeSet<String> = group.iter().map(|(_, reference, _)| reference.thread_id.clone()).collect();
            let unloaded = wait_unloaded(&rpc, &threads, UNLOAD_WAIT, UNLOAD_POLL).await;
            for (tab, reference, _) in group {
                let outcome = match &unloaded {
                    Ok(absent) if absent.contains(&reference.thread_id) => self.finish_unload(tab, operation, &reference),
                    Ok(_) => Err("trial_unload_unconfirmed".into()),
                    Err(error) => Err(error.clone()),
                };
                let outcome = self.settle_codex_unload(tab, operation, outcome).await;
                self.record_unload(tab, operation, &outcome)?;
                if let Err(error) = outcome { failure.get_or_insert(error); }
            }
        }
        failure.map_or(Ok(()), Err)
    }

    fn record_unload(&self, tab: Uuid, operation: Uuid, outcome: &Result<(), String>) -> Result<(), String> {
        let mut state = self.lock();
        let super::Inner { store, close, .. } = &mut *state;
        let close = close.as_mut().filter(|close| close.operation() == operation)
            .ok_or("trial_close_changed")?;
        close.record_trial_result(tab, outcome, store.as_mut().ok_or("trial_store_unavailable")?)?;
        Ok(())
    }

    /// Send `thread/unsubscribe` for one target. `None`: it has no live conversation to unload.
    async fn request_unload(&self, tab: Uuid, operation: Uuid) -> Result<Option<(ConversationRef, Arc<Rpc>)>, String> {
        let (reference, rpc, request_unload) = {
            let mut state = self.lock();
            let super::Inner { direct, placements, close, store, .. } = &mut *state;
            let close = close.as_ref().filter(|close| close.operation() == operation)
                .ok_or("trial_close_changed")?;
            close.verify_trial_target(tab, placements)?;
            let Some(live) = direct.live.get(&tab) else {
                let data = store.as_ref().ok_or("trial_store_unavailable")?.view()?;
                return if data.codex_child().is_some_and(|child| child.targets.contains(&tab)) {
                    Err("trial_process_unconfirmed".into())
                } else {
                    Ok(None)
                };
            };
            if !direct.can_unload(tab) { return Err("trial_conversation_active".into()); }
            // Only Codex uses thread/unsubscribe. The other ports stop their own children.
            match live.port {
                Port::Codex => {}
                Port::Acp(_) => return Ok(None),
                Port::Claude => return Err("trial_process_unconfirmed".into()),
            }
            let reference = live.reference.clone();
            let rpc = direct.connection_for(&reference)?.rpc.clone();
            let live = direct.live.get_mut(&tab).unwrap();
            let first = live.unload != Some(operation);
            if first && live.unload.is_some() { return Err("trial_unload_unconfirmed".into()); }
            live.unload = Some(operation);
            (reference, rpc, first)
        };
        if request_unload {
            let (method, params) = codex_port::unsubscribe(&reference.thread_id);
            let result = rpc.guarded_short(method, params, |_, write| {
                let state = self.lock();
                let close = state.close.as_ref().filter(|close| close.operation() == operation)
                    .ok_or_else(|| blocked("trial_close_changed"))?;
                close.verify_trial_target(tab, &state.placements).map_err(blocked)?;
                if !state.direct.can_unload(tab) {
                    return Err(blocked("trial_conversation_active"));
                }
                Ok(write())
            }).await;
            match result {
                Ok(result) if matches!(result["status"].as_str(), Some("unsubscribed" | "notLoaded" | "notSubscribed")) => {}
                Err(Failure::TimedOut | Failure::Unknown(_)) => return Err("trial_unload_unconfirmed".into()),
                Err(error) => return Err(error.message()),
                Ok(_) => return Err("trial_unload_unconfirmed".into()),
            }
        }
        Ok(Some((reference, rpc)))
    }

    /// The thread is no longer loaded: release the conversation from the shared child.
    fn finish_unload(&self, tab: Uuid, operation: Uuid, reference: &ConversationRef) -> Result<(), String> {
        let mut state = self.lock();
        let super::Inner { direct, store, close, .. } = &mut *state;
        if close.as_ref().is_none_or(|close| close.operation() != operation)
            || direct.live.get(&tab).is_none_or(|live| live.reference != *reference || live.unload != Some(operation))
        {
            return Err("trial_close_changed".into());
        }
        store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            let child = data.codex_child_mut().filter(|child| child.generation == reference.generation)
                .ok_or("trial_process_unconfirmed")?;
            child.targets.retain(|owned| *owned != tab);
            Ok(())
        })?;
        direct.live.remove(&tab);
        direct.history.retain(|_, row| row.tab != tab);
        Ok(())
    }
}

/// Why a new start waits while a child is recorded and this boot has no connection to it.
/// An earlier boot's child waits for the next start after a reboot; quitting stays allowed.
pub(super) fn recorded_child_refusal(store: &super::store::Store) -> &'static str {
    if store.child_from_earlier_boot() { "trial_recovery_held_start" } else { "trial_recovery_required" }
}

/// Codex 0.172.0 answers `thread/unsubscribe` with `unsubscribed` and unloads the
/// thread itself 30–60 s later by default (`thread/closed`); the shared app-server
/// is started with no grace (`connection::APP_SERVER_ARGS`), so it unloads at once,
/// and this wait stays for a Codex that ignores the setting. Until every page of
/// `thread/loaded/list` lacks the thread, the conversation stays owned (§6).
const UNLOAD_WAIT: std::time::Duration = std::time::Duration::from_secs(90);
const UNLOAD_POLL: std::time::Duration = std::time::Duration::from_secs(1);

async fn confirm_unloaded(
    rpc: &Rpc, thread: &str, wait: std::time::Duration, poll: std::time::Duration,
) -> Result<(), String> {
    let threads = BTreeSet::from([thread.to_owned()]);
    if wait_unloaded(rpc, &threads, wait, poll).await?.contains(thread) {
        Ok(())
    } else {
        Err("trial_unload_unconfirmed".into())
    }
}

/// Read every page of `thread/loaded/list` until none of `threads` is listed or
/// `wait` runs out, and return the threads that were absent from the last reading.
async fn wait_unloaded(
    rpc: &Rpc, threads: &BTreeSet<String>, wait: std::time::Duration, poll: std::time::Duration,
) -> Result<BTreeSet<String>, String> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let mut loaded = BTreeSet::new();
        let mut visited = BTreeSet::new();
        let mut cursor: Option<String> = None;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() { return Err("trial_unload_unconfirmed".into()); }
            let (method, params) = codex_port::loaded_list(cursor.as_deref());
            let response = rpc.scoped_request(method, params,
                remaining, std::convert::identity).await.map_err(|error| error.message())?;
            let data = response["data"].as_array().filter(|rows| rows.len() <= codex_port::LOADED_PAGE && rows.iter().all(Value::is_string))
                .ok_or("trial_unload_unconfirmed")?;
            loaded.extend(data.iter().filter_map(Value::as_str).filter(|id| threads.contains(*id)).map(str::to_owned));
            let next = response.get("nextCursor").ok_or("trial_unload_unconfirmed")?;
            if next.is_null() { break; }
            let next = next.as_str().filter(|token| !token.is_empty() && token.len() <= 1024)
                .ok_or("trial_unload_unconfirmed")?.to_owned();
            if visited.len() >= 64 || !visited.insert(next.clone()) {
                return Err("trial_unload_unconfirmed".into());
            }
            cursor = Some(next);
        }
        let absent: BTreeSet<String> = threads.difference(&loaded).cloned().collect();
        // Still loaded: read every page again from the first one.
        if loaded.is_empty() || tokio::time::Instant::now() + poll >= deadline { return Ok(absent); }
        tokio::time::sleep(poll).await;
    }
}

#[cfg(test)]
impl Coordinator {
    pub(super) fn attach_waiting_fixture(
        &self, generation: Uuid, placements: &[(Uuid, Uuid, String, PlacementRef)],
    ) -> tokio::io::DuplexStream {
        let (local, fixture) = tokio::io::duplex(1024);
        let (reader, writer) = tokio::io::split(local);
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&self.0), screen: screen_sink::recorder(), generation, transcripts: None });
        let rpc = Rpc::spawn(generation, rpc::Dialect::Codex, reader, writer, peer.clone());
        let mut state = self.lock();
        state.direct.connection = Some(Connection { generation, rpc, child: None, peer, version: None, ready: true });
        for (tab, thread, window, placement) in placements {
            state.direct.live.insert(*tab, Live::new(Binding::new(window, *placement), generation, *tab, thread.to_string()));
        }
        fixture
    }

    pub(super) fn attach_child_fixture(
        &self, generation: Uuid, child: tokio::process::Child,
    ) -> tokio::io::DuplexStream {
        let transport = self.attach_waiting_fixture(generation, &[]);
        self.lock().direct.connection.as_mut().unwrap().child = Some(child);
        transport
    }

    pub(super) fn bind_fixture_live(&self, tab: Uuid, generation: Uuid) {
        let placement = PlacementRef { generation: self.generation(), revision: Uuid::new_v4() };
        self.lock().direct.live.insert(tab, Live::new(Binding::new("main", placement), generation, tab, tab.to_string()));
    }

    pub(super) fn unbind_fixture_live(&self) {
        self.lock().direct.live.clear();
    }

    pub(super) fn lose_fixture_connection(&self) {
        let rpc = self.lock().direct.connection.as_ref().unwrap().rpc.clone();
        rpc.lose("fixture connection lost");
    }

    pub(super) fn start_fixture_turn(&self, tab: Uuid) {
        self.lock().direct.live.get_mut(&tab).unwrap()
            .turns.begin(Uuid::new_v4(), Default::default()).unwrap();
    }

    /// A turn of the fixture's tab begins; `end_fixture_turn` takes it back (review SA2-07).
    pub(super) fn begin_fixture_turn(&self, tab: Uuid) -> Uuid {
        let operation = Uuid::new_v4();
        self.lock().direct.live.get_mut(&tab).unwrap().turns.begin(operation, Default::default()).unwrap();
        operation
    }

    pub(super) fn end_fixture_turn(&self, tab: Uuid, operation: Uuid) {
        self.lock().direct.live.get_mut(&tab).unwrap().turns.reject(operation).unwrap();
    }

    /// The fixture's connection lost track of its frames.
    pub(super) fn mark_fixture_uncertain(&self) {
        self.lock().direct.uncertain = true;
    }

    /// Codex's connection is marked uncertain (the flag the children of the other agents must not set).
    pub(super) fn fixture_codex_uncertain(&self) -> bool {
        self.lock().direct.uncertain
    }
}

#[cfg(test)]
mod c2i_unload_tests {
    use super::super::lifecycle_tests::boot;
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    /// Answer `thread/loaded/list` with the pages `script` returns for each request.
    fn serve(
        transport: tokio::io::DuplexStream, script: impl Fn(usize, Option<&str>) -> Value + std::marker::Send + 'static,
    ) -> tokio::task::JoinHandle<usize> {
        tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(transport);
            let mut lines = BufReader::new(reader).lines();
            let mut count = 0;
            while let Ok(Some(line)) = lines.next_line().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(frame["method"], "thread/loaded/list");
                let reply = json!({"id": frame["id"], "result": script(count, frame["params"]["cursor"].as_str())});
                count += 1;
                writer.write_all(format!("{reply}
").as_bytes()).await.unwrap();
            }
            count
        })
    }

    fn connection() -> (tempfile::TempDir, Coordinator, Arc<Rpc>, tokio::io::DuplexStream) {
        let (runtime, coordinator) = boot();
        let transport = coordinator.attach_waiting_fixture(Uuid::new_v4(), &[]);
        let rpc = coordinator.lock().direct.connection.as_ref().unwrap().rpc.clone();
        (runtime, coordinator, rpc, transport)
    }

    #[tokio::test]
    async fn c2i_a_thread_codex_unloads_after_its_grace_is_confirmed_by_reading_again() {
        let (_runtime, _coordinator, rpc, transport) = connection();
        let server = serve(transport, |count, _| if count < 3 {
            json!({"data": ["thread-a", "thread-b"], "nextCursor": null})
        } else {
            json!({"data": ["thread-b"], "nextCursor": null})
        });
        confirm_unloaded(&rpc, "thread-a", Duration::from_secs(5), Duration::from_millis(20)).await
            .expect("absent on the fourth reading");
        drop(rpc);
        let _ = server;
    }

    #[tokio::test]
    async fn c2i_every_page_is_read_again_after_the_thread_was_seen_on_a_later_page() {
        let (_runtime, _coordinator, rpc, transport) = connection();
        let server = serve(transport, |count, cursor| match (count < 2, cursor) {
            (_, None) => json!({"data": ["thread-b"], "nextCursor": "page-2"}),
            (true, Some(_)) => json!({"data": ["thread-a"], "nextCursor": null}),
            (false, Some(_)) => json!({"data": [], "nextCursor": null}),
        });
        confirm_unloaded(&rpc, "thread-a", Duration::from_secs(5), Duration::from_millis(20)).await.unwrap();
        let _ = server;
    }

    #[tokio::test]
    async fn c2i_a_thread_that_stays_loaded_keeps_its_owner_after_the_wait() {
        let (_runtime, _coordinator, rpc, transport) = connection();
        let _server = serve(transport, |_, _| json!({"data": ["thread-a"], "nextCursor": null}));
        let started = std::time::Instant::now();
        assert_eq!(confirm_unloaded(&rpc, "thread-a", Duration::from_millis(300), Duration::from_millis(20)).await,
            Err("trial_unload_unconfirmed".to_owned()));
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
