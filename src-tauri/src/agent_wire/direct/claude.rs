//! The per-conversation Claude connection. One task owns the reader, writer and
//! process lease. A tab stores only the route to that task and the state shown
//! on screen. No coordinator lock is held over I/O or when a lease is dropped.

use super::*;
use crate::agent_wire::{
    acp_child::Launch,
    claude_child::{self, Target},
    claude_resume::{self, Resume},
    claude_wire::{Wire, Work, UNCONFIRMED_DELIVERY},
    slots::ChildSlot,
    stop_unconfirmed, Inner,
};
use tokio::sync::{mpsc, oneshot, watch};

const STALE: &str = "trial_conversation_reference_stale";
pub(super) const STARTING: &str = "trial_claude_starting";
const LOST: &str = "trial_claude_disconnected";
pub(super) const UNREADABLE_TRANSCRIPT: &str = "trial_claude_transcript_unreadable";

/// "Could not be sent" would read as the message that is being answered. An interrupt that timed out has stopped the child.
pub(super) fn reported(interrupt: bool, code: String) -> String {
    if interrupt && code == "trial_claude_write_timeout" { LOST.into() } else { code }
}
const BUSY: &str = "trial_turn_busy";

pub(super) struct State {
    operation: Uuid,
    snapshot: Resume,
    messages: mpsc::Sender<Command>,
    stop: watch::Sender<bool>,
    unverified: Option<String>,
    saved: Option<transcript::ClaudePrefix>,
    pending: Vec<Interaction>,
    pub(super) cancel_unconfirmed: bool,
}

struct Command {
    binding: Binding,
    reference: ConversationRef,
    action: Action,
    result: oneshot::Sender<Result<Value, String>>,
}

enum Action {
    Steer { turn: String, text: String },
    Respond { id: Uuid, answer: Answer },
    Interrupt { turn: String },
    Send { text: String, preferences: Preferences, operation: Uuid },
}

// Retain the start reservation across the handshake, including if this
// future is dropped by a closing window. Only the owner releases the mark.
struct Starting {
    coordinator: Coordinator,
    record: Conversation,
    mark: Uuid,
    account: Uuid,
}

impl Drop for Starting {
    fn drop(&mut self) {
        let mut state = self.coordinator.lock();
        let opening = &mut state.direct.claude_opening;
        if opening.get(&self.record.tab) == Some(&self.mark) {
            opening.remove(&self.record.tab);
        }
    }
}

impl Starting {
    /// The placement to go on with: the window's own tabs may have changed since the start was asked for.
    fn validate(&self, state: &Inner, window: &str, placement: PlacementRef) -> Result<PlacementRef, String> {
        let original = &self.record;
        if let Some(reason) = state.gate.refusal(original.agent) {
            return Err(reason);
        }
        if state.lifecycle.is_some() || state.close.is_some() {
            return Err(state.busy().into());
        }
        if state.direct.claude_opening.get(&original.tab) != Some(&self.mark)
            || state.direct.live.contains_key(&original.tab)
        {
            return Err(STALE.into());
        }
        let placement = state.placements.follow(window, placement, &original.place).ok_or(STALE)?;
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        if let Some(code) = data.start_refusal(original.agent) {
            return Err(code.into());
        }
        let row = data.conversations.get(&original.tab).ok_or(STALE)?;
        if row.archived || row.agent != original.agent || row.allocation != original.allocation
            || row.place != original.place || row.cwd != original.cwd || row.session != original.session
            || row.preferences.model != original.preferences.model || data.accounts.get(original.agent).account != self.account
        {
            return Err(STALE.into());
        }
        Ok(placement)
    }
}

impl State {
    pub(super) fn available(&self) -> bool {
        !self.cancel_unconfirmed && !self.messages.is_closed() && !*self.stop.borrow()
    }

    pub(super) fn current(&self, state: &Inner, live: &Live) -> bool {
        let tab = live.reference.tab_id;
        let agent = self.snapshot.agent();
        let slot = claude_child::slot_of(agent, tab);
        let Some(data) = state.store.as_ref().and_then(|s| s.view().ok()) else { return false };
        self.available() && state.gate.refusal(agent).is_none() && !state.stopping.contains(&slot)
            && data.children.get(&slot).is_some_and(|child| {
                child.operation == self.operation && child.generation == live.reference.generation
                    && matches!(child.phase, Phase::Observed { pid, birth } if pid > 1 && birth > 0)
            })
            && data.conversations.get(&tab).is_some_and(|row| {
                state.placements.pane(&live.binding.window, live.binding.placement, &row.place).is_some()
                    && row.session.as_ref() == Some(&SessionId::Claude(live.reference.thread_id.clone()))
            })
            && self.snapshot.check_current(data).is_ok()
    }

