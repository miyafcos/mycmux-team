use super::account_check::{self, Checked};
use super::codex_schema as schema;
use super::connection;
use super::interactions::{Interactions, NativeId, Origin, Resolution};
use super::ipc::{decimal, Document};
use super::journal::Journal;
use super::placement::{Place, PlacementRef, Placements};
use super::protocol::*;
use super::rollouts;
use super::rpc::{self, Failure, Peer, Rpc};
use super::store::{ChildIntent, Conversation, Phase, Store};
use super::turn::{Progress, Turns};
use super::{Coordinator, Runtime};
use crate::window_registry::WindowRegistry;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::task::Poll;
use tauri::{AppHandle, Emitter, Manager, Window};
use uuid::Uuid;

// C2I opened the native CLI for the trial: the shared app-server runs in the
// dedicated home, its account is compared with the default Codex account, and
// this boot stops the child it started (native_stop). OFF never reaches here.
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartRequest {
    actor: Actor,
    place: Place,
    existing_tab: Option<Uuid>,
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
    limit: Option<usize>,
}

struct Connection {
    generation: Uuid,
    rpc: Arc<Rpc>,
    child: Option<tokio::process::Child>,
    peer: Arc<ServerPeer>,
    version: Option<String>,
    ready: bool,
}

struct Binding {
    window: String,
    placement: PlacementRef,
}

struct Live {
    binding: Binding,
    reference: ConversationRef,
    journal: Journal,
    archive_floor: Option<u64>,
    turns: Turns,
    requests: Interactions,
    unload: Option<Uuid>,
    early_notices: Vec<(String, Notice)>,
    edits: BTreeMap<String, Vec<FileEdit>>,
}

type Discovery = (Vec<rollouts::Discovery>, Option<rollouts::History>);
struct HistoryLease {
    owner: Binding,
    tab: Uuid,
    allocation: Uuid,
    thread: Uuid,
    subscription: Uuid,
    live_after: u64,
    archive_messages: Option<(u64, Vec<super::protocol::SnapshotText>)>,
    discovery: Discovery,
}

#[derive(Default)]
pub(super) struct Direct {
    connection: Option<Connection>,
    opening: BTreeSet<Uuid>,
    live: BTreeMap<Uuid, Live>,
    history: BTreeMap<Uuid, HistoryLease>,
    uncertain: bool,
    /// One start is opening the shared child or comparing its account.
    preparing: bool,
    early: Vec<Incoming>,
}

struct Incoming {
    method: String,
    params: Value,
    id: Option<Value>,
}

impl Direct {
    pub(super) fn invalidate_history(&mut self) {
        self.history.clear();
    }

    pub(super) fn preparing(&self) -> bool { self.preparing }

    /// No conversation is bound to or opening on the shared child.
    pub(super) fn is_idle(&self) -> bool { self.live.is_empty() && self.opening.is_empty() }

    /// The shared connection lost its frames or never finished `initialize`.
    pub(super) fn is_broken(&self) -> bool {
        self.connection.as_ref().is_some_and(|connection| !connection.ready || connection.rpc.failure().is_some())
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
        self.history.retain(|_, lease| {
            placements.current(&lease.owner.window, lease.owner.placement)
                && data.conversations.get(&lease.tab).is_some_and(|record| {
                    !record.archived && Some(record.account) == data.visible_account() && record.allocation == lease.allocation
                        && record.thread == Some(lease.thread)
                        && placements.pane(&lease.owner.window, lease.owner.placement, &record.place).is_some()
                })
        });
    }