    pub(super) fn status(&self, live: &Live, status: &mut Value) -> Option<transcript::ClaudePrefix> {
        status["verifiedVersion"] = json!(self.unverified.is_none());
        if let Some(version) = &self.unverified {
            status["versionUnverified"] = json!(version);
        }
        status["resumed"] = json!(live.resumed);
        status["steer"] = json!(true);
        if !self.pending.is_empty() {
            status["activity"] = json!(Activity::AwaitingAnswer);
            status["pending"] = json!(self.pending);
        }
        self.saved.clone()
    }
}

impl Direct {
    pub(in crate::agent_wire) fn claude_preparing(&self, slot: ChildSlot) -> Option<bool> {
        let crate::agent_wire::slots::SlotKey::Conversation(tab) = slot.key else { return None };
        if !slot.agent.claude_port() { return None; }
        if self.claude_opening.contains_key(&tab) {
            return Some(true);
        }
        self.live.get(&tab).filter(|live| live.port == Port::Claude).map(|_| false)
    }
}

impl Coordinator {
    pub(super) async fn start_claude(
        &self, app: &AppHandle, label: &str, placement: PlacementRef, request: StartRequest,
    ) -> Result<Value, String> {
        let agent = request.agent;
        {
            let mut state = self.lock();
            if let Some(reason) = state.gate.refusal(agent) { return Err(reason); }
            if state.screen.is_none() { state.screen = Some(Arc::new(app.clone())); }
        }
        // The initialization request also owns its whole line. The caller
        // can disappear before the handshake has returned a Wire.
        let owner = self.clone();
        let label = label.to_owned();
        tokio::spawn(async move {
            if agent == AgentKind::ClaudeCodex { claude_child::start_codex_proxy().await; }
            let runtime = owner.clone();
            owner.open_claude_with(&label, placement, request, move |target| {
                claude_child::launch(&runtime, agent, target)
            }).await
        }).await.map_err(|_| LOST)?
    }

    #[cfg(test)]
    pub(super) async fn open_claude(
        &self, label: &str, placement: PlacementRef, request: StartRequest,
        launch: impl FnOnce(&Target) -> Result<Launch, String> + std::marker::Send,
    ) -> Result<Value, String> {
        let mut once = Some(launch);
        self.open_claude_with(label, placement, request, move |target| {
            once.take().ok_or("trial_agent_missing_claude")?(target)
        }).await
    }

    pub(super) async fn open_claude_with(
        &self, label: &str, placement: PlacementRef, request: StartRequest,
        mut launch: impl FnMut(&Target) -> Result<Launch, String> + std::marker::Send,
    ) -> Result<Value, String> {
        let StartRequest { agent, place, operation, existing_tab, draft, mut preferences, .. } = request;
        self.retry_after_cancel(label, placement, &place, agent, operation, existing_tab).await?;
        let (mut starting, placement) = {
            let mut state = self.lock();
            let placement = state.placements.follow(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            if let Some(reason) = state.gate.refusal(agent) { return Err(reason); }
            if !agent.claude_port() || operation.is_nil() { return Err("trial_start_invalid".into()); }
            if state.lifecycle.is_some() || state.close.is_some() { return Err(state.busy().into()); }
            let pane = state.placements.pane(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            let proposed = PathBuf::from(pane.cwd.as_deref().ok_or("trial_cwd_unavailable")?);
            if !proposed.is_absolute() { return Err("trial_start_invalid".into()); }
            let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            if let Some(code) = data.start_refusal(agent) { return Err(code.into()); }
            let account = data.accounts.get(agent).account;
            let record = if let Some(tab) = existing_tab {
                data.conversations.get(&tab)
                    .filter(|r| !r.archived && r.agent == agent && r.place == place)
                    .ok_or("trial_conversation_not_found")?.clone()
            } else if let Some(row) = data.conversations.values().find(|r| r.allocation == operation) {
                if row.archived || row.agent != agent || row.place != place {
                    return Err("trial_start_operation_changed".into());
                }
                row.clone()
            } else {
                let draft = draft.unwrap_or_default();
                if draft.len() > MAX_TEXT_BYTES || !data.has_room() {
                    return Err("trial_store_capacity".into());
                }
                // Starting from the UI never selects a permission mode.
                preferences.mode = None;
                preferences.effort = None;
                let row = Conversation {
                    tab: Uuid::new_v4(), allocation: operation, place, cwd: proposed,
                    preferences, agent, session: None, draft,
                    account, archived: false, codex_home: None,
                };
                store.edit(|data| { data.conversations.insert(row.tab, row.clone()); Ok(()) })?;
                row
            };
            if let Some(live) = state.direct.live.get(&record.tab) {
                if live.port != Port::Claude || !live.binding.owns(label, placement) {
                    return Err(STALE.into());
                }
                drop(state);
                return self.conversation_status(label, placement, record.tab, None);
            }
            let mark = Uuid::new_v4();
            if state.direct.claude_opening.contains_key(&record.tab) { return Err(STARTING.into()); }
            state.direct.claude_opening.insert(record.tab, mark);
            (Starting { coordinator: self.clone(), record, mark, account }, placement)
        };
        let record = &starting.record;
        let tab = record.tab;
        if let Err(code) = self.reap_claude(&starting, label, placement).await {
            if code == stop_unconfirmed(agent) {
                self.lock().direct.resume_errors.insert(tab, stop_unconfirmed(agent));
            }
            return Err(code);
        }
        let (previous, folder) = {
            let state = self.lock();
            starting.validate(&state, label, placement)?;
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let previous = record.session.as_ref().map(|_| {
                let snapshot = claude_resume::checked(store.view()?, tab, &record.cwd)?;
                Ok::<_, &'static str>((snapshot, store.transcripts().clone()))
            }).transpose()?;
            (previous, store.transcript_dir())
        };
        let (mut target, saved, no_record) = if let Some((snapshot, writer)) = previous {
            let resume = snapshot.target();
            let (prefix, absent) = tokio::task::spawn_blocking(move || {
                writer.wait_for_rows()?;
                let rows = snapshot.read_saved(&folder).map_err(|_| UNREADABLE_TRANSCRIPT)?;
                let absent = rows.is_empty() && transcript::no_record(&folder, tab);
                Ok::<_, &'static str>((transcript::ClaudePrefix::at_open(&rows), absent))
            }).await.map_err(|_| "trial_store_unavailable")??;
            (resume, prefix, absent)
        } else {
            // An interrupted ledger update must not replace an already used session.
            if !tokio::task::spawn_blocking(move || transcript::no_record(&folder, tab))
                .await.map_err(|_| "trial_store_unavailable")? {
                return Err("trial_claude_session_mismatch".into());
            }
            (Target {
                session: Uuid::new_v4(), cwd: record.cwd.clone(), model: record.preferences.model.clone(),
                mode: Default::default(), resume: false,
            }, None, false)
        };
        let mut wire = loop {
            target.args()?;
            starting.validate(&self.lock(), label, placement)?;
            let program = launch(&target)?;
            {
                let mut state = self.lock();
                starting.validate(&state, label, placement)?;
                if starting.record.session.is_none() {
                    // The claim outlives a refused handshake or a window transfer.
                    // Record its ID before start_with can publish it. This launch
                    // is still fresh; only a subsequent request attempts resume.
                    let session = SessionId::Claude(target.session.to_string());
                    let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
                    store.edit(|data| {
                        data.conversations.get_mut(&tab).ok_or(STALE)?.session = Some(session.clone());
                        claude_resume::snapshot(data, tab, &starting.record.cwd)?;
                        Ok(())
                    })?;
                    starting.record.session = Some(session);
                }
            }
            let result = claude_child::start_with(self, tab, target.clone(), program).await;
            match result {
                Ok(wire) => break wire,
                Err(code) if target.resume && no_record && code == crate::agent_wire::claude_wire::ABSENT_SESSION => {
                    // One retry, with the same session ID and no user frame.
                    // A lookup failure or a refused login does not establish absence.
                    let folder = {
                        let state = self.lock();
                        starting.validate(&state, label, placement)?;
                        let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
                        claude_resume::checked(store.view()?, tab, &starting.record.cwd)?;
                        store.transcript_dir()
                    };
                    if !tokio::task::spawn_blocking(move || transcript::no_record(&folder, tab))
                        .await.map_err(|_| "trial_store_unavailable")? {
                        return Err("trial_claude_resume_not_found".into());
                    }
                    target.resume = false;
                }
                Err(code) => {
                    let code = if code == crate::agent_wire::claude_wire::ABSENT_SESSION {
                        String::from("trial_claude_resume_not_found")
                    } else { code };
                    let reason = match code.as_str() {
                        "trial_claude_resume_refused" => Some("trial_claude_resume_refused"),
                        "trial_claude_resume_not_found" => Some("trial_claude_resume_not_found"),
                        "trial_claude_resume_login" => Some("trial_claude_resume_login"),
                        _ => None,
                    };
                    if let Some(reason) = reason {
                        let mut state = self.lock();
                        if starting.validate(&state, label, placement).is_ok() {
                            state.direct.resume_errors.insert(tab, reason);
                        }
                    }
                    return Err(code);
                }
            }
        };
        let (messages, inbox) = mpsc::channel(8);
        let (stop, halt) = watch::channel(false);
        let attached = (|| -> Result<_, String> {
            let (operation, generation) = wire.lease.as_ref().and_then(|lease| lease.identity()).ok_or(STALE)?;
            let record = &starting.record;
            let mut state = self.lock();
            let placement = starting.validate(&state, label, placement)?;
            let Inner { store, placements, direct, screen, .. } = &mut *state;
            let store = store.as_ref().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            let slot = claude_child::slot_of(agent, tab);
            if !data.children.get(&slot).is_some_and(|child| child.operation == operation
                && child.generation == generation && matches!(child.phase, Phase::Observed { .. })) {
                return Err(STALE.into());
            }
            let snapshot = claude_resume::snapshot(data, tab, &record.cwd)?;
            let peer = ServerPeer {
                runtime: Arc::downgrade(&self.0), screen: screen.clone(), generation,
                transcripts: Some(store.transcripts().clone()),
            };
            let mut live = Live::new(Binding::new(label, placement), generation, tab, target.session.to_string());
            live.port = Port::Claude;
            live.resumed = target.resume;
            live.turns.configuration.requested = record.preferences.clone();
            live.turns.configuration.effective.mode = Some(target.mode.name().into());
            let mut unverified = None;
            for notice in wire.greeting() {
                if let Notice::VersionUnverified { version, .. } = &notice {
                    unverified = Some(version.clone());
                }
                peer.publish(placements, &mut live, None, notice);
            }
            live.claude = Some(State { operation, snapshot, messages, stop, saved, unverified, pending: Vec::new(), cancel_unconfirmed: false });
            direct.resume_errors.remove(&tab);
            direct.recovery_generations.remove(&tab);
            direct.live.insert(tab, live);
            Ok((peer, placement))
        })();
        let (peer, placement) = match attached {
            Ok(attached) => attached,
            Err(code) => {
                // A displaced window has no turn to drain. Keep Starting until
                // the old child is confirmed stopped, without holding the lock.
                let lease = wire.lease.take().ok_or(STALE)?;
                drop(wire);
                lease.stop_async().await?;
                return Err(code);
            }
        };
        let coordinator = self.clone();
        tokio::spawn(async move {
            coordinator.run_claude(tab, peer, wire, inbox, halt).await;
        });
        let place = starting.record.place.clone();
        drop(starting);
        self.conversation_status(label, self.followed(label, placement, &place), tab, None)
    }

    async fn retry_after_cancel(
        &self, label: &str, placement: PlacementRef, place: &Place, agent: AgentKind,
        operation: Uuid, existing: Option<Uuid>,
    ) -> Result<(), String> {
        let Some(tab) = existing else { return Ok(()) };
        let stop = {
            let state = self.lock();
            let Some(live) = state.direct.live.get(&tab) else { return Ok(()) };
            let Some(session) = live.claude.as_ref().filter(|s| s.cancel_unconfirmed) else { return Ok(()) };
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let data = store.view()?;
            if !agent.claude_port() || operation.is_nil() || state.gate.refusal(agent).is_some()
                || state.lifecycle.is_some() || state.close.is_some()
                || !live.binding.owns(label, placement) || state.placements.pane(label, placement, place).is_none()
                || !data.conversations.get(&tab).is_some_and(|row| row.place == *place && row.agent == agent)
                || !data.children.get(&claude_child::slot_of(agent, tab)).is_some_and(|child| {
                    child.operation == session.operation && child.generation == live.reference.generation
                })
            {
                return Err(STALE.into());
            }
            session.snapshot.check_current(data)?;
            session.stop.clone()
        };
        stop.send_replace(true);
        stop.closed().await;
        let state = self.lock();
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        if state.direct.live.contains_key(&tab) || data.children.contains_key(&claude_child::slot_of(agent, tab)) {
            return Err(stop_unconfirmed(agent).into());
        }
        Ok(())
    }

    async fn claude_action(&self, binding: Binding, reference: ConversationRef, action: Action) -> Result<Value, String> {
        let (result, receipt) = oneshot::channel();
        {
            let state = self.lock();
            exists(&state, &binding, &reference).map_err(|e| e.message())?;
            let live = state.direct.live.get(&reference.tab_id).ok_or(STALE)?;
            let session = live.claude.as_ref().ok_or(STALE)?;
            session.messages.try_send(Command { binding, reference, action, result })
                .map_err(|e| match e {
                    mpsc::error::TrySendError::Full(_) => BUSY,
                    mpsc::error::TrySendError::Closed(_) => LOST,
                })?;
        }
        receipt.await.map_err(|_| LOST)?
    }

    pub(super) async fn send_claude(
        &self, binding: Binding, reference: ConversationRef, text: String, preferences: Preferences, operation: Uuid,
    ) -> Result<Value, String> {
        validate_text(&text)?;
        self.claude_action(binding, reference, Action::Send { text, preferences, operation }).await
    }

    pub(super) async fn steer_claude(&self, owner: Binding, request: Steer) -> Result<Value, String> {
        self.claude_action(owner, request.conversation, Action::Steer { text: request.text, turn: request.turn }).await
    }

    pub(super) async fn interrupt_claude(&self, owner: Binding, request: Interrupt) -> Result<Value, String> {
        self.claude_action(owner, request.conversation, Action::Interrupt { turn: request.turn }).await
    }

    // Only reached via the owned window's agent_wire_answer IPC.
    pub(super) async fn answer_claude(&self, owner: Binding, request: Respond) -> Result<Value, String> {
        self.claude_action(owner, request.conversation, Action::Respond { id: request.request_id, answer: request.answer }).await
    }

    fn may_write_claude(
        &self, owner: &Binding, reference: &ConversationRef, test: impl FnOnce(&Live, &State) -> bool,
    ) -> bool {
        let state = self.lock();
        if exists(&state, owner, reference).is_err() { return false; }
        let Some(live) = state.direct.live.get(&reference.tab_id) else { return false };
        live.claude.as_ref().is_some_and(|c| test(live, c))
    }

    async fn write_claude(
        &self, peer: &ServerPeer, wire: &mut Wire, owner: &Binding, reference: &ConversationRef, action: Action,
    ) -> Result<Value, String> {
        let tab = reference.tab_id;
        let (text, preferences, operation) = match action {
            Action::Send { text, preferences, operation } => (text, preferences, operation),
            Action::Steer { turn, text } => {
                let current = || self.may_write_claude(owner, reference, |live, c| {
                    c.pending.is_empty() && live.turns.steer(&turn).is_ok()
                });
                if !current() { return Err(STALE.into()); }
                let (id, mut notices) = wire.steer_checked(&turn, &text, current).await?;
                for notice in &mut notices {
                    if let Notice::MessageStarted { item_id, role: Role::User }
                        | Notice::MessageCompleted { item_id, role: Role::User, .. } = notice {
                        item_id.insert_str(0, "claude-add-");
                    }
                }
                self.publish_claude(tab, peer, id, notices)?;
                if let Some(store) = self.lock().store.as_mut() {
                    store.clear_accepted_draft(tab, &text);
                }
                return Ok(Value::Null);
            }
            Action::Interrupt { turn } => {
                let current = || self.may_write_claude(owner, reference, |live, _| live.turns.interrupt(&turn).is_ok());
                if !current() || wire.active_turn_id() != Some(turn.as_str()) { return Err(STALE.into()); }
                let wait = self.lock().cancel_wait;
                let notices = wire.interrupt_wait(current, wait).await?;
                self.publish_claude(tab, peer, Some(turn), notices)?;
                return Ok(Value::Null);
            }
            Action::Respond { id, answer } => {
                let turn = wire.active_turn_id().ok_or(STALE)?.to_owned();
                let current = || self.may_write_claude(owner, reference, |live, c| {
                    live.turns.active_turn_id() == Some(turn.as_str()) && c.pending.iter().any(|p| p.request_id == id)
                });
                if !current() { return Err("trial_answer_unavailable".into()); }
                let resolved = wire.answer_checked(id, &answer, current).await?;
                self.publish_claude(tab, peer, Some(turn), vec![resolved])?;
                return Ok(Value::Null);
            }
        };
        // A rejected local command must not mark an untouched session as sent.
        crate::agent_wire::claude_wire::validate_user(&text)?;
        let directory = {
            let mut state = self.lock();
            exists(&state, owner, reference).map_err(|e| e.message())?;
            let Inner { direct, store, .. } = &mut *state;
            let live = direct.live.get_mut(&tab).ok_or(STALE)?;
            if live.turns.active_operation().is_some() { return Err(BUSY.into()); }
            if preferences.model.as_ref().is_some_and(|m| Some(m) != live.turns.configuration.requested.model.as_ref()) {
                return Err("trial_claude_model_invalid".into());
            }
            live.turns.begin(operation, live.turns.configuration.requested.clone()).map_err(|e| blocked(e).message())?;
            let saved = store.as_mut().ok_or("trial_store_unavailable").and_then(|store| store.edit(|data| {
                data.conversations.get_mut(&tab).ok_or(STALE)?.draft.clone_from(&text);
                Ok(())
            }));
            if let Err(code) = saved {
                let _ = live.turns.reject(operation);
                return Err(code.into());
            }
            store.as_ref().ok_or("trial_store_unavailable")?.transcript_dir()
        };
        // A crash during the first write must not make a previously used
        // session look like a tab that has only ever been opened.
        let marked = tokio::task::spawn_blocking(move || transcript::mark_sent(&directory, tab)).await;
        if !matches!(marked, Ok(Ok(()))) {
            let mut state = self.lock();
            if let Some(live) = state.direct.live.get_mut(&tab).filter(|l| l.reference.generation == peer.generation) {
                let _ = live.turns.reject(operation);
            }
            return Err("trial_store_unavailable".into());
        }
        let sent = wire.send_checked(&text, || {
            let mut state = self.lock();
            exists(&state, owner, reference).is_ok() && state.direct.live.get_mut(&tab)
                .is_some_and(|live| live.turns.writing(operation).is_ok())
        }).await;
        // A successful flush is final. A new owner may already be observing this
        // generation. Never write the same message again to settle a stale UI.
        let mut state = self.lock();
        let Inner { direct, placements, store, .. } = &mut *state;
        let live = direct.live.get_mut(&tab).filter(|l| l.reference.generation == peer.generation).ok_or(STALE)?;
        if let Err(code) = sent {
            if matches!(code, LOST | UNCONFIRMED_DELIVERY) { live.turns.lost(); } else { let _ = live.turns.reject(operation); }
            return Err(code.into());
        }
        let turn = wire.active_turn_id().ok_or(LOST)?.to_owned();
        live.turns.committed(operation, live.journal.sequence).map_err(|e| blocked(e).message())?;
        live.turns.acknowledge(operation, &turn).map_err(|e| blocked(e).message())?;
        let item_id = format!("claude-user-{turn}");
        let id = Some(turn.clone());
        peer.publish(placements, live, id.clone(), Notice::TurnStarted);
        peer.publish(placements, live, id.clone(), Notice::MessageStarted { item_id: item_id.clone(), role: Role::User });
        peer.publish(placements, live, id, Notice::MessageCompleted { item_id, role: Role::User, text: text.clone(), cleared: false });
        if let Some(store) = store.as_mut() {
            store.clear_accepted_draft(tab, &text);
        }
        Ok(json!(TurnReceipt { turn_id: turn }))
    }

    fn publish_cancelled(&self, tab: Uuid, peer: &ServerPeer, ids: BTreeSet<Uuid>) -> Result<(), &'static str> {
        if ids.is_empty() { return Ok(()); }
        self.publish_claude(tab, peer, None, ids.into_iter()
            .map(|id| Notice::MessageCancelled { item_id: format!("claude-add-{id}") })
            .collect())
    }

    fn publish_claude(
        &self, tab: Uuid, peer: &ServerPeer, turn: Option<String>, notices: Vec<Notice>,
    ) -> Result<(), &'static str> {
        let mut state = self.lock();
        let Inner { direct, placements, store, .. } = &mut *state;
        let live = direct.live.get_mut(&tab)
            .filter(|l| l.port == Port::Claude && l.reference.generation == peer.generation)
            .ok_or(STALE)?;
        for notice in notices {
            match &notice {
                Notice::TurnStarted => {
                    // A completed background job can start a reply without a send.
                    let name = turn.as_deref().ok_or(STALE)?;
                    let op = Uuid::new_v4();
                    live.turns.begin(op, live.turns.configuration.requested.clone()).map_err(|_| BUSY)?;
                    live.turns.writing(op).map_err(|_| STALE)?;
                    live.turns.committed(op, live.journal.sequence).map_err(|_| STALE)?;
                    live.turns.acknowledge(op, name).map_err(|_| STALE)?;
                }
                Notice::TurnCompleted { status } => {
                    let name = turn.as_deref().ok_or(STALE)?;
                    live.turns.notice(name, Progress::Completed(status.clone())).map_err(|_| STALE)?;
                    live.claude.as_mut().ok_or(STALE)?.cancel_unconfirmed = false;
                }
                Notice::Approval { request } | Notice::Question { request } => {
                    let session = live.claude.as_mut().ok_or(STALE)?;
                    if !session.pending.iter().any(|p| p.request_id == request.request_id) {
                        session.pending.push(request.clone());
                    }
                }
                Notice::RequestResolved { request_id, .. } => {
                    live.claude.as_mut().ok_or(STALE)?.pending.retain(|p| p.request_id != *request_id);
                }
                Notice::VersionUnverified { version, .. } => {
                    live.claude.as_mut().ok_or(STALE)?.unverified = Some(version.clone());
                }
                // The model alone names what already runs; only a mode is saved.
                Notice::ConfigurationChanged { configuration }
                    if configuration.effective.mode == live.turns.configuration.effective.mode =>
                {
                    live.turns.configuration.effective = configuration.effective.clone();
                }
                Notice::ConfigurationChanged { configuration } => {
                    let session = live.claude.as_mut().ok_or(STALE)?;
                    let store = store.as_mut().ok_or("trial_store_unavailable")?;
                    let mode = match configuration.effective.mode.as_deref() {
                        Some("plan") => Some(Mode::Plan),
                        Some("default" | "auto") => None,
                        _ => return Err("trial_claude_permission_mode"),
                    };
                    // A plan that was not approved must still be a plan after reopening.
                    session.snapshot = store.edit(|data| {
                        session.snapshot.check_current(data)?;
                        let entry = data.conversations.get_mut(&tab).ok_or(STALE)?;
                        entry.preferences.mode = mode;
                        let cwd = entry.cwd.clone();
                        claude_resume::snapshot(data, tab, &cwd)
                    })?;
                    live.turns.configuration.effective = configuration.effective.clone();
                }
                _ => {}
            }
            peer.publish(placements, live, turn.clone(), notice);
        }
        Ok(())
    }