    fn defer(&mut self, method: &str, params: &Value, id: Option<Value>) -> Result<(), String> {
        if self.early.len() >= 128 || serde_json::to_vec(params).map_or(true, |row| row.len() > 16 * 1024) {
            self.uncertain = true;
            return Err("trial_early_frames_capacity".into());
        }
        self.early.push(Incoming { method: method.into(), params: params.clone(), id });
        Ok(())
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
            turns: Turns::default(),
            requests: Interactions::default(),
            unload: None,
            early_notices: vec![],
            edits: BTreeMap::new(),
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

    fn take_early(&mut self, expected_turn: &str) -> Vec<Notice> {
        std::mem::take(&mut self.early_notices).into_iter()
            .filter_map(|(turn, notice)| (turn == expected_turn).then_some(notice)).collect()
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
    if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain
        || !state.placements.current(&owner.window, owner.placement)
    {
        return Err(Failure::NotSent("trial_lifecycle_busy".into()));
    }
    let row = state.direct.live.get(&reference.tab_id).filter(|row|
        &row.reference == reference && row.binding.owns(&owner.window, owner.placement))
        .ok_or_else(|| Failure::NotSent("trial_conversation_reference_stale".into()))?;
    state.direct.connection_for(&row.reference).map(|_| ()).map_err(|error| Failure::NotSent(error.into()))
}

fn blocked(error: impl std::fmt::Debug) -> Failure {
    Failure::NotSent(format!("trial_operation_blocked: {error:?}"))
}

impl Coordinator {
    pub(super) fn project_tabs(&self, label: &str, placement: PlacementRef) -> Result<Vec<Value>, &'static str> {
        let state = self.lock();
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        Ok(data.conversations.values()
            .filter(|entry| !entry.archived && Some(entry.account) == data.visible_account()
                && state.placements.pane(label, placement, &entry.place).is_some())
            .map(|entry| {
                let active = state.direct.live.get(&entry.tab).map(|live| {
                    if live.requests.cards().next().is_some() { Activity::AwaitingAnswer } else { live.turns.activity() }
                });
                let activity = active.map(|activity| json!(activity)).unwrap_or_else(|| {
                    if data.child.as_ref().is_some_and(|child| child.targets.contains(&entry.tab)) {
                        json!("unknown")
                    } else {
                        json!("stopped")
                    }
                });
                json!({"tabId":entry.tab,"allocation":entry.allocation,"place":entry.place,
                    "hasHistory":entry.thread.is_some(),"activity":activity})
            }).collect())
    }

    pub(super) fn conversation_status(
        &self, label: &str, placement: PlacementRef, tab: Uuid, after: Option<u64>,
    ) -> Result<Value, String> {
        let mut state = self.lock();
        let super::Inner { store, direct, placements, .. } = &mut *state;
        let data = store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        let record = data.conversations.get(&tab).filter(|row| !row.archived && Some(row.account) == data.visible_account()
            && placements.pane(label, placement, &row.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        let mut after = after;
        let verified_version = direct.connection.as_ref().and_then(|connection| connection.version.as_deref()) == Some("0.171.0");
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
        Ok(match activity {
            Some(live) => {
                let mut status = json!(live.status(record.cwd.to_string_lossy().into_owned(), after));
                status["draft"] = json!(record.draft);
                status["hasHistory"] = json!(record.thread.is_some());
                status["verifiedVersion"] = json!(verified_version);
                status
            }
            None => json!({"tabId":tab, "place":record.place, "configuration":{"requested":record.preferences},
                "draft":record.draft, "hasHistory":record.thread.is_some(), "activity":
                if direct.opening.contains(&tab) || store.as_ref().unwrap().view()?.child.as_ref()
                    .is_some_and(|child| child.targets.contains(&tab)) { "unknown" } else { "stopped" }}),
        })
    }

    pub(super) fn save_draft(&self, label: &str, placement: PlacementRef, tab: Uuid, draft: String) -> Result<(), &'static str> {
        if draft.len() > MAX_TEXT_BYTES { return Err("trial_store_capacity"); }
        let mut state = self.lock();
        let flushing = state.draft_flush.as_ref().is_some_and(|flush| flush.allows_write(label, placement));
        if state.close.is_some() || (state.lifecycle.is_some() && !flushing) { return Err("trial_lifecycle_busy"); }
        let super::Inner { placements, store, direct, .. } = &mut *state;
        let store = store.as_mut().ok_or("trial_store_unavailable")?;
        let data = store.view()?;
        let record = data.conversations.get(&tab).filter(|row| !row.archived && Some(row.account) == data.visible_account()
            && placements.pane(label, placement, &row.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        if record.draft == draft { return Ok(()); }
        if direct.live.get(&tab).is_some_and(|live| matches!(live.turns.activity(), Activity::Sending)) {
            return Err("trial_lifecycle_busy");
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
        // A shared app-server that failed while no conversation used it is
        // stopped here, so this start opens a new one instead of waiting for exit.
        let broken_idle = { let state = self.lock(); state.direct.is_broken() && state.direct.is_idle() };
        if broken_idle {
            let coordinator = self.clone();
            let _ = tokio::task::spawn_blocking(move || super::native_stop::reap_broken(&coordinator, true)).await;
        }
        self.prepare_connection(window.app_handle(), label, placement, &request.place).await?;
        let (record, rpc) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain {
                return Err("trial_lifecycle_busy".into());
            }
            let pane = state.placements.pane(label, placement, &request.place).ok_or("trial_place_unconfirmed")?;
            let cwd = pane.cwd.as_deref().ok_or("trial_cwd_unavailable")?;
            let proposed = PathBuf::from(cwd);
            if !proposed.is_absolute() { return Err("trial_start_invalid".into()); }
            let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            if data.visible_account().is_none() || !data.verified_account {
                return Err("trial_account_switch_unconfirmed".into());
            }
            let record = if let Some(tab) = request.existing_tab {
                let old = data.conversations.get(&tab)
                    .filter(|row| !row.archived && Some(row.account) == data.visible_account() && row.place == request.place)
                    .ok_or("trial_conversation_not_found")?;
                old.clone()
            } else if let Some(old) = data.conversations.values().find(|row| row.allocation == request.operation) {
                if old.place != request.place || old.archived { return Err("trial_start_operation_changed".into()); }
                old.clone()
            } else {
                let draft = request.draft.unwrap_or_default();
                if draft.len() > MAX_TEXT_BYTES || data.conversations.len() >= 512 {
                    return Err("trial_store_capacity".into());
                }
                let record = Conversation {
                    tab: Uuid::new_v4(), allocation: request.operation, place: request.place, cwd: proposed,
                    preferences: request.preferences, thread: None, draft, account: data.account, archived: false,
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
            if state.direct.opening.contains(&record.tab) || state.direct.live.len() + state.direct.opening.len() >= WRITERS {
                return Err("trial_writer_busy".into());
            }
            if !dunce::canonicalize(&record.cwd).is_ok_and(|cwd| cwd.is_dir()) {
                return Ok(json!({"tabId":record.tab,"activity":"stopped","reason":"trial_cwd_unavailable"}));
            }
            let rpc = state.direct.connection.as_ref()
                .filter(|connection| connection.ready && connection.rpc.failure().is_none())
                .ok_or("trial_connection_unconfirmed")?.rpc.clone();
            let store = state.store.as_mut().unwrap();
            store.edit(|data| {
                let child = data.child.as_mut().ok_or("trial_process_unconfirmed")?;
                if child.targets.contains(&record.tab) { return Err("trial_writer_busy"); }
                child.targets.push(record.tab);
                Ok(())
            })?;
            state.direct.opening.insert(record.tab);
            (record, rpc)
        };
        self.open_thread(label, placement, record, rpc).await
    }

    /// Open the shared app-server once and compare its account before the
    /// first conversation. A ledger held by an unknown Codex switch is
    /// released only by this comparison (R3-001).
    async fn prepare_connection(
        &self, app: &AppHandle, label: &str, placement: PlacementRef, place: &Place,
    ) -> Result<(), String> {
        let (rpc, spawned, before) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() || state.direct.uncertain {
                return Err("trial_lifecycle_busy".into());
            }
            let pane = state.placements.pane(label, placement, place).ok_or("trial_place_unconfirmed")?;
            let cwd = pane.cwd.as_deref().map(PathBuf::from).ok_or("trial_cwd_unavailable")?;
            if !NATIVE_TRIAL_OPEN {
                return Err("trial_native_cli_not_open".into());
            }
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            let before = Checked::of(data);
            let recorded_child = data.child.is_some();
            let directory = store.directory().to_owned();
            let health = state.direct.connection.as_ref()
                .map(|connection| (connection.ready && connection.rpc.failure().is_none(), connection.rpc.clone()));
            if state.direct.preparing { return Err("trial_writer_busy".into()); }
            match health {
                Some((true, _)) if before.confirmed() => return Ok(()),
                Some((true, rpc)) => {
                    state.direct.preparing = true;
                    (rpc, false, before)
                }
                Some((false, _)) => return Err("trial_connection_unconfirmed".into()),
                None => {
                    if recorded_child { return Err(recorded_child_refusal(store).into()); }
                    let cwd = dunce::canonicalize(&cwd).ok().filter(|cwd| cwd.is_dir()).ok_or("trial_cwd_unavailable")?;
                    let home = connection::create_dedicated_home(&directory)?;
                    let command = connection::command(&home, &cwd)?;
                    let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
                    let connection = self.spawn(app, store, command, Vec::new())?;
                    let rpc = connection.rpc.clone();
                    state.direct.connection = Some(connection);
                    state.direct.preparing = true;
                    (rpc, true, before)
                }
            }
        };
        let outcome = self.finish_prepare(&rpc, spawned, before).await;
        self.lock().direct.preparing = false;
        outcome
    }

    async fn finish_prepare(&self, rpc: &Arc<Rpc>, spawned: bool, before: Checked) -> Result<(), String> {
        if spawned {
            let response = rpc.short("initialize", schema::initialize_params()).await.map_err(|error| error.message())?;
            rpc.write(&json!({"method":"initialized"})).await.map_err(|error| error.message())?;
            let version = response["userAgent"].as_str().and_then(|agent| agent.split_ascii_whitespace().next())
                .and_then(|entry| entry.rsplit_once('/')).map(|(_, version)| version.to_owned());
            if let Some(connection) = self.lock().direct.connection.as_mut()
                .filter(|connection| Arc::ptr_eq(&connection.rpc, rpc))
            {
                connection.version = version;
                connection.ready = true;
            }
        }
        // Every new shared child asks its home again: the default account may
        // have changed outside mycmux since the last comparison.
        if !spawned && before.confirmed() { return Ok(()); }
        let reply = rpc.short("account/read", json!({"refreshToken": false})).await.map_err(|error| error.message())?;
        let default = if account_check::needs_default(&reply) {
            tokio::task::spawn_blocking(account_check::default_codex_email).await.ok().flatten()
        } else {
            None
        };
        self.apply_account_check_since(before, account_check::compare(&reply, default.as_deref()))
    }

    fn spawn(
        &self, app: &AppHandle, store: &mut super::store::Store, mut command: tokio::process::Command, targets: Vec<Uuid>,
    ) -> Result<Connection, String> {
        let generation = Uuid::new_v4();
        let intent = ChildIntent {
            operation: Uuid::new_v4(), generation, phase: Phase::Prepared,
            targets, boot_session: connection::os_boot(),
        };
        store.edit(|data| { data.child = Some(intent); Ok(()) })?;
        store.edit(|data| { data.child.as_mut().unwrap().phase = Phase::Spawning; Ok(()) })?;
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                store.edit(|data| { data.child = None; Ok(()) })?;
                return Err("trial_child_not_spawned".into());
            }
        };
        let pid = child.id().ok_or("trial_process_unconfirmed")?;
        let birth = connection::birth(pid).ok_or("trial_process_unconfirmed")?;
        if child.try_wait().map_err(|_| "trial_process_unconfirmed")?.is_some() {
            return Err("trial_process_unconfirmed".into());
        }
        store.edit(|data| { data.child.as_mut().unwrap().phase = Phase::Observed { pid, birth }; Ok(()) })?;
        let writer = child.stdin.take().ok_or("trial_process_unconfirmed")?;
        let reader = child.stdout.take().ok_or("trial_process_unconfirmed")?;
        let sink = Arc::new(ServerPeer { runtime: Arc::downgrade(&self.0), app: Some(app.clone()), generation });
        let rpc = Rpc::spawn(generation, reader, writer, sink.clone());
        Ok(Connection { generation, rpc, child: Some(child), peer: sink, version: None, ready: false })
    }
}


impl Coordinator {
    async fn open_thread(
        &self, label: &str, placement: PlacementRef, record: Conversation, rpc: Arc<Rpc>,
    ) -> Result<Value, String> {
        let id = record.tab;
        let owner = Binding::new(label, placement);
        let state = self.clone();
        let window = owner.window.clone();
        let cwd = record.cwd.clone();
        let canonical_cwd = dunce::canonicalize(&cwd).map_err(|_| "trial_cwd_unavailable")?;
        let requested = record.thread;
        let archive_floor = match requested {
            None => Some(0),
            Some(thread) => self.archive_floor(thread),
        };
        let early_rpc = rpc.clone();
        let command = if requested.is_some() { "thread/resume" } else { "thread/start" };
        let mut params = json!({ "cwd": canonical_cwd, "model": record.preferences.model });
        if let Some(thread) = requested { params["threadId"] = json!(thread); }
        let reply = rpc.guarded_start(command, params, |_, write| {
            let state = self.lock();
            if !state.placements.current(&owner.window, owner.placement)
                || !state.direct.opening.contains(&id) || state.lifecycle.is_some() || state.close.is_some()
            {
                return Err(Failure::NotSent("trial_placement_changed".into()));
            }
            Ok(write())
        }, move |reply| {
            let mut data = state.lock();
            let super::Inner { direct, placements, store, .. } = &mut *data;
            let store = store.as_mut().ok_or_else(|| blocked("trial_store_unavailable"))?;
            let body = match reply {
                Ok(body) => body,
                Err(error @ (Failure::NotSent(_) | Failure::Rejected { .. })) => {
                    store.edit(|data| {
                        data.child.as_mut().ok_or("trial_process_unconfirmed")?.targets.retain(|target| *target != id);
                        Ok(())
                    }).map_err(blocked)?;
                    direct.opening.remove(&id);
                    return Err(error);
                }
                Err(error) => return Err(error),
            };
            let parsed: schema::ThreadReply = serde_json::from_value(body)
                .map_err(|_| Failure::Unknown("trial_thread_reply_invalid".into()))?;
            let thread = Uuid::parse_str(&parsed.thread.id).ok().filter(|thread| !thread.is_nil())
                .ok_or_else(|| Failure::Unknown("trial_thread_reply_invalid".into()))?;
            if requested.is_some_and(|expected| thread != expected)
                || dunce::canonicalize(&parsed.thread.cwd).ok().as_deref() != Some(canonical_cwd.as_path())
                || direct.live.values().any(|row| row.reference.thread_id == parsed.thread.id)
            {
                return Err(Failure::Unknown("trial_thread_owner_unconfirmed".into()));
            }
            let generation = direct.connection.as_ref().ok_or_else(|| blocked("trial_connection_unconfirmed"))?.generation;
            store.edit(|data| {
                let child = data.child.as_ref().filter(|child| child.generation == generation
                    && child.targets.contains(&id)).ok_or("trial_process_unconfirmed")?;
                let _ = child;
                if data.conversations.values().any(|row| row.tab != id && row.thread == Some(thread)) {
                    return Err("trial_thread_owner_unconfirmed");
                }
                data.conversations.get_mut(&id).ok_or("trial_conversation_not_found")?.thread = Some(thread);
                Ok(())
            }).map_err(|reason| Failure::Unknown(reason.into()))?;
            direct.opening.remove(&id);
            let mut slot = Live::new(Binding::new(&window, placement), generation, id, parsed.thread.id);
            slot.archive_floor = archive_floor;
            slot.turns.configuration.requested = record.preferences.clone();
            slot.turns.configuration.effective = ModelSettings {
                model: parsed.model,
                effort: parsed.reasoning_effort,
                mode: parsed.collaboration_mode.map(|mode| mode.mode),
            };
            let allowed = placements.current(&window, placement);
            let result = json!(slot.status(record.cwd.to_string_lossy().into_owned(), None));
            let peer = direct.connection.as_ref().unwrap().peer.clone();
            let thread_id = slot.reference.thread_id.clone();
            direct.live.insert(id, slot);
            let mut deferred = Vec::new();
            direct.early.retain(|row| {
                if row.params["threadId"] == thread_id {
                    deferred.push(Incoming { method: row.method.clone(), params: row.params.clone(), id: row.id.clone() });
                    false
                } else {
                    true
                }
            });
            drop(data);
            for row in deferred {
                if let Some(id) = row.id {
                    if let Some(response) = peer.request(&row.method, &row.params, &id) {
                        let rpc = early_rpc.clone();
                        tokio::spawn(async move { let _ = rpc.write(&response).await; });
                    }
                } else {
                    peer.notification(&row.method, &row.params).map_err(Failure::Unknown)?;
                }
            }
            if allowed { Ok(result) } else { Err(blocked("trial_placement_changed")) }
        }).await.map_err(|error| error.message())?;
        Ok(reply)
    }

    fn authorize(
        &self, window: &Window, registry: &WindowRegistry, actor: &Actor, reference: &ConversationRef,
    ) -> Result<(Binding, Arc<Rpc>), String> {
        let where_ = placement(registry, window.label(), actor)?;
        let owner = Binding::new(window.label(), where_);
        let state = self.lock();
        exists(&state, &owner, reference).map_err(|error| error.message())?;
        let rpc = state.direct.connection_for(reference)?.rpc.clone();
        Ok((owner, rpc))
    }

    pub(super) async fn send(&self, window: &Window, registry: &WindowRegistry, send: Send) -> Result<Value, String> {
        let Send { actor, send } = send;
        validate_text(&send.text)?;
        let operation = Uuid::parse_str(&send.operation_id).map_err(|_| "trial_operation_invalid")?;
        let reference = send.conversation;
        let (owner, rpc) = self.authorize(window, registry, &actor, &reference)?;
        let (params, source) = {
            let mut state = self.lock();
            exists(&state, &owner, &reference).map_err(|error| error.message())?;
            let super::Inner { direct, store, .. } = &mut *state;
            let live = direct.live.get_mut(&reference.tab_id).unwrap();
            if live.requests.cards().next().is_some() { return Err("trial_answer_pending".into()); }
            let params = schema::turn_params(&reference.thread_id, &send.text, &send.preferences,
                live.turns.configuration.effective.model.as_deref());
            store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
                let entry = data.conversations.get_mut(&reference.tab_id).ok_or("trial_conversation_not_found")?;
                entry.draft.clone_from(&send.text);
                Ok(())
            })?;
            live.turns.begin(operation, send.preferences).map_err(|error| blocked(error).message())?;
            (params, self.clone())
        };
        let response = rpc.guarded_start("turn/start", params, |remaining, write| {
            let mut state = self.lock();
            exists(&state, &owner, &reference)?;
            let live = state.direct.live.get_mut(&reference.tab_id).unwrap();
            if live.requests.cards().next().is_some() { return Err(blocked("trial_answer_pending")); }
            live.turns.writing(operation).map_err(blocked)?;
            let result = write();
            if remaining == 0 && matches!(&result, Poll::Ready(Ok(_))) {
                live.turns.committed(operation, live.journal.sequence).map_err(blocked)?;
            }
            Ok(result)
        }, {
            let reference = reference.clone();
            move |reply| {
                let mut state = source.lock();
                let super::Inner { direct, store, placements, .. } = &mut *state;
                let peer = direct.connection.as_ref().map(|connection| connection.peer.clone());
                let live = direct.live.get_mut(&reference.tab_id)
                    .filter(|live| live.reference == reference).ok_or_else(|| blocked("trial_conversation_reference_stale"))?;
                match reply {
                    Ok(body) => {
                        let turn = body["turn"]["id"].as_str().ok_or_else(|| Failure::Unknown("trial_turn_reply_invalid".into()))?;
                        live.turns.acknowledge(operation, turn).map_err(|error| Failure::Unknown(format!("{error:?}")))?;
                        if let Some(peer) = peer {
                            for notice in live.take_early(turn) {
                                peer.publish(placements, live, Some(turn.to_owned()), notice);
                            }
                        }
                        store.as_mut().ok_or_else(|| blocked("trial_store_unavailable"))?.edit(|data| {
                            data.conversations.get_mut(&reference.tab_id).ok_or("trial_conversation_not_found")?.draft.clear();
                            Ok(())
                        }).map_err(blocked)?;
                        Ok(json!(TurnReceipt { turn_id: turn.into() }))
                    }
                    Err(error @ (Failure::Rejected { .. } | Failure::NotSent(_))) => {
                        if live.turns.reject(operation).is_err() {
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
        if response.is_err() {
            if let Some(live) = self.lock().direct.live.get_mut(&reference.tab_id) {
                let _ = live.turns.timeout(operation);
            }
        }
        response.map_err(|error| error.message())
    }

    pub(super) async fn steer(
        &self, window: &Window, registry: &WindowRegistry, request: Steer,
    ) -> Result<Value, String> {
        validate_text(&request.text)?;
        let (owner, rpc) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        rpc.guarded_short("turn/steer", json!({
            "threadId":request.conversation.thread_id, "expectedTurnId":request.turn, "input":schema::text_input(&request.text),
        }), |_, write| {
            let state = self.lock();
            exists(&state, &owner, &request.conversation)?;
            let live = &state.direct.live[&request.conversation.tab_id];
            if live.requests.cards().next().is_some() { return Err(blocked("trial_answer_pending")); }
            live.turns.steer(&request.turn).map_err(blocked)?;
            Ok(write())
        }).await.map_err(|error| error.message())
    }

    pub(super) async fn interrupt(
        &self, window: &Window, registry: &WindowRegistry, request: Interrupt,
    ) -> Result<Value, String> {
        let (owner, rpc) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        rpc.guarded_short("turn/interrupt", json!({
            "threadId":request.conversation.thread_id, "turnId":request.turn,
        }), |_, write| {
            let state = self.lock();
            exists(&state, &owner, &request.conversation)?;
            state.direct.live[&request.conversation.tab_id].turns.interrupt(&request.turn).map_err(blocked)?;
            Ok(write())
        }).await.map(|_| Value::Null).map_err(|error| error.message())
    }

    pub(super) async fn answer(
        &self, window: &Window, registry: &WindowRegistry, request: Respond,
    ) -> Result<Value, String> {
        let (owner, rpc) = self.authorize(window, registry, &request.actor, &request.conversation)?;
        self.respond_owned(owner, rpc, request).await
    }

    async fn respond_owned(&self, owner: Binding, rpc: Arc<Rpc>, request: Respond) -> Result<Value, String> {
        let (frame, peer) = {
            let state = self.lock();
            let connection = state.direct.connection_for(&request.conversation)?;
            if matches!(&request.answer, Answer::Accept) && connection.version.as_deref() != Some("0.171.0") {
                return Err("trial_cli_version_unverified".into());
            }
            let frame = state.direct.live[&request.conversation.tab_id].requests.answer_frame(request.request_id, request.answer.clone())?;
            (frame, connection.peer.clone())
        };
        rpc.write_checked(&frame, |remaining, write| {
            let mut state = self.lock();
            exists(&state, &owner, &request.conversation)?;
            let super::Inner { direct, placements, .. } = &mut *state;
            let live = direct.live.get_mut(&request.conversation.tab_id).unwrap();
            if live.requests.answer_frame(request.request_id, request.answer.clone()).ok().as_ref() != Some(&frame) {
                return Err(blocked("trial_answer_changed"));
            }
            let poll = write();
            if remaining == 0 && matches!(&poll, Poll::Ready(Ok(_))) {
                let turn = live.requests.origin_for(request.request_id).map(|origin| origin.turn.clone());
                if let Resolution::Resolved(request_id) = live.requests.answered(request.request_id) {
                    if let Some(turn) = &turn {
                        let _ = live.turns.notice(turn, Progress::Resolved(request_id.to_string()));
                    }
                    peer.emit(placements, live, turn, Notice::RequestResolved {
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
        let where_ = placement(registry, window.label(), &request.actor)?;
        self.history_at(window.label(), where_, request.tab, request.lease, request.position.as_deref(), request.limit)
    }

    fn archive_floor(&self, thread: Uuid) -> Option<u64> {
        let directory = self.lock().store.as_ref()?.directory().to_owned();
        let home = connection::dedicated_home(&directory).ok()?;
        let mut scans = history_roots(&home, thread).ok()?;
        let mut confirmed = None;
        for scan in &mut scans {
            match scan.step(128) {
                rollouts::Evidence::Absent => {}
                rollouts::Evidence::One if confirmed.is_none() => {
                    confirmed = Some(scan.history(Uuid::nil(), 0).ok()?.fixed_end());
                }
                _ => return None,
            }
        }
        confirmed
    }

    fn history_at(
        &self, label: &str, placement: PlacementRef, tab: Uuid, lease: Option<Uuid>,
        position: Option<&str>, limit: Option<usize>,
    ) -> Result<Value, String> {
        let position = position.map(decimal).transpose()?.unwrap_or(0);
        let mut state = self.lock();
        state.prune_history();
        let super::Inner { placements, store, direct, .. } = &mut *state;
        if !placements.current(label, placement) { return Err("trial_placement_changed".into()); }
        let store = store.as_ref().ok_or("trial_store_unavailable")?;
        let data = store.view()?;
        let record = data.conversations.get(&tab)
            .filter(|record| !record.archived && Some(record.account) == data.visible_account()
                && placements.pane(label, placement, &record.place).is_some())
            .ok_or("trial_conversation_not_found")?;
        let thread = record.thread.ok_or("trial_history_unavailable")?;
        let lease = match lease {
            Some(lease) => lease,
            None => {
                // A restart discards this tab's earlier read under the same owner.
                direct.history.retain(|_, lease| lease.tab != tab || !lease.owner.owns(label, placement));
                if direct.history.len() >= MAX_HISTORY_LEASES {
                    return Err("trial_history_capacity".into());
                }
                let home = connection::dedicated_home(store.directory())?;
                let matching = history_roots(&home, thread)?;
                let (subscription, live_after) = direct.live.get(&tab)
                    .map(|live| (live.reference.subscription_id, live.journal.sequence))
                    .unwrap_or((record.allocation, 0));
                let archive_messages = direct.live.get(&tab).and_then(|live|
                    (!live.journal.snapshot_omitted).then_some(live.archive_floor).flatten()
                        .map(|floor| (floor, live.journal.snapshot())));
                let lease = Uuid::new_v4();
                direct.history.insert(lease, HistoryLease {
                    owner: Binding::new(label, placement), tab, allocation: record.allocation, thread, subscription,
                    live_after, archive_messages, discovery: (matching, None),
                });
                lease
            }
        };
        let row = direct.history.get_mut(&lease).filter(|row|
            row.tab == tab && row.owner.owns(label, placement)).ok_or("trial_history_lease_stale")?;
        match row.page(position, limit.unwrap_or(256)) {
            Ok(None) => Ok(json!({"lease": lease, "pending": true})),
            Ok(Some(page)) => {
                let boundary = &page.boundary;
                if page.next == boundary.fixed_end { direct.history.remove(&lease); }
                Ok(json!({"lease": lease, "pending": false, "boundary": boundary, "page": page}))
            }
            Err(error) => {
                direct.history.remove(&lease);
                Err(error.into())
            }
        }
    }
}

impl HistoryLease {
    fn page(&mut self, position: u64, limit: usize) -> Result<Option<rollouts::Page>, &'static str> {
        let (discovery, loaded) = &mut self.discovery;
        if loaded.is_none() {
            let mut choice = None;
            let mut unfinished = false;
            for scan in discovery {
                match scan.step(128) {
                    rollouts::Evidence::Pending => unfinished = true,
                    rollouts::Evidence::Absent => {}
                    rollouts::Evidence::One if choice.is_none() => choice = Some(scan),
                    _ => return Err("trial_history_unconfirmed"),
                }
            }
            if unfinished { return Ok(None); }
            let scan = choice.ok_or("trial_history_unavailable")?;
            let mut history = scan.history(self.subscription, self.live_after).map_err(|_| "trial_history_unconfirmed")?;
            if let Some((floor, messages)) = self.archive_messages.take() {
                history.match_live_messages(floor, &messages).map_err(|_| "trial_history_unconfirmed")?;
            }
            *loaded = Some(history);
        }
        let history = loaded.as_mut().unwrap();
        if position > history.fixed_end() {
            return Err("trial_history_boundary_changed");
        }
        history.page(position, limit.min(64 * 1024)).map(Some)
            .map_err(|error| if error.kind() == std::io::ErrorKind::InvalidData {
                "trial_history_boundary_changed"
            } else {
                "trial_history_unconfirmed"
            })
    }
}

fn history_roots(home: &std::path::Path, thread: Uuid) -> Result<Vec<rollouts::Discovery>, &'static str> {
    let mut scans = Vec::new();
    for root in [home.join("sessions"), home.join("archived_sessions")] {
        match std::fs::symlink_metadata(&root) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("trial_history_unconfirmed"),
            Ok(_) => scans.push(rollouts::Discovery::rollouts(&root, thread).map_err(|_| "trial_history_unconfirmed")?),
        }
    }
    Ok(scans)
}

fn validate_text(text: &str) -> Result<(), &'static str> {
    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES { Err("trial_input_invalid") } else { Ok(()) }
}


struct ServerPeer {
    runtime: Weak<Runtime>,
    app: Option<AppHandle>,
    generation: Uuid,
}

impl ServerPeer {
    fn publish(&self, placements: &super::placement::Placements, live: &mut Live, turn: Option<String>, notice: Notice) {
        if let Notice::FileChange { item_id: Some(item), changes, .. } = &notice {
            if live.edits.len() < 128 || live.edits.contains_key(item) {
                live.edits.insert(item.clone(), changes.clone());
            }
            let revisions: Vec<_> = live.requests.cards().filter_map(|card| {
                if &card.item_id != item { return None; }
                let Prompt::FileApproval { reason, grant_root, .. } = &card.prompt else { return None; };
                Some((card.request_id, Prompt::FileApproval {
                    changes: changes.clone(), reason: reason.clone(), grant_root: grant_root.clone(),
                    can_accept: schema::displayable_edits(changes),
                }))
            }).collect();
            for (previous, prompt) in revisions {
                let revision = live.requests.revise(previous, prompt).or_else(|_| {
                    live.requests.revise(previous, Prompt::FileApproval {
                        changes: vec![], reason: None, grant_root: None, can_accept: false,
                    })
                });
                let Ok(current) = revision else { live.turns.lost(); return; };
                self.emit(placements, live, turn.clone(), Notice::RequestResolved { request_id: previous, source: None });
                if let Some(request) = live.requests.card(current).cloned() {
                    self.emit(placements, live, turn.clone(), Notice::Approval { request });
                }
            }
        }
        self.emit(placements, live, turn, notice);
    }

    fn emit(&self, placements: &super::placement::Placements, live: &mut Live, turn: Option<String>, notice: Notice) {
        let Some(sequence) = live.journal.sequence.checked_add(1) else {
            live.turns.lost();
            return;
        };
        let event = Event {
            generation: self.generation, subscription_id: Some(live.reference.subscription_id), sequence,
            thread_id: Some(live.reference.thread_id.clone()), turn_id: turn, notice,
        };
        live.journal.record(&event);
        if placements.current(&live.binding.window, live.binding.placement) {
            if let Some(app) = &self.app {
                let _ = app.emit_to(live.binding.window.as_str(), "mycmux://agent-wire-notice", &event);
            }
        }
    }
}

impl Peer for ServerPeer {
    fn notification(&self, method: &str, params: &Value) -> Result<(), String> {
        let Some(runtime) = self.runtime.upgrade() else { return Ok(()); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, store, .. } = &mut *state;
        if method == "account/rateLimits/updated" {
            let Some(data) = store.as_ref().and_then(|store| store.view().ok()).filter(|data| data.verified_account) else {
                return Ok(());
            };
            let Some(child) = data.child.as_ref().filter(|child| child.generation == self.generation) else {
                return Ok(());
            };
            let Some(notice @ Notice::RateLimit { .. }) = schema::stream_notice(method, params) else { return Ok(()); };
            for (id, live) in &mut direct.live {
                if live.reference.generation == self.generation && child.targets.contains(id)
                    && data.conversations.get(id).is_some_and(|row| Some(row.account) == data.visible_account() && !row.archived)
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
            if !direct.opening.is_empty() { return direct.defer(method, params, None); }
            return Ok(());
        };
        let turn = params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str()).map(str::to_owned);
        if method == "serverRequest/resolved" {
            let Some(id) = NativeId::parse(&params["requestId"]) else { return Ok(()); };
            let origin = match (turn.clone(), schema::string(params, "itemId")) {
                (Some(turn), Some(item)) => Some(Origin { turn, item }),
                _ => None,
            };
            if let Resolution::Resolved(request_id) = live.requests.resolve(&id, origin.as_ref()) {
                if let Some(turn) = turn.as_deref() {
                    let _ = live.turns.notice(turn, Progress::Resolved(request_id.to_string()));
                }
                self.emit(placements, live, turn, Notice::RequestResolved { request_id, source: None });
            }
            return Ok(());
        }
        let (notice, progress) = match method {
            "turn/started" => (Some(Notice::TurnStarted), Some(Progress::Started)),
            "turn/completed" => {
                let status = params["turn"]["status"].as_str().unwrap_or("unknown").to_owned();
                (Some(Notice::TurnCompleted { status: status.clone() }), Some(Progress::Completed(status)))
            }
            "item/started" | "item/completed" => {
                let item = serde_json::from_value::<schema::Item>(params["item"].clone()).ok();
                let notice = item.and_then(|item| item.notice(method == "item/completed"));
                (notice, Some(Progress::Delta(String::new())))
            }
            _ => (schema::stream_notice(method, params), Some(Progress::Delta(String::new()))),
        };
        let Some(notice) = notice else { return Ok(()); };
        if let (Some(turn), Some(progress)) = (turn.as_deref(), progress) {
            let awaiting = live.turns.awaiting_acceptance();
            let result = live.turns.notice(turn, progress).map_err(|error| format!("{error:?}"))?;
            if result.is_empty() {
                if awaiting {
                    if live.early_notices.len() >= 128
                        || serde_json::to_vec(&notice).map_or(true, |body| body.len() > 16 * 1024)
                    {
                        return Err("trial_early_notices_capacity".into());
                    }
                    live.early_notices.push((turn.into(), notice));
                }
                return Ok(());
            }
            for previous in live.take_early(turn) {
                self.publish(placements, live, Some(turn.into()), previous);
            }
        }
        self.publish(placements, live, turn, notice);
        Ok(())
    }

    fn request(&self, method: &str, params: &Value, id: &Value) -> Option<Value> {
        let reject = || Some(rpc::rpc_error(id, -32601, "Unsupported request"));
        let Some(runtime) = self.runtime.upgrade() else { return reject(); };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, .. } = &mut *state;
        let Some(thread) = params["threadId"].as_str() else { return reject(); };
        let Some(live) = direct.live.values_mut().find(|row| row.reference.generation == self.generation
            && row.reference.thread_id == thread) else {
            if !direct.opening.is_empty() && schema::prompt(method, params, Vec::new()).is_some() {
                return match direct.defer(method, params, Some(id.clone())) {
                    Ok(()) => None,
                    Err(_) => Some(rpc::rpc_error(id, -32600, "Unconfirmed request")),
                };
            }
            return reject();
        };
        let (Some(native), Some(turn), Some(item)) = (
            NativeId::parse(id), schema::string(params, "turnId"), schema::string(params, "itemId"),
        ) else { return reject(); };
        let edits = live.edits.get(&item).cloned().unwrap_or_default();
        let Some(prompt) = schema::prompt(method, params, edits) else { return reject(); };
        let question = matches!(&prompt, Prompt::Question { .. });
        let request = match live.requests.add(native, Origin { turn: turn.clone(), item }, prompt) {
            Ok(key) => key,
            Err(_) => return Some(rpc::rpc_error(id, -32600, "Unconfirmed request")),
        };
        let _ = live.turns.notice(&turn, Progress::Question(request.to_string()));
        let Some(card) = live.requests.card(request).cloned() else { return reject(); };
        let notice = if question { Notice::Question { request: card } } else { Notice::Approval { request: card } };
        self.emit(placements, live, Some(turn), notice);
        None
    }

    fn lost(&self, _: &str) {
        let Some(runtime) = self.runtime.upgrade() else { return; };
        let mut state = runtime.state.lock().unwrap_or_else(|error| error.into_inner());
        let super::Inner { direct, placements, .. } = &mut *state;
        if direct.connection.as_ref().is_some_and(|connection| connection.generation == self.generation) {
            direct.uncertain = true;
        }
        for live in direct.live.values_mut().filter(|live| live.reference.generation == self.generation) {
            live.turns.lost();
            self.emit(placements, live, None, Notice::Error {
                message: "trial_connection_unconfirmed".into(), code: None, will_retry: false,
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
                    tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
                    preferences: Default::default(), thread: Some(thread), draft: String::new(),
                    account: data.account, archived: false,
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
        let first = coordinator.history_at("main", placement, tab, None, None, Some(65_536)).unwrap();
        let unchanged = coordinator.history_at("main", placement, tab, None, None, Some(65_536)).unwrap();
        assert_eq!(first["boundary"], unchanged["boundary"]);
        std::fs::write(&path, rollout('B')).unwrap();
        let changed = coordinator.history_at("main", placement, tab, None, None, Some(65_536)).unwrap();
        assert_eq!(first["boundary"]["fixedEnd"], changed["boundary"]["fixedEnd"]);
        assert_ne!(first["boundary"], changed["boundary"]);
    }

    #[test]
    fn c2ff_011_restart_holds_the_previous_draft_after_an_interrupted_account_switch() {
        let (runtime, coordinator) = super::super::lifecycle_tests::boot();
        let (place, _) = c2cf_fixture_place(&coordinator);
        let tab = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, Conversation {
                tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
                preferences: Default::default(), thread: Some(Uuid::new_v4()),
                draft: "saved before switching".into(), account: data.account, archived: false,
            });
            Ok(())
        }).unwrap();
        let mut switching = super::super::Lifecycle::acquire(&coordinator).unwrap();
        switching.record_switch_intent().unwrap();
        drop(switching);
        drop(coordinator);
        let trial = super::super::Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let restarted = Coordinator::from_boot(&trial).unwrap();
        let (_, placement) = c2cf_fixture_place(&restarted);
        assert!(restarted.project_tabs("main", placement).unwrap().is_empty());
        assert!(restarted.conversation_status("main", placement, tab, None).is_err());
        assert!(restarted.save_draft("main", placement, tab, "wrong generation".into()).is_err());
        assert!(restarted.history_at("main", placement, tab, None, None, None).is_err());
        assert_eq!(restarted.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].draft,
            "saved before switching");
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
                        tab: *tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                        preferences: Default::default(), thread: Some(*thread), draft: String::new(),
                        account: data.account, archived: false,
                    });
                }
                Ok(())
            }).unwrap();
        }
        for (_, thread) in &tabs {
            let header = json!({"type": "session_meta", "payload": {"id": thread}});
            std::fs::write(rollout_dir.join(format!("rollout-sample-{thread}.jsonl")), format!("{header}\n")).unwrap();
        }
        for (index, (tab, _)) in tabs.iter().enumerate() {
            let result = coordinator.history_at("main", placement, *tab, None, None, Some(8));
            assert!(result.is_ok(), "could not open stopped history {}: {result:?}", index + 1);
            let reply = result.unwrap();
            assert!(reply["page"]["text"].is_string());
            if index == MAX_HISTORY_LEASES {
                let lease = Uuid::parse_str(reply["lease"].as_str().unwrap()).unwrap();
                let complete = coordinator.history_at(
                    "main", placement, *tab, Some(lease), reply["page"]["next"].as_str(), Some(64 * 1024),
                ).unwrap();
                assert_eq!(complete["page"]["next"], complete["boundary"]["fixedEnd"]);
                assert!(coordinator.lock().direct.history.is_empty());

                coordinator.history_at("main", placement, *tab, None, None, Some(8)).unwrap();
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
                additional_permissions: None, can_accept: false,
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

    #[test]
    fn c2bf_close_account_change_hides_old_tab_draft_and_history() {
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
                    tab, allocation, place, cwd: "/fixture".into(),
                    preferences: Default::default(), thread: Some(thread),
                    draft: "synthetic draft".into(), account: data.account, archived: false,
                });
                Ok(())
            }).unwrap();
            state.direct.history.insert(lease, HistoryLease {
                owner: Binding::new(label, placement), tab, allocation, thread, subscription: Uuid::new_v4(),
                live_after: 0, archive_messages: None, discovery: (Vec::new(), None),
            });
            placement
        };
        assert_eq!(coordinator.project_tabs(label, placement).unwrap().len(), 1);
        assert_eq!(coordinator.conversation_status(label, placement, tab, None).unwrap()["draft"], "synthetic draft");
        super::super::Lifecycle::acquire(&coordinator).unwrap().finish_switch(Ok(()), || {}).unwrap();
        assert_eq!(
            (coordinator.project_tabs(label, placement).unwrap().len(),
             coordinator.conversation_status(label, placement, tab, None).err().as_deref(),
             coordinator.history_at(label, placement, tab, Some(lease), None, None).err().as_deref(),
             coordinator.lock().direct.history.len()),
            (0, Some("trial_conversation_not_found"), Some("trial_conversation_not_found"), 0)
        );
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
                data.verified_account = true;
                data.child = Some(ChildIntent { operation: Uuid::new_v4(), generation,
                    phase: Phase::Observed { pid: 1, birth: 1 }, targets: children.to_vec(), boot_session: None });
                for (index, tab) in children.iter().copied().enumerate() {
                    data.conversations.insert(tab, Conversation {
                        tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                        preferences: Preferences::default(), thread: Some(Uuid::new_v4()), draft: String::new(),
                        account: if index == 1 { Uuid::new_v4() } else { data.account }, archived: false,
                    });
                }
                Ok(())
            }).unwrap();
            for (index, tab) in children.iter().copied().enumerate() {
                let binding = Binding::new(if index == 2 { "stale-window" } else { "main" }, current);
                state.direct.live.insert(tab, Live::new(binding, generation, tab, format!("fixture-thread-{index}")));
            }
        }
        let peer = ServerPeer { runtime: Arc::downgrade(&coordinator.0), app: None, generation };
        peer.notification("account/rateLimits/updated", &json!({"rateLimits":{
            "limitId":"fixture-limit","primary":{"usedPercent":21.0}
        }})).unwrap();
        let state = coordinator.lock();
        let sequences: Vec<_> = children.iter().map(|id| state.direct.live[id].journal.sequence).collect();
        assert_eq!(sequences, [1, 0, 0]);
        let pulse = state.direct.live[&children[0]].journal.replay(0).unwrap();
        assert!(matches!(&pulse[0].notice, Notice::RateLimit { limits } if limits.limit_id.as_deref() == Some("fixture-limit")));
    }

    #[tokio::test]
    async fn synthetic_server_start_binds_only_its_reply_to_the_durable_tab() {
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
            tab, allocation: Uuid::new_v4(), place, cwd: cwd.clone(),
            preferences: Preferences::default(), thread: None, draft: "synthetic draft".into(),
            account: Uuid::new_v4(), archived: false,
        };
        let (left, right) = duplex(8192);
        let (reader, writer) = tokio::io::split(left);
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&coordinator.0), app: None, generation });
        let rpc = Rpc::spawn(generation, reader, writer, peer.clone());
        let accepted = {
            let mut state = coordinator.lock();
            state.placements.accept(&app, "", 0);
            state.direct.connection = Some(Connection {
                generation, rpc: rpc.clone(), child: None, peer, version: Some("0.171.0".into()), ready: true,
            });
            state.direct.opening.insert(tab);
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, record.clone());
                data.child = Some(ChildIntent { operation: Uuid::new_v4(), generation,
                    phase: Phase::Observed { pid: 1, birth: 1 }, targets: vec![tab], boot_session: None });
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
        let status = coordinator.open_thread(label, accepted, record, rpc).await.unwrap();
        server.await.unwrap();
        assert_eq!(status["conversation"]["tabId"], tab.to_string());
        assert_eq!(status["conversation"]["threadId"], thread.to_string());
        let state = coordinator.lock();
        assert!(!state.direct.opening.contains(&tab));
        assert_eq!(state.store.as_ref().unwrap().view().unwrap().conversations[&tab].thread, Some(thread));
    }
}