    async fn run_claude(
        &self, tab: Uuid, peer: ServerPeer, mut wire: Wire,
        mut inbox: mpsc::Receiver<Command>, mut halt: watch::Receiver<bool>,
    ) {
        let reason = loop {
            match wire.wait_work(&mut inbox, &mut halt).await {
                Work::Stop => break None,
                Work::Input(input) => {
                    match wire.finish_for_view(input).await {
                        Ok((turn, notices)) => {
                            if let Err(code) = self.publish_cancelled(tab, &peer, wire.take_cancelled()) {
                                break Some(code);
                            }
                            if let Err(code) = self.publish_claude(tab, &peer, turn, notices) {
                                break Some(code);
                            }
                        }
                        Err(code) if wire.lease.is_none() => break Some(code),
                        Err("trial_cancel_unconfirmed") => {
                            if let Some(turn) = wire.active_turn_id() {
                                let mut state = self.lock();
                                let Inner { direct, placements, .. } = &mut *state;
                                if let Some(live) = direct.live.get_mut(&tab).filter(|l| l.reference.generation == peer.generation) {
                                    if live.turns.lost_after_cancel(turn) {
                                        if let Some(session) = live.claude.as_mut() { session.cancel_unconfirmed = true; }
                                        peer.publish(placements, live, None, Notice::Error {
                                            message: "trial_connection_unconfirmed".into(), code: None, will_retry: false,
                                        });
                                    }
                                }
                            }
                        }
                        Err(_) => continue,
                    }
                }
                Work::Command(Command { binding, reference, action, result }) => {
                    if result.is_closed() { continue; }
                    let interrupt = matches!(action, Action::Interrupt { .. });
                    let reply = self.write_claude(&peer, &mut wire, &binding, &reference, action).await
                        .map_err(|code| reported(interrupt, code));
                    let reason = match reply.as_ref().err().map(String::as_str) {
                        Some(UNCONFIRMED_DELIVERY) => UNCONFIRMED_DELIVERY,
                        Some("trial_claude_write_timeout") => "trial_claude_write_timeout",
                        _ => LOST,
                    };
                    let _ = result.send(reply);
                    if wire.lease.is_none() { break Some(reason); }
                }
            }
        };
        inbox.close();
        let stopped = wire.close_for_view(|turn, notices, cancelled| {
            let _ = self.publish_cancelled(tab, &peer, cancelled);
            let _ = self.publish_claude(tab, &peer, turn, notices);
        }).await;
        {
            let mut state = self.lock();
            let Inner { direct, placements, .. } = &mut *state;
            if let Some(live) = direct.live.get_mut(&tab).filter(|l| l.port == Port::Claude && l.reference.generation == peer.generation) {
                if let Some(turn) = live.last_active() {
                    // End the local row without claiming the CLI finished.
                    peer.publish(placements, live, Some(turn), Notice::TurnCompleted { status: "unknown".into() });
                }
            }
        }
        // Publish recovery only after the transcript writer has processed
        // our last row. It does not need the coordinator lock.
        let saved = match peer.transcripts.clone() {
            Some(writer) => matches!(tokio::task::spawn_blocking(move || writer.wait_for_rows()).await, Ok(Ok(()))),
            None => false,
        };
        let mut state = self.lock();
        let Inner { direct, placements, store, .. } = &mut *state;
        if direct.live.get(&tab).is_some_and(|l| l.port == Port::Claude && l.reference.generation == peer.generation) {
            let live = direct.live.remove(&tab).unwrap();
            let data = store.as_ref().and_then(|store| store.view().ok());
            let agent = live.claude.as_ref().map_or(AgentKind::Claude, |c| c.snapshot.agent());
            let gone = data.is_some_and(|data| !data.children.contains_key(&claude_child::slot_of(agent, tab)));
            if let Some(code) = stopped.err().or(reason).or_else(|| (!saved).then_some("trial_store_unavailable"))
                .or_else(|| (!gone).then(|| stop_unconfirmed(agent))) {
                direct.resume_errors.insert(tab, if gone { code } else { stop_unconfirmed(agent) });
                direct.recovery_generations.insert(tab, peer.generation);
                if let Some(screen) = peer.screen.as_ref() {
                    if placements.current(&live.binding.window, live.binding.placement) {
                        screen.recovery(&live.binding.window, &json!({"claudeRecovery":{
                            "generation":peer.generation, "phase":if gone {"stopped"} else {"failed"}, "tabs":[tab]
                        }}));
                    }
                }
            }
        }
        drop(state);
        self.0.stopped.notify_all();
        drop(halt);
    }

    pub(super) async fn close_claude(&self, tab: Uuid, operation: Uuid) -> Result<(), String> {
        let signal = {
            let state = self.lock();
            let close = state.close.as_ref().filter(|plan| plan.operation() == operation).ok_or("trial_close_changed")?;
            close.verify_trial_target(tab, &state.placements)?;
            state.direct.live.get(&tab).and_then(|live| live.claude.as_ref()).map(|c| c.stop.clone())
        };
        if let Some(signal) = signal {
            signal.send_replace(true);
            signal.closed().await;
        }
        let state = self.lock();
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
        let agent = data.claude_port_agent(tab);
        if state.direct.live.contains_key(&tab) || data.children.contains_key(&claude_child::slot_of(agent, tab)) {
            return Err(stop_unconfirmed(agent).into());
        }
        Ok(())
    }
}

// A stop belongs to one slot and one observed launch. The synchronous
// lifecycle worker never waits while holding the coordinator lock.
impl Direct {
    pub(in crate::agent_wire) fn claude_writers(&self) -> Vec<(ChildSlot, Uuid)> {
        self.live.iter().filter_map(|(tab, live)| {
            if live.port != Port::Claude { return None; }
            let claude = live.claude.as_ref()?;
            Some((claude_child::slot_of(claude.snapshot.agent(), *tab), claude.operation))
        }).collect()
    }