impl Direct {
    pub(super) fn shared_stop_ready(&self, boot: Uuid, scope: &super::shared_stop::Scope) -> bool {
        !self.uncertain && !self.preparing && self.opening.is_empty() && self.live.len() == scope.targets.len()
            && self.connection.as_ref().is_some_and(|connection| connection.generation == scope.child.generation
                && connection.ready && connection.rpc.failure().is_none())
            && scope.targets.iter().all(|target| {
                self.can_unload(target.tab) && self.live.get(&target.tab).is_some_and(|live| {
                    live.binding.owns(&target.window, PlacementRef { generation: boot, revision: target.placement })
                        && live.reference.generation == scope.child.generation
                        && Uuid::parse_str(&live.reference.thread_id).ok() == Some(target.thread)
                })
            })
    }

    pub(super) fn can_unload(&self, tab: Uuid) -> bool {
        !self.uncertain && self.live.get(&tab).is_some_and(|live| {
            matches!(live.turns.activity(), Activity::Ready) && live.requests.cards().next().is_none()
                && self.connection_for(&live.reference).is_ok()
        })
    }
}

impl Coordinator {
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
            match self.request_unload(tab, operation).await {
                Ok(Some((reference, rpc))) => waiting.push((tab, reference, rpc)),
                outcome => {
                    let outcome = outcome.map(|_| ());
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
                return if data.child.as_ref().is_some_and(|child| child.targets.contains(&tab)) {
                    Err("trial_process_unconfirmed".into())
                } else {
                    Ok(None)
                };
            };
            if !direct.can_unload(tab) { return Err("trial_conversation_active".into()); }
            let reference = live.reference.clone();
            let rpc = direct.connection_for(&reference)?.rpc.clone();
            let live = direct.live.get_mut(&tab).unwrap();
            let first = live.unload != Some(operation);
            if first && live.unload.is_some() { return Err("trial_unload_unconfirmed".into()); }
            live.unload = Some(operation);
            (reference, rpc, first)
        };
        if request_unload {
            let result = rpc.guarded_short("thread/unsubscribe", json!({"threadId":reference.thread_id}), |_, write| {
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
            let child = data.child.as_mut().filter(|child| child.generation == reference.generation)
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
/// thread itself 30–60 s later (`thread/closed`). Until every page of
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
            let response = rpc.scoped_request("thread/loaded/list", json!({"cursor":cursor,"limit":100}),
                remaining, std::convert::identity).await.map_err(|error| error.message())?;
            let data = response["data"].as_array().filter(|rows| rows.len() <= 100 && rows.iter().all(Value::is_string))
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
        let peer = Arc::new(ServerPeer { runtime: Arc::downgrade(&self.0), app: None, generation });
        let rpc = Rpc::spawn(generation, reader, writer, peer.clone());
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