    pub(in crate::agent_wire) fn holds_claude(&self, slot: ChildSlot, operation: Uuid, generation: Uuid) -> bool {
        let crate::agent_wire::slots::SlotKey::Conversation(tab) = slot.key else { return false };
        self.live.get(&tab).is_some_and(|live| {
            live.port == Port::Claude && live.reference.generation == generation
                && live.claude.as_ref().is_some_and(|c| c.operation == operation && c.snapshot.agent() == slot.agent)
        })
    }
}

impl Coordinator {
    pub(in crate::agent_wire) fn stop_claude_slot(&self, slot: ChildSlot, operation: Uuid) -> Result<(), &'static str> {
        let refused = stop_unconfirmed(slot.agent);
        let crate::agent_wire::slots::SlotKey::Conversation(tab) = slot.key else { return Err(refused) };
        let mut state = self.lock();
        let data = state.store.as_ref().ok_or("trial_store_unavailable")?.last_known();
        let Some(live) = state.direct.live.get(&tab) else {
            return if data.children.contains_key(&slot) { Err(refused) } else { Ok(()) };
        };
        // The owner may have retired the child and still be flushing its
        // last transcript rows. Wait for that same opening to disappear.
        if !state.direct.holds_claude(slot, operation, live.reference.generation)
            || data.children.get(&slot).is_some_and(|child| {
                child.operation != operation || child.generation != live.reference.generation
            })
        {
            return Err(refused);
        }
        live.claude.as_ref().ok_or(refused)?.stop.send_replace(true);
        // Allow the transcript barrier (30s) in addition to interrupt and process exit.
        let deadline = Instant::now() + crate::agent_wire::CANCEL_WAIT + std::time::Duration::from_secs(50);
        loop {
            if !state.direct.live.contains_key(&tab) {
                let ledger = state.store.as_ref().ok_or("trial_store_unavailable")?.last_known();
                return if ledger.children.contains_key(&slot) { Err(refused) } else { Ok(()) };
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() { return Err(refused); }
            state = self.0.stopped.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    async fn reap_claude(&self, starting: &Starting, label: &str, placement: PlacementRef) -> Result<(), String> {
        let agent = starting.record.agent;
        let slot = claude_child::slot_of(agent, starting.record.tab);
        let operation = {
            let state = self.lock();
            starting.validate(&state, label, placement)?;
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let Some(child) = store.view()?.children.get(&slot) else { return Ok(()) };
            if !store.slot_from_earlier_boot(slot)
                && !state.unstopped.iter().any(|(s, op, _)| *s == slot && *op == child.operation) {
                return Err(stop_unconfirmed(agent).into());
            }
            child.operation
        };
        let coordinator = self.clone();
        tokio::task::spawn_blocking(move || coordinator.stop_earlier_child(slot, operation))
            .await.map_err(|_| stop_unconfirmed(agent))??;
        starting.validate(&self.lock(), label, placement).map(|_| ())
    }
}
