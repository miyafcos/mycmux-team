//! The children of Gemini (`agy acp --stdio`) and Grok (`grok agent stdio`): where they are found, how
//! they are started, recorded and counted, the handshake, and how every way mycmux stops things stops
//! them (DESIGN-C3 §3.2, §4.2; C3a step 4, decisions D8, D14, D15, D18 to D22, D28).
//!
//! Gemini has one shared child (`SlotKey::Shared`); Grok has one per conversation
//! (`SlotKey::Conversation`). Both count in one pool of two (`capacity`). A child is recorded in the
//! ledger by its slot before it starts (`Prepared`, `Spawning`) and with its pid and start time once it
//! runs (`Observed`), is put in a Windows job right after it starts, and speaks ACP over its stdin and
//! stdout (`Dialect::Acp`). Opening a conversation on a child is `direct::acp` (step 5); the screen starts
//! one (step 6), now that `agents::AVAILABLE` lists Gemini and Grok (D18).

use super::acp_port::{self, Agent};
use super::capacity;
use super::child_command;
use super::connection;
use super::direct::acp::AcpPeer;
use super::port::Port;
use super::rpc::{self, Rpc};
use super::slots::{AgentKind, ChildSlot, SlotKey};
use super::store::{ChildIntent, Phase};
use super::tree_stop;
use super::{earlier_stop_wait, stop_unconfirmed, stop_waiting, Coordinator, StoppingSlot};
use serde_json::Value;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncRead, AsyncWrite};
use uuid::Uuid;

/// Where the child runs (D15): a folder of mycmux's own beside the ledger, never a conversation's.
const WORK_FOLDER: &str = "acp-cwd";

/// The most bytes of what the handshake's reply tells about the models that are kept (D25).
const MAX_GREETING_BYTES: usize = 64 * 1024;

/// What a joined job or the like holds until the child is stopped; letting it go closes the job.
pub(super) type Job = Box<dyn Send>;
type Reader = Box<dyn AsyncRead + Unpin + Send>;
type Writer = Box<dyn AsyncWrite + Unpin + Send>;
/// Puts a started child in the job that ends it with mycmux (D22). `None` is a child that has no process
/// handle (a test's fake child).
type Enclose = dyn Fn(Option<&tokio::process::Child>) -> Result<Job, &'static str> + Send + Sync;

/// A child started: its process (when there is a handle), its pid and start time as the ledger records
/// them, and the two ends of its stdio.
pub(super) struct Started {
    pub(super) child: Option<tokio::process::Child>,
    pub(super) pid: u32,
    pub(super) birth: u64,
    pub(super) reader: Reader,
    pub(super) writer: Writer,
}

/// How a child is started: the real one runs the command; a test gives a fake child that answers over a
/// pipe (and a fake job).
pub(super) struct Launch {
    pub(super) start: Box<dyn FnOnce() -> Result<Started, &'static str> + Send>,
    pub(super) enclose: Box<Enclose>,
    /// What the system has free, for the memory check (`capacity`); `None` refuses nothing.
    pub(super) available_mib: Option<u64>,
}

impl Launch {
    pub(super) fn real(mut command: tokio::process::Command) -> Self {
        Self {
            start: Box::new(move || start_process(&mut command)),
            enclose: Box::new(enclose_in_job),
            available_mib: capacity::available_mib(),
        }
    }
}

/// Start the process and read what the ledger records about it. A process that cannot be shown to run is
/// ended here, with what it started, so nothing is left behind unrecorded.
fn start_process(command: &mut tokio::process::Command) -> Result<Started, &'static str> {
    let mut child = command.spawn().map_err(|_| "trial_child_not_spawned")?;
    let (Some(pid), Some(writer), Some(reader)) = (child.id(), child.stdin.take(), child.stdout.take()) else {
        return Err(discard(child));
    };
    let alive = child.try_wait().is_ok_and(|status| status.is_none());
    match connection::birth(pid) {
        Some(birth) if alive => Ok(Started { child: Some(child), pid, birth, reader: Box::new(reader), writer: Box::new(writer) }),
        _ => Err(discard(child)),
    }
}

fn discard(mut child: tokio::process::Child) -> &'static str {
    if let Some(pid) = child.id() {
        crate::util::process::kill_tree(pid);
    }
    let _ = child.start_kill();
    // Nothing records this child. Say it did not start only once it is seen to have ended.
    for _ in 0..50 {
        match child.try_wait() {
            Ok(Some(_)) => return "trial_child_not_spawned",
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(_) => break,
        }
    }
    "trial_process_unconfirmed"
}

/// Windows: the child joins a job that ends it and what it starts when the job is closed, and when mycmux
/// ends however it ends (D22). Elsewhere the process group does that (`child_command`).
fn enclose_in_job(child: Option<&tokio::process::Child>) -> Result<Job, &'static str> {
    let child = child.ok_or("trial_process_unconfirmed")?;
    #[cfg(windows)]
    {
        let job = crate::util::process::KillOnCloseJob::new().map_err(|_| "trial_process_unconfirmed")?;
        if !child.raw_handle().is_some_and(|process| job.assign(process).is_ok()) {
            return Err("trial_process_unconfirmed");
        }
        Ok(Box::new(job))
    }
    #[cfg(not(windows))]
    {
        let _ = child;
        Ok(Box::new(()))
    }
}

/// What the handshake's reply tells that a conversation needs later (D16, D25).
#[derive(Clone, Debug, Default)]
pub(super) struct Greeting {
    /// The agent can close a session (`session/close`): Gemini says so; closing a conversation reads it (5i, D16).
    pub(super) session_close: bool,
    /// The models the agent lists (`_meta.modelState`), when it lists them: a conversation holds them until the
    /// reply of its own session lists others (D25; a resumed one is shown with them before its reply comes).
    pub(super) models: Value,
}

fn greeting_of(reply: &Value) -> Greeting {
    let models = &reply["_meta"]["modelState"];
    Greeting {
        session_close: !reply["agentCapabilities"]["sessionCapabilities"]["close"].is_null(),
        models: if serde_json::to_vec(models).is_ok_and(|bytes| bytes.len() <= MAX_GREETING_BYTES) { models.clone() } else { Value::Null },
    }
}

/// One ACP child of this boot and its connection (D8).
pub(super) struct AcpConnection {
    // The map's key and the peer already say which slot and agent this is; the fields are kept for the
    // back half (5g reads them when a connection is replaced) and for the tests.
    #[allow(dead_code)]
    pub(super) slot: ChildSlot,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) agent: Agent,
    pub(super) generation: Uuid,
    /// The ledger record's operation: only that record is dropped when the child stops.
    pub(super) operation: Uuid,
    pub(super) pid: u32,
    pub(super) birth: u64,
    pub(super) rpc: Arc<Rpc>,
    /// The process handle, taken while a stop waits for the child to end.
    pub(super) child: Option<tokio::process::Child>,
    /// Let go when the child is stopped (Windows: closes the job).
    pub(super) job: Option<Job>,
    pub(super) version: Option<String>,
    /// The version is the one the shapes were checked with (`acp_port::verified_version`).
    pub(super) verified: bool,
    /// The reply to the handshake speaks the protocol version the shapes were checked with.
    pub(super) protocol_ok: bool,
    /// The handshake is done.
    pub(super) ready: bool,
    /// The connection lost its frames: this child only (D19).
    pub(super) uncertain: bool,
    /// The handshake is under way; a stop waits for it (`stop_waiting`).
    pub(super) preparing: Option<Uuid>,
    /// This child's slot and memory in `capacity`, given back when the connection goes.
    pub(super) reservation: Option<capacity::Reservation>,
    pub(super) greeting: Greeting,
    /// What the child's frames are given to (its notices and requests, `direct::acp`).
    pub(super) peer: Arc<AcpPeer>,
    /// Grok's last `_x.ai/session/setup` phase, which belongs to the connection (D29).
    pub(super) setup: Option<String>,
}

impl AcpConnection {
    /// The connection lost its frames, or never finished the handshake and nothing is finishing it.
    pub(super) fn is_broken(&self) -> bool {
        self.rpc.failure().is_some() || !self.ready && self.preparing.is_none()
    }
}

impl super::direct::Direct {
    /// The connection of `slot` (the child of `generation`) lost its frames. Only that slot is marked: the
    /// other children, and Codex's, are not unsure of anything (D19).
    pub(super) fn mark_slot_uncertain(&mut self, slot: ChildSlot, generation: Uuid) {
        if let Some(connection) = self.acp.get_mut(&slot).filter(|connection| connection.generation == generation) {
            connection.uncertain = true;
        }
    }
}

impl super::direct::Direct {
    /// For the last window's close: whether a handshake is under way for the connection of `slot`; `None`
    /// when this boot holds no connection for it.
    pub(super) fn acp_preparing(&self, slot: ChildSlot) -> Option<bool> {
        self.acp.get(&slot).map(|connection| connection.preparing.is_some())
    }
}

pub(super) fn agent_kind(agent: Agent) -> AgentKind {
    match agent {
        Agent::Gemini => AgentKind::Gemini,
        Agent::Grok => AgentKind::Grok,
    }
}

pub(super) fn acp_agent(kind: AgentKind) -> Option<Agent> {
    match kind {
        AgentKind::Gemini => Some(Agent::Gemini),
        AgentKind::Grok => Some(Agent::Grok),
        AgentKind::Codex | AgentKind::Claude | AgentKind::ClaudeCodex => None,
    }
}

fn slot_key(agent: Agent, conversation: Uuid) -> SlotKey {
    match agent {
        Agent::Gemini => SlotKey::Shared,
        Agent::Grok => SlotKey::Conversation(conversation),
    }
}

/// The slot of the child that serves `conversation`: Gemini's one shared child, Grok's own (D14).
pub(super) fn child_slot(agent: Agent, conversation: Uuid) -> ChildSlot {
    ChildSlot { agent: agent_kind(agent), key: slot_key(agent, conversation) }
}

/// Where an agent was found, and the search path it runs with.
pub(super) struct Located {
    pub(super) image: PathBuf,
    pub(super) search: OsString,
}

fn missing(agent: Agent) -> &'static str {
    match agent {
        Agent::Gemini => "trial_agent_missing_gemini",
        Agent::Grok => "trial_agent_missing_grok",
    }
}

/// The search path the agent is looked for in and runs with: on Windows the same as Codex's; on a Mac
/// the login shell's PATH when it was read, else this process's.
fn search_path() -> Option<OsString> {
    #[cfg(target_os = "macos")]
    if let Some(path) = crate::commands::shell::cached_login_shell_path().filter(|path| !path.is_empty()) {
        return Some(OsString::from(path));
    }
    connection::path()
}

pub(super) fn locate(agent: Agent) -> Result<Located, &'static str> {
    let search = search_path().ok_or(missing(agent))?;
    locate_in(agent, &search)
}

/// The agent's own program in `search`: an absolute directory's `agy` / `grok` (`.exe` on Windows) that is
/// a native executable (`connection::native_image`), never a script or a wrapper.
pub(super) fn locate_in(agent: Agent, search: &OsStr) -> Result<Located, &'static str> {
    let program = match agent {
        Agent::Gemini => "agy",
        Agent::Grok => "grok",
    };
    let file = if cfg!(windows) { format!("{program}.exe") } else { program.to_owned() };
    for directory in std::env::split_paths(search).filter(|directory| directory.is_absolute()) {
        if let Some(image) = connection::native_image(&directory.join(&file)) {
            return Ok(Located { image, search: search.to_owned() });
        }
    }
    Err(missing(agent))
}

/// Where agy's log goes: nowhere (it would otherwise write beside the person's own sessions).
const NULL_FILE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// The arguments of the child (DESIGN-C3 §4.2, the first check §2).
pub(super) fn args(agent: Agent) -> &'static [&'static str] {
    match agent {
        Agent::Gemini => &["acp", "--stdio", "--disable-telemetry", "--app-data-dir", "antigravity-cli", "--log-file", NULL_FILE],
        Agent::Grok => &["--no-auto-update", "--permission-mode", "auto", "agent", "--no-leader", "stdio"],
    }
}

/// The names the child is given beyond what it inherits (`child_command::added_names` lists them).
pub(super) fn added(agent: Agent) -> &'static [(&'static str, &'static str)] {
    match agent {
        Agent::Gemini => &[("AGY_CLI_DISABLE_AUTO_UPDATE", "1"), ("GEMINI_CLI_NO_RELAUNCH", "1"), ("NO_COLOR", "1")],
        Agent::Grok => &[],
    }
}

/// The folder the child runs in (D15).
pub(super) fn work_folder(ledger_directory: &Path) -> Result<PathBuf, &'static str> {
    const UNAVAILABLE: &str = "trial_acp_work_folder_unavailable";
    let folder = ledger_directory.join(WORK_FOLDER);
    match std::fs::create_dir(&folder) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(UNAVAILABLE),
    }
    // A plain directory, not a link that leads somewhere else.
    super::store::directory(&folder).map_err(|_| UNAVAILABLE)?;
    dunce::canonicalize(&folder).map_err(|_| UNAVAILABLE)
}

pub(super) fn command(agent: Agent, located: Located, cwd: &Path) -> Result<tokio::process::Command, &'static str> {
    command_with(agent, located, cwd, args(agent))
}

fn command_with(agent: Agent, located: Located, cwd: &Path, args: &[&str]) -> Result<tokio::process::Command, &'static str> {
    child_command::command(child_command::Child {
        agent: agent_kind(agent), image: &located.image, args, cwd, search: Some(located.search),
        added: added(agent), group_leader: true, codex_home: None,
    })
}

fn give_back(reservation: Option<capacity::Reservation>) {
    drop(reservation);
}

impl Coordinator {
    pub(super) fn acp_command(&self, agent: Agent, located: Located) -> Result<tokio::process::Command, &'static str> {
        let directory = self.lock().store.as_ref().ok_or("trial_store_unavailable")?.directory().to_owned();
        let cwd = work_folder(&directory)?;
        command(agent, located, &cwd)
    }

    /// Find the agent, start its child in its slot, and shake hands with the agent's own program. Nothing
    /// calls it: a conversation opens through `open_acp`, which takes its launch from the caller (the tests give
    /// a fake child), and `start_acp` finds the program and builds its launch for it (`spawn_acp_with`).
    #[allow(dead_code)]
    pub(super) async fn spawn_acp(&self, slot: ChildSlot) -> Result<(), String> {
        let agent = acp_agent(slot.agent).ok_or("trial_agent_unsupported")?;
        let located = locate(agent)?;
        let command = self.acp_command(agent, located)?;
        self.spawn_acp_with(slot, Launch::real(command)).await
    }

    /// Start the child of `slot` with `launch`, record it, count it, join it to the job, and shake hands.
    /// Whatever fails after the child started stops it, drops its record and gives its slot back.
    pub(super) async fn spawn_acp_with(&self, slot: ChildSlot, launch: Launch) -> Result<(), String> {
        let agent = acp_agent(slot.agent).ok_or("trial_agent_unsupported")?;
        let Launch { start, enclose, available_mib } = launch;
        // A connection of this slot that is lost, or never became ready, goes first (this slot's reap).
        if self.lock().direct.acp.get(&slot).is_some_and(AcpConnection::is_broken) {
            self.stop_acp_blocking(slot).await?;
        }
        let (generation, operation) = (Uuid::new_v4(), Uuid::new_v4());
        let reservation = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some() {
                return Err(state.busy().into());
            }
            if state.direct.acp.contains_key(&slot) || state.stopping.contains(&slot) {
                return Err("trial_child_already_running".into());
            }
            // A record the ledger still holds for the slot is an earlier boot's child, or one not shown to have stopped.
            if state.store.as_ref().ok_or("trial_store_unavailable")?.view()?.children.contains_key(&slot) {
                return Err(stop_unconfirmed(slot.agent).into());
            }
            let reservation = state.reservations.reserve(agent_kind(agent), 0, available_mib)?;
            let intent = ChildIntent {
                operation, generation, phase: Phase::Prepared, targets: Vec::new(), boot_session: connection::os_boot(),
            };
            let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
            store.edit(|data| { data.set_child(slot, Some(intent)); Ok(()) })?;
            store.edit(|data| {
                if let Some(record) = data.child_mut(slot) { record.phase = Phase::Spawning; }
                Ok(())
            })?;
            reservation
        };
        let Started { child, pid, birth, reader, writer } = match start() {
            Ok(started) => started,
            Err(code) => {
                let _ = self.forget_child(slot, operation);
                give_back(Some(reservation));
                return Err(code.into());
            }
        };
        // The child joins the job straight after it starts, before the ledger is written (D22: what it
        // starts in the short time between is the one thing the job may miss).
        let job = match enclose(child.as_ref()) {
            Ok(job) => job,
            Err(code) => {
                self.abandon(slot, operation, pid, birth, child, None, reservation).await;
                return Err(code.into());
            }
        };
        let observed = self.lock().store.as_mut().ok_or("trial_store_unavailable").and_then(|store| store.edit(|data| {
            if let Some(record) = data.child_mut(slot).filter(|record| record.operation == operation) {
                record.phase = Phase::Observed { pid, birth };
            }
            Ok(())
        }));
        if let Err(code) = observed {
            self.abandon(slot, operation, pid, birth, child, Some(job), reservation).await;
            return Err(code.into());
        }
        let (screen, transcripts) = {
            let state = self.lock();
            (state.screen.clone(), state.store.as_ref().map(|store| store.transcripts().clone()))
        };
        let peer = Arc::new(AcpPeer::new(Arc::downgrade(&self.0), slot, generation, screen, transcripts));
        let rpc = make_rpc(generation, agent, reader, writer, peer.clone());
        let preparation = Uuid::new_v4();
        self.lock().direct.acp.insert(slot, AcpConnection {
            slot, agent, generation, operation, pid, birth, rpc: rpc.clone(), child, job: Some(job), version: None,
            verified: false, protocol_ok: false, ready: false, uncertain: false, preparing: Some(preparation),
            reservation: Some(reservation), greeting: Greeting::default(), peer, setup: None,
        });
        let _mark = AcpPreparingMark { coordinator: self, slot, preparation };
        self.finish_acp(slot, agent, &rpc, generation).await
    }

    /// The handshake. A failure stops the child, which drops its record, its connection and its slot.
    async fn finish_acp(&self, slot: ChildSlot, agent: Agent, rpc: &Arc<Rpc>, generation: Uuid) -> Result<(), String> {
        let (method, params) = acp_port::initialize(agent, &mycmux_version());
        let reply = match rpc.handshake(method, params).await {
            Ok(reply) => reply,
            Err(failure) => {
                let message = failure.message_for(rpc::Dialect::Acp(agent).name());
                self.fail_acp(slot, generation).await;
                return Err(message);
            }
        };
        // What the reply says is kept, and none of it refuses the child (D13: an unchecked version is shown, not refused).
        let version = acp_port::version(agent, &reply);
        let verified = acp_port::verified_version(agent, version.as_deref());
        let protocol_ok = acp_port::protocol_matches(&reply);
        let greeting = greeting_of(&reply);
        let mut state = self.lock();
        let Some(connection) = state.direct.acp.get_mut(&slot).filter(|connection| Arc::ptr_eq(&connection.rpc, rpc)) else {
            return Err("trial_connection_unconfirmed".into());
        };
        connection.version = version;
        connection.verified = verified;
        connection.protocol_ok = protocol_ok;
        connection.greeting = greeting;
        connection.ready = true;
        connection.preparing = None;
        if let Some(reservation) = connection.reservation.as_mut() {
            reservation.started();
        }
        Ok(())
    }

    /// The handshake failed: nothing waits for it any more, so the child can be stopped.
    async fn fail_acp(&self, slot: ChildSlot, generation: Uuid) {
        if let Some(connection) = self.lock().direct.acp.get_mut(&slot).filter(|connection| connection.generation == generation) {
            connection.preparing = None;
        }
        let _ = self.stop_acp_blocking(slot).await;
    }

    /// A child that started but cannot be used (no job, no pid recorded): stop it by its pid and start time,
    /// and drop its record unless it is not shown to have stopped. Its slot in `capacity` is given back only
    /// when it is shown to have stopped: one that may still run keeps the slot taken (`Inner::unstopped`)
    /// until its record is forgotten, so the pool never counts fewer children than run.
    async fn abandon(
        &self, slot: ChildSlot, operation: Uuid, pid: u32, birth: u64, child: Option<tokio::process::Child>, job: Option<Job>,
        reservation: capacity::Reservation,
    ) {
        let coordinator = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            drop(job);
            let processes = coordinator.lock().processes.clone();
            let outcome = tree_stop::stop_recorded(&*processes, pid, birth, processes.wait());
            drop(child);
            if outcome == tree_stop::TreeStop::Unconfirmed {
                coordinator.lock().unstopped.push((slot, operation, reservation));
            } else {
                let _ = coordinator.forget_child(slot, operation);
                give_back(Some(reservation));
            }
        }).await;
    }

    /// `stop_acp_slot` on a blocking thread: a stop waits for the child to end.
    pub(super) async fn stop_acp_blocking(&self, slot: ChildSlot) -> Result<(), String> {
        let coordinator = self.clone();
        tokio::task::spawn_blocking(move || coordinator.stop_acp_slot(slot)).await
            .map_err(|_| String::from("trial_lifecycle_failed"))?
            .map_err(String::from)
    }

    /// Stop the child in `slot` and drop its record, its connection and its slot (D28). One party stops a
    /// slot at a time: one that comes while another stops it waits for that stop and does not send anything.
    /// A handshake under way is waited for (`stop_waiting`). A child that is not shown to have stopped keeps
    /// its record, its connection and its slot (`stop_unconfirmed`), and the next stop tries again. Windows
    /// closes the job first (it ends the tree); every system then checks the pid and start time.
    pub(super) fn stop_acp_slot(&self, slot: ChildSlot) -> Result<(), &'static str> {
        let mut state = self.lock();
        let deadline = Instant::now() + earlier_stop_wait(&*state.processes);
        let mut waited = false;
        while state.stopping.contains(&slot) {
            waited = true;
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(stop_unconfirmed(slot.agent));
            }
            state = self.0.stopped.wait_timeout(state, left).unwrap_or_else(|error| error.into_inner()).0;
        }
        let Some(connection) = state.direct.acp.get_mut(&slot) else { return Ok(()); };
        if waited {
            return Err(stop_unconfirmed(slot.agent));
        }
        if connection.preparing.is_some() {
            return Err(stop_waiting(slot.agent));
        }
        let (pid, birth, operation) = (connection.pid, connection.birth, connection.operation);
        let (job, child) = (connection.job.take(), connection.child.take());
        state.stopping.insert(slot);
        let processes = state.processes.clone();
        drop(state);
        let _owner = StoppingSlot { coordinator: self, slot };
        drop(job);
        if tree_stop::stop_recorded(&*processes, pid, birth, processes.wait()) == tree_stop::TreeStop::Unconfirmed {
            if let Some(connection) = self.lock().direct.acp.get_mut(&slot) {
                connection.child = child;
            }
            return Err(stop_unconfirmed(slot.agent));
        }
        drop(child);
        let mut state = self.lock();
        let removed = state.direct.acp.remove(&slot);
        // The conversations that were on this child go with it (their records stay, for the next step to reopen).
        state.direct.forget_acp_conversations(slot);
        let exiting = state.lifecycle.is_some() && state.switching.is_none();
        let forgotten = state.store.as_mut().ok_or("trial_store_unavailable").and_then(|store| {
            if exiting { return store.record_stopped(slot, operation); }
            store.edit(|data| {
                if data.children.get(&slot).is_some_and(|record| record.operation == operation) {
                    data.set_child(slot, None);
                }
                Ok(())
            })
        });
        drop(state);
        give_back(removed.and_then(|mut connection| connection.reservation.take()));
        forgotten
    }

    /// Every child of Gemini and Grok that no handshake is under way for (the last window's close, D20).
    pub(super) fn stop_idle_acp(&self) -> Result<(), &'static str> {
        let slots: Vec<ChildSlot> = self.lock().direct.acp.iter()
            .filter(|(_, connection)| connection.preparing.is_none()).map(|(slot, _)| *slot).collect();
        for slot in slots {
            self.stop_acp_slot(slot)?;
        }
        Ok(())
    }

    /// The children whose connection is lost or never became ready, each by its own slot: Codex's child and the
    /// other slots are not touched.
    // Called by `open_acp` after its gate and by `Lifecycle::acquire_for_with`, the two places Codex's `reap_broken` is
    // called from (there is no periodic sweep for Codex either).
    pub(super) fn reap_broken_acp(&self) {
        let slots: Vec<ChildSlot> = self.lock().direct.acp.iter()
            .filter(|(_, connection)| connection.is_broken()).map(|(slot, _)| *slot).collect();
        for slot in slots {
            let _ = self.stop_acp_slot(slot);
        }
    }
}

/// The mark of one handshake: let go when its future ends, however it ends, and only if it is still this one's.
struct AcpPreparingMark<'a> {
    coordinator: &'a Coordinator,
    slot: ChildSlot,
    preparation: Uuid,
}

impl Drop for AcpPreparingMark<'_> {
    fn drop(&mut self) {
        let mut state = self.coordinator.lock();
        if let Some(connection) = state.direct.acp.get_mut(&self.slot).filter(|connection| connection.preparing == Some(self.preparation)) {
            connection.preparing = None;
        }
    }
}

/// mycmux's own version, as the handshake tells it (the one place the build gives it, `codex_schema`).
fn mycmux_version() -> String {
    super::codex_schema::initialize_params()["clientInfo"]["version"].as_str().unwrap_or("unknown").to_owned()
}

/// The connection of one child's stdio. Tests give it a short limit for the handshake.
fn make_rpc(generation: Uuid, agent: Agent, reader: Reader, writer: Writer, peer: Arc<AcpPeer>) -> Arc<Rpc> {
    let dialect = Port::Acp(agent).dialect().expect("ACP uses JSON-RPC");
    #[cfg(test)]
    {
        Rpc::spawn_for_test(generation, dialect, reader, writer, peer, std::time::Duration::from_secs(2))
    }
    #[cfg(not(test))]
    {
        Rpc::spawn(generation, dialect, reader, writer, peer)
    }
}

#[cfg(test)]
mod tests {
    use super::super::lifecycle_tests::boot;
    use super::super::tree_stop::fake::{Ends, FakeProcesses};
    use super::super::{close, native_stop, Lifecycle, PlacementRef, Trial};
    use super::*;
    use crate::window_registry::WindowFragment;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

    const GEMINI_UNCONFIRMED: &str = "trial_conversation_stop_unconfirmed_gemini";
    const GROK_UNCONFIRMED: &str = "trial_conversation_stop_unconfirmed_grok";
    const GEMINI_WAITING: &str = "trial_conversation_stop_waiting_gemini";
    const GROK_WAITING: &str = "trial_conversation_stop_waiting_grok";
    const LIMIT: &str = "trial_conversation_limit_acp:2";

    // ---- a boot, a fake child and the agent's side of its pipe ----------------------------------

    struct World {
        _runtime: tempfile::TempDir,
        coordinator: Coordinator,
        processes: Arc<FakeProcesses>,
    }

    /// A boot that sees `living` as the processes of the system.
    fn world(living: &[(u32, u64, Ends)]) -> World {
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
        let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let processes = Arc::new(FakeProcesses::with(living));
        let coordinator = Coordinator::build(&trial, processes.clone()).unwrap();
        World { _runtime: runtime, coordinator, processes }
    }

    /// The agent's side of the pipe.
    struct Side {
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
    }

    impl Side {
        async fn frame(&mut self) -> Value {
            let mut line = String::new();
            self.reader.read_line(&mut line).await.unwrap();
            serde_json::from_str(&line).unwrap()
        }

        async fn send(&mut self, frame: Value) {
            let mut bytes = serde_json::to_vec(&frame).unwrap();
            bytes.push(b'\n');
            self.writer.write_all(&bytes).await.unwrap();
        }

        /// Reads the handshake and answers it with the result, or with the error; gives back the request.
        async fn answer(mut self, result: Result<Value, Value>) -> (Self, Value) {
            let request = self.frame().await;
            let reply = match result {
                Ok(result) => json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result}),
                Err(error) => json!({"jsonrpc": "2.0", "id": request["id"].clone(), "error": error}),
            };
            self.send(reply).await;
            (self, request)
        }
    }

    struct Release(Arc<AtomicBool>);

    impl Drop for Release {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    /// What a fake child's start and job saw.
    #[derive(Clone, Default)]
    struct Probes {
        enclosed: Arc<AtomicUsize>,
        released: Arc<AtomicBool>,
        /// The ledger's phase of the slot when the start ran and when the job was joined.
        phases: Arc<Mutex<Vec<(&'static str, Option<Phase>)>>>,
    }

    fn fake(pid: u32, birth: u64) -> (Launch, Side, Probes) {
        fake_in(None, pid, birth)
    }

    /// A fake child whose start and job read the ledger of `spy`'s slot when they run.
    fn fake_in(spy: Option<(Coordinator, ChildSlot)>, pid: u32, birth: u64) -> (Launch, Side, Probes) {
        let (near, far) = tokio::io::duplex(1 << 16);
        let (reader, writer) = tokio::io::split(near);
        let (far_reader, far_writer) = tokio::io::split(far);
        let probes = Probes::default();
        let (started_probes, joined_probes, spy_start, spy_job) = (probes.clone(), probes.clone(), spy.clone(), spy);
        let launch = Launch {
            start: Box::new(move || {
                let seen = spy_start.as_ref().and_then(|(coordinator, slot)| recorded(coordinator, *slot)).map(|record| record.phase);
                started_probes.phases.lock().unwrap().push(("start", seen));
                Ok(Started { child: None, pid, birth, reader: Box::new(reader), writer: Box::new(writer) })
            }),
            enclose: Box::new(move |_child: Option<&tokio::process::Child>| -> Result<Job, &'static str> {
                let seen = spy_job.as_ref().and_then(|(coordinator, slot)| recorded(coordinator, *slot)).map(|record| record.phase);
                joined_probes.phases.lock().unwrap().push(("job", seen));
                joined_probes.enclosed.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(Release(joined_probes.released.clone())))
            }),
            available_mib: None,
        };
        (launch, Side { reader: BufReader::new(far_reader), writer: far_writer }, probes)
    }

    fn gemini_reply() -> Value {
        json!({
            "protocolVersion": 1,
            "agentInfo": {"name": "sample-agy", "version": "1.5.24"},
            "agentCapabilities": {"sessionCapabilities": {"close": {}}},
        })
    }

    fn grok_reply() -> Value {
        json!({
            "protocolVersion": 1,
            "agentInfo": {"name": "sample-grok", "version": "1.0.100"},
            "_meta": {"modelState": {"currentModelId": "sample-model", "availableModels": []}},
        })
    }

    fn shared_gemini() -> ChildSlot {
        ChildSlot { agent: AgentKind::Gemini, key: SlotKey::Shared }
    }

    fn grok_of_a_conversation() -> ChildSlot {
        ChildSlot { agent: AgentKind::Grok, key: SlotKey::Conversation(Uuid::new_v4()) }
    }

    fn agent_of(slot: ChildSlot) -> Agent {
        acp_agent(slot.agent).unwrap()
    }

    fn reply_of(slot: ChildSlot) -> Value {
        match slot.agent {
            AgentKind::Grok => grok_reply(),
            _ => gemini_reply(),
        }
    }

    fn recorded(coordinator: &Coordinator, slot: ChildSlot) -> Option<ChildIntent> {
        coordinator.lock().store.as_ref().unwrap().view().unwrap().children.get(&slot).cloned()
    }

    fn held(coordinator: &Coordinator) -> Vec<ChildSlot> {
        coordinator.lock().direct.acp.keys().copied().collect()
    }

    /// How many more children of Gemini and Grok may start now (the pool is two).
    fn free_slots(coordinator: &Coordinator) -> usize {
        let reservations = coordinator.lock().reservations.clone();
        let mut taken = Vec::new();
        while let Ok(reservation) = reservations.reserve(AgentKind::Grok, 0, None) {
            taken.push(reservation);
        }
        taken.len()
    }

    /// Opens `slot` with a fake child that answers the handshake with the agent's own sample reply.
    async fn open(coordinator: &Coordinator, slot: ChildSlot, pid: u32, birth: u64) -> (Side, Probes) {
        let (launch, side, probes) = fake(pid, birth);
        let server = tokio::spawn(side.answer(Ok(reply_of(slot))));
        coordinator.spawn_acp_with(slot, launch).await.expect("the child opens");
        let (side, _) = server.await.unwrap();
        (side, probes)
    }

    fn rpc_of(coordinator: &Coordinator, slot: ChildSlot) -> Arc<Rpc> {
        coordinator.lock().direct.acp[&slot].rpc.clone()
    }

    fn set_preparing(coordinator: &Coordinator, slot: ChildSlot, mark: Option<Uuid>) {
        coordinator.lock().direct.acp.get_mut(&slot).unwrap().preparing = mark;
    }

    // ---- the command ----------------------------------------------------------------------------

    fn envs(command: &tokio::process::Command) -> BTreeMap<String, Option<String>> {
        command.as_std().get_envs()
            .map(|(name, value)| (name.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
            .collect()
    }

    fn sample_located() -> Located {
        Located { image: PathBuf::from("agent"), search: OsString::from("sample-search") }
    }

    #[test]
    fn c3a_s4_each_agent_starts_with_its_own_arguments() {
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        assert_eq!(args(Agent::Gemini), ["acp", "--stdio", "--disable-telemetry", "--app-data-dir", "antigravity-cli", "--log-file", null]);
        assert_eq!(args(Agent::Grok), ["--no-auto-update", "--permission-mode", "auto", "agent", "--no-leader", "stdio"]);
        let folder = tempfile::tempdir().unwrap();
        for agent in [Agent::Gemini, Agent::Grok] {
            let command = command(agent, sample_located(), folder.path()).unwrap();
            let built: Vec<String> = command.as_std().get_args().map(|value| value.to_string_lossy().into_owned()).collect();
            assert_eq!(built, args(agent), "{agent:?}");
            assert_eq!(command.as_std().get_program(), OsStr::new("agent"));
            assert_eq!(command.as_std().get_current_dir(), Some(folder.path()));
        }
    }

    #[test]
    fn c3a_s4_gemini_is_given_its_three_names_grok_none_and_the_search_path_is_the_one_found() {
        let folder = tempfile::tempdir().unwrap();
        let gemini = envs(&command(Agent::Gemini, sample_located(), folder.path()).expect("agy's own names are allowed"));
        for name in ["AGY_CLI_DISABLE_AUTO_UPDATE", "GEMINI_CLI_NO_RELAUNCH", "NO_COLOR"] {
            assert_eq!(gemini.get(name), Some(&Some("1".to_owned())), "{name}");
        }
        assert_eq!(gemini.get("PATH"), Some(&Some("sample-search".to_owned())));
        let grok = envs(&command(Agent::Grok, sample_located(), folder.path()).unwrap());
        for name in ["AGY_CLI_DISABLE_AUTO_UPDATE", "GEMINI_CLI_NO_RELAUNCH", "NO_COLOR"] {
            assert_ne!(grok.get(name), Some(&Some("1".to_owned())), "Grok is given none of Gemini's names: {name}");
        }
        assert_eq!(grok.get("PATH"), Some(&Some("sample-search".to_owned())));
        assert_eq!(added(Agent::Gemini).len(), 3);
        assert!(added(Agent::Grok).is_empty());
    }

    #[test]
    fn c3a_s4_the_child_runs_in_the_acp_work_folder_beside_the_ledger_and_never_in_a_conversation_s() {
        let world = world(&[]);
        let directory = world.coordinator.lock().store.as_ref().unwrap().directory().to_owned();
        let command = world.coordinator.acp_command(Agent::Grok, sample_located()).unwrap();
        let folder = dunce::canonicalize(directory.join("acp-cwd")).expect("the folder is made");
        assert_eq!(command.as_std().get_current_dir(), Some(folder.as_path()));
        assert!(std::fs::symlink_metadata(&folder).unwrap().is_dir());
        assert!(folder.starts_with(dunce::canonicalize(&directory).unwrap()), "{folder:?} is under the ledger's folder");
        // A conversation's folder is some other place; the same work folder serves the next start.
        let conversation = tempfile::tempdir().unwrap();
        assert!(!folder.starts_with(conversation.path()));
        let again = world.coordinator.acp_command(Agent::Gemini, sample_located()).unwrap();
        assert_eq!(again.as_std().get_current_dir(), Some(folder.as_path()));
    }

    #[cfg(unix)]
    #[test]
    fn c3a_s4_a_work_folder_that_is_a_link_is_refused() {
        let world = world(&[]);
        let directory = world.coordinator.lock().store.as_ref().unwrap().directory().to_owned();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), directory.join("acp-cwd")).unwrap();
        assert_eq!(world.coordinator.acp_command(Agent::Gemini, sample_located()).err(), Some("trial_acp_work_folder_unavailable"));
    }

    #[cfg(unix)]
    fn executable(path: &Path, bytes: &[u8]) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, bytes).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn c3a_s4_only_a_native_executable_in_an_absolute_search_directory_is_used() {
        let (script, native, plain, empty) =
            (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        executable(&script.path().join("agy"), b"#!/bin/sh\nexit 0\n");
        // Mach-O 64-bit (little endian), and an ELF with no executable bit.
        executable(&native.path().join("agy"), &[0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
        std::fs::write(plain.path().join("agy"), [0x7f, b'E', b'L', b'F', 0, 0, 0, 0]).unwrap();
        let search = std::env::join_paths([
            PathBuf::from("relative-directory"), script.path().to_owned(), plain.path().to_owned(), native.path().to_owned(),
        ]).unwrap();
        let located = locate_in(Agent::Gemini, &search).expect("the native one is used");
        assert_eq!(located.image, dunce::canonicalize(native.path().join("agy")).unwrap());
        assert_eq!(located.search, search, "it runs with the path it was found in");
        // Grok has none there; once an ELF binary is, it is used.
        assert_eq!(locate_in(Agent::Grok, &search).err(), Some("trial_agent_missing_grok"));
        executable(&native.path().join("grok"), &[0x7f, b'E', b'L', b'F', 2, 1, 1, 0]);
        assert_eq!(locate_in(Agent::Grok, &search).unwrap().image, dunce::canonicalize(native.path().join("grok")).unwrap());
        // Nothing found, or no directory to look in.
        assert_eq!(locate_in(Agent::Gemini, empty.path().as_os_str()).err(), Some("trial_agent_missing_gemini"));
        assert_eq!(locate_in(Agent::Gemini, OsStr::new("")).err(), Some("trial_agent_missing_gemini"));
        assert_eq!(locate_in(Agent::Gemini, script.path().as_os_str()).err(), Some("trial_agent_missing_gemini"), "a script is not the program");
    }

    #[cfg(windows)]
    #[test]
    fn c3a_s4_only_an_exe_that_is_an_executable_is_used_on_windows() {
        let (script, native, empty) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(script.path().join("agy.cmd"), "@echo off\r\n").unwrap();
        std::fs::write(script.path().join("agy.exe"), "not a program").unwrap();
        std::fs::write(native.path().join("agy.exe"), [b'M', b'Z', 0, 0]).unwrap();
        let search = std::env::join_paths([script.path().to_owned(), native.path().to_owned()]).unwrap();
        let located = locate_in(Agent::Gemini, &search).expect("the .exe that starts with MZ is used");
        assert_eq!(located.image, dunce::canonicalize(native.path().join("agy.exe")).unwrap());
        assert_eq!(locate_in(Agent::Grok, &search).err(), Some("trial_agent_missing_grok"));
        assert_eq!(locate_in(Agent::Gemini, empty.path().as_os_str()).err(), Some("trial_agent_missing_gemini"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_discarded_child_is_not_spawned_once_it_has_ended() {
        for (program, args) in [("cmd.exe", &["/d", "/c", "exit 3"][..]), ("ping.exe", &["-n", "30", "127.0.0.1"][..])] {
            let mut command = tokio::process::Command::new(program);
            command.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            command.creation_flags(0x0800_0000);
            assert_eq!(discard(command.spawn().unwrap()), "trial_child_not_spawned", "{program}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn c3a_s4_the_child_leads_its_own_process_group_on_unix() {
        let folder = tempfile::tempdir().unwrap();
        let located = Located { image: PathBuf::from("/bin/sh"), search: std::env::var_os("PATH").unwrap_or_default() };
        let mut child = command_with(Agent::Gemini, located, folder.path(), &["-c", "sleep 30"]).unwrap()
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let pid = child.id().unwrap();
        // SAFETY: a plain query of a process group.
        let (group, ours) = unsafe { (libc::getpgid(pid as libc::pid_t), libc::getpgid(0)) };
        child.kill().await.unwrap();
        assert_eq!(group, pid as libc::pid_t, "the child leads its own group, so a stop reaches what it starts");
        assert_ne!(group, ours);
    }

    // ---- the handshake --------------------------------------------------------------------------

    #[tokio::test]
    async fn c3a_s4_the_handshake_is_marked_numbered_from_zero_and_its_reply_is_kept() {
        let mycmux = super::super::codex_schema::initialize_params()["clientInfo"]["version"].as_str().unwrap().to_owned();
        assert!(!mycmux.is_empty());
        for (slot, version) in [(shared_gemini(), "1.5.24"), (grok_of_a_conversation(), "1.0.100")] {
            let world = world(&[(7001, 71, Ends::WhenAsked)]);
            let agent = agent_of(slot);
            let (launch, side, _probes) = fake(7001, 71);
            let server = tokio::spawn(side.answer(Ok(reply_of(slot))));
            world.coordinator.spawn_acp_with(slot, launch).await.expect("the handshake succeeds");
            let (_side, request) = server.await.unwrap();
            let (method, params) = acp_port::initialize(agent, &mycmux);
            assert_eq!(request["jsonrpc"], "2.0");
            assert_eq!(request["id"], json!(0));
            assert_eq!(request["method"], method);
            assert_eq!(request["params"], params);
            let state = world.coordinator.lock();
            let connection = &state.direct.acp[&slot];
            assert!(connection.ready && connection.preparing.is_none() && !connection.uncertain && !connection.is_broken());
            assert_eq!(connection.version.as_deref(), Some(version));
            assert!(connection.verified && connection.protocol_ok);
            assert_eq!(connection.agent, agent);
            assert_eq!(connection.greeting.session_close, agent == Agent::Gemini, "only Gemini's reply says it can close a session");
            assert_eq!(connection.greeting.models.is_null(), agent == Agent::Gemini);
        }
    }

    #[tokio::test]
    async fn c3a_s4_another_protocol_or_version_is_kept_as_it_is_and_the_child_is_not_refused() {
        // (reply, version, verified, protocol matches)
        let cases = [
            (json!({"protocolVersion": 2, "agentInfo": {"version": "1.5.24"}}), Some("1.5.24"), true, false),
            (json!({"protocolVersion": 1, "agentInfo": {"version": "9.9.9"}}), Some("9.9.9"), false, true),
            (json!({"protocolVersion": 1}), None, false, true),
        ];
        for (reply, version, verified, protocol_ok) in cases {
            let world = world(&[(7001, 71, Ends::WhenAsked)]);
            let (launch, side, _probes) = fake(7001, 71);
            let server = tokio::spawn(side.answer(Ok(reply)));
            world.coordinator.spawn_acp_with(shared_gemini(), launch).await.expect("an unverified version is not refused (D13)");
            let _side = server.await.unwrap();
            let state = world.coordinator.lock();
            let connection = &state.direct.acp[&shared_gemini()];
            assert!(connection.ready);
            assert_eq!((connection.version.as_deref(), connection.verified, connection.protocol_ok), (version, verified, protocol_ok));
        }
    }

    #[tokio::test]
    async fn c3a_s4_a_handshake_that_fails_stops_the_child_drops_the_record_and_gives_the_slot_back() {
        // The agent answers with an error; the agent closes its end without answering.
        for refuses in [true, false] {
            let world = world(&[(7001, 71, Ends::WhenAsked)]);
            let slot = shared_gemini();
            let (launch, side, probes) = fake(7001, 71);
            let server = tokio::spawn(async move {
                if refuses {
                    Some(side.answer(Err(json!({"code": -32000, "message": "sample refusal"}))).await.0)
                } else {
                    let mut side = side;
                    side.frame().await;
                    None
                }
            });
            let error = world.coordinator.spawn_acp_with(slot, launch).await.expect_err("the handshake fails");
            assert!(!error.is_empty());
            let _side = server.await.unwrap();
            assert_eq!(world.processes.calls(), ["ask 7001"], "the child is asked to end");
            assert!(recorded(&world.coordinator, slot).is_none(), "its record goes");
            assert!(held(&world.coordinator).is_empty());
            assert!(probes.released.load(Ordering::SeqCst), "the job is let go");
            assert_eq!(free_slots(&world.coordinator), 2, "the slot is back");
        }
    }

    #[tokio::test]
    async fn c3a_s4_the_start_can_run_on_a_worker_thread() {
        fn assert_send<T: Send>(_: &T) {}
        let world = world(&[]);
        let (launch, _side, _probes) = fake(7001, 71);
        let future = world.coordinator.spawn_acp_with(shared_gemini(), launch);
        assert_send(&future);
        drop(future);
    }

    // ---- the ledger and the reservation ---------------------------------------------------------

    #[tokio::test]
    async fn c3a_s4_a_started_child_is_recorded_before_it_runs_and_as_observed_after_and_holds_one_slot() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        let (launch, side, probes) = fake_in(Some((world.coordinator.clone(), slot)), 7001, 71);
        let server = tokio::spawn(side.answer(Ok(gemini_reply())));
        world.coordinator.spawn_acp_with(slot, launch).await.unwrap();
        let _side = server.await.unwrap();
        // The record says "being started" before the child exists, and the job is joined before the pid is written.
        assert_eq!(*probes.phases.lock().unwrap(), [("start", Some(Phase::Spawning)), ("job", Some(Phase::Spawning))]);
        let record = recorded(&world.coordinator, slot).expect("recorded");
        assert_eq!(record.phase, Phase::Observed { pid: 7001, birth: 71 });
        assert_eq!(record.boot_session, connection::os_boot());
        assert!(record.targets.is_empty());
        {
            let state = world.coordinator.lock();
            let connection = &state.direct.acp[&slot];
            assert_eq!((connection.generation, connection.operation), (record.generation, record.operation));
            assert_eq!((connection.pid, connection.birth), (7001, 71));
            assert!(!state.store.as_ref().unwrap().slot_from_earlier_boot(slot), "this boot's child");
        }
        assert_eq!(free_slots(&world.coordinator), 1);
        // The child runs, so the memory it was expected to take is no longer set aside (`started`).
        let reservations = world.coordinator.lock().reservations.clone();
        let next = reservations.reserve(AgentKind::Grok, 0, Some(capacity::expected_mib(AgentKind::Grok) + capacity::MARGIN_MIB));
        assert!(next.is_ok(), "{:?}", next.err());
    }

    #[tokio::test]
    async fn c3a_s4_stopping_drops_the_record_the_connection_and_the_job_and_gives_the_slot_back() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
        let (_gemini_side, gemini_probes) = open(&world.coordinator, gemini, 7001, 71).await;
        let (_grok_side, _grok_probes) = open(&world.coordinator, grok, 7002, 72).await;
        assert_eq!(free_slots(&world.coordinator), 0);
        // A third child is over the limit of two, and leaves nothing.
        let third = grok_of_a_conversation();
        let (launch, _side, _probes) = fake(7003, 73);
        assert_eq!(world.coordinator.spawn_acp_with(third, launch).await.err().as_deref(), Some(LIMIT));
        assert!(recorded(&world.coordinator, third).is_none());
        assert_eq!(held(&world.coordinator), [gemini, grok]);
        assert!(!gemini_probes.released.load(Ordering::SeqCst));

        world.coordinator.stop_acp_slot(gemini).unwrap();
        assert_eq!(world.processes.calls(), ["ask 7001"]);
        assert!(recorded(&world.coordinator, gemini).is_none(), "its record goes");
        assert_eq!(held(&world.coordinator), [grok], "its connection goes, the other stays");
        assert!(recorded(&world.coordinator, grok).is_some());
        assert!(gemini_probes.released.load(Ordering::SeqCst), "the job is let go");
        assert_eq!(free_slots(&world.coordinator), 1, "its slot is back");
        assert_eq!(world.coordinator.stop_acp_slot(gemini), Ok(()), "a slot with nothing in it is stopped already");
        // The third child now opens.
        let (_third_side, _) = open(&world.coordinator, third, 7003, 73).await;
        assert_eq!(held(&world.coordinator).len(), 2);
    }

    #[tokio::test]
    async fn c3a_s4_a_stop_that_cannot_be_shown_keeps_the_record_the_connection_and_the_slot() {
        let world = world(&[(7001, 71, Ends::Never)]);
        let slot = shared_gemini();
        let (_side, _probes) = open(&world.coordinator, slot, 7001, 71).await;
        assert_eq!(world.coordinator.stop_acp_slot(slot), Err(GEMINI_UNCONFIRMED));
        assert_eq!(world.processes.calls(), ["ask 7001", "force 7001"]);
        assert!(recorded(&world.coordinator, slot).is_some(), "the record stays");
        assert_eq!(held(&world.coordinator), [slot], "the connection stays");
        assert_eq!(free_slots(&world.coordinator), 1, "the slot is still taken");
        // It ends; the next stop finds it gone and drops everything.
        world.processes.living.lock().unwrap().remove(&7001);
        assert_eq!(world.coordinator.stop_acp_slot(slot), Ok(()));
        assert!(recorded(&world.coordinator, slot).is_none());
        assert!(held(&world.coordinator).is_empty());
        assert_eq!(free_slots(&world.coordinator), 2);
    }

    #[tokio::test]
    async fn c3a_s4_a_child_that_cannot_start_or_join_the_job_leaves_no_record_and_no_slot() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        // It does not start.
        let (mut launch, _side, probes) = fake(7001, 71);
        launch.start = Box::new(|| Err("trial_child_not_spawned"));
        assert_eq!(world.coordinator.spawn_acp_with(slot, launch).await.err().as_deref(), Some("trial_child_not_spawned"));
        assert!(recorded(&world.coordinator, slot).is_none() && held(&world.coordinator).is_empty());
        assert_eq!(free_slots(&world.coordinator), 2);
        assert_eq!(probes.enclosed.load(Ordering::SeqCst), 0);
        assert!(world.processes.calls().is_empty());
        // It starts and cannot join the job: it is stopped.
        let (mut launch, _side, _probes) = fake(7001, 71);
        launch.enclose = Box::new(|_child: Option<&tokio::process::Child>| -> Result<Job, &'static str> { Err("trial_process_unconfirmed") });
        assert_eq!(world.coordinator.spawn_acp_with(slot, launch).await.err().as_deref(), Some("trial_process_unconfirmed"));
        assert_eq!(world.processes.calls(), ["ask 7001"]);
        assert!(recorded(&world.coordinator, slot).is_none() && held(&world.coordinator).is_empty());
        assert_eq!(free_slots(&world.coordinator), 2);
    }

    #[tokio::test]
    async fn c3a_s4_a_missing_program_fails_to_start_and_leaves_nothing() {
        let world = world(&[]);
        let folder = tempfile::tempdir().unwrap();
        let located = Located { image: folder.path().join("no-such-agent"), search: OsString::new() };
        let command = command_with(Agent::Gemini, located, folder.path(), &[]).unwrap();
        let mut launch = Launch::real(command);
        launch.available_mib = None;
        let slot = shared_gemini();
        assert_eq!(world.coordinator.spawn_acp_with(slot, launch).await.err().as_deref(), Some("trial_child_not_spawned"));
        assert!(recorded(&world.coordinator, slot).is_none() && held(&world.coordinator).is_empty());
        assert_eq!(free_slots(&world.coordinator), 2);
    }

    #[tokio::test]
    async fn c3a_s4_the_child_joins_the_job_right_after_it_starts_and_the_job_goes_with_the_stop() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        let (launch, side, probes) = fake(7001, 71);
        let server = tokio::spawn(side.answer(Ok(gemini_reply())));
        world.coordinator.spawn_acp_with(slot, launch).await.unwrap();
        let _side = server.await.unwrap();
        assert_eq!(probes.enclosed.load(Ordering::SeqCst), 1, "the child is put in the job once");
        assert!(world.coordinator.lock().direct.acp[&slot].job.is_some(), "the connection holds the job");
        assert!(!probes.released.load(Ordering::SeqCst));
        world.coordinator.stop_acp_slot(slot).unwrap();
        assert!(probes.released.load(Ordering::SeqCst), "the job is closed with the stop");
    }

    #[test]
    fn c3a_s4_gemini_has_one_shared_child_and_grok_one_for_each_conversation() {
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        assert_eq!(child_slot(Agent::Gemini, first), child_slot(Agent::Gemini, second));
        assert_eq!(child_slot(Agent::Gemini, first), shared_gemini());
        assert_ne!(child_slot(Agent::Grok, first), child_slot(Agent::Grok, second));
        assert_eq!(child_slot(Agent::Grok, first), ChildSlot { agent: AgentKind::Grok, key: SlotKey::Conversation(first) });
    }

    #[tokio::test]
    async fn c3a_s4_two_conversations_of_gemini_take_one_slot_and_each_of_grok_takes_its_own() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        let (_side, _probes) = open(&world.coordinator, child_slot(Agent::Gemini, first), 7001, 71).await;
        // The second conversation of Gemini finds the shared child already running.
        let (launch, _unused, _probes) = fake(7009, 79);
        assert_eq!(world.coordinator.spawn_acp_with(child_slot(Agent::Gemini, second), launch).await.err().as_deref(),
            Some("trial_child_already_running"));
        assert_eq!(free_slots(&world.coordinator), 1, "Gemini's child counts once");
        let (_grok_side, _grok_probes) = open(&world.coordinator, child_slot(Agent::Grok, first), 7002, 72).await;
        let (launch, _unused, _probes) = fake(7003, 73);
        assert_eq!(world.coordinator.spawn_acp_with(child_slot(Agent::Grok, second), launch).await.err().as_deref(), Some(LIMIT));
    }

    // ---- one slot's state is its own ------------------------------------------------------------

    #[tokio::test]
    async fn c3a_s4_a_lost_connection_makes_only_its_own_slot_uncertain_and_the_other_agent_still_starts() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (grok, gemini) = (grok_of_a_conversation(), shared_gemini());
        let (_grok_side, _p) = open(&world.coordinator, grok, 7002, 72).await;
        rpc_of(&world.coordinator, grok).lose("sample connection lost");
        assert!(world.coordinator.lock().direct.acp[&grok].uncertain, "the slot whose frames were lost is unsure");
        assert!(!world.coordinator.fixture_codex_uncertain(), "Codex's connection is not marked");
        // Gemini starts with Grok's slot unsure, and is not marked.
        let (_gemini_side, _p) = open(&world.coordinator, gemini, 7001, 71).await;
        {
            let state = world.coordinator.lock();
            assert!(!state.direct.acp[&gemini].uncertain);
            assert!(state.direct.acp[&grok].uncertain && state.direct.acp[&grok].is_broken());
        }
        // Losing Gemini's later marks Gemini's slot, and Grok's mark is as it was.
        rpc_of(&world.coordinator, gemini).lose("sample connection lost");
        assert!(world.coordinator.lock().direct.acp[&gemini].uncertain);
        assert!(!world.coordinator.fixture_codex_uncertain());
    }

    #[tokio::test]
    async fn c3a_s4_reaping_a_broken_gemini_stops_neither_codex_nor_grok() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
        let (pid, birth, generation, _transport) = attach_codex(&world.coordinator);
        let (_grok_side, _p) = open(&world.coordinator, grok, 7002, 72).await;
        let (_gemini_side, _p) = open(&world.coordinator, gemini, 7001, 71).await;
        rpc_of(&world.coordinator, gemini).lose("sample connection lost");
        world.coordinator.reap_broken_acp();
        assert_eq!(world.processes.calls(), ["ask 7001"], "only Gemini's child is asked to end");
        assert!(recorded(&world.coordinator, gemini).is_none());
        assert_eq!(held(&world.coordinator), [grok]);
        assert!(recorded(&world.coordinator, grok).is_some());
        assert!(world.coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().is_some(), "Codex's record stays");
        assert!(world.coordinator.lock().direct.holds_child(generation, pid), "Codex's handle stays");
        assert_eq!(connection::birth(pid), Some(birth), "Codex's child runs");
        let mut child = world.coordinator.lock().direct.take_child(generation).unwrap();
        child.kill().await.unwrap();
    }

    #[tokio::test]
    async fn c3a_s4_codex_s_own_stops_leave_the_connections_of_gemini_and_grok() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        let (_side, _p) = open(&world.coordinator, slot, 7001, 71).await;
        let intact = |world: &World| {
            assert_eq!(held(&world.coordinator), [slot], "the connection stays");
            assert!(recorded(&world.coordinator, slot).is_some(), "its record stays");
            assert!(world.processes.calls().is_empty(), "nothing of it is asked to end");
        };
        // The last window's stop of an idle Codex child.
        let (pid, birth, _generation, _transport) = attach_codex(&world.coordinator);
        world.coordinator.stop_idle_child().unwrap();
        assert_ne!(connection::birth(pid), Some(birth), "Codex's child is gone");
        intact(&world);
        // A failed Codex connection reaped before a reservation.
        let (pid, birth, _generation, _transport) = attach_codex(&world.coordinator);
        world.coordinator.lose_fixture_connection();
        native_stop::reap_broken(&world.coordinator, false);
        assert_ne!(connection::birth(pid), Some(birth));
        intact(&world);
        // Codex's own account switch, which stops the shared child through `stop_shared`.
        let (pid, birth, _generation, _transport) = attach_codex(&world.coordinator);
        drop(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Codex)).expect("Codex's switch stops Codex only"));
        assert_ne!(connection::birth(pid), Some(birth));
        intact(&world);
    }

    // ---- the ways mycmux stops things -----------------------------------------------------------

    #[tokio::test]
    async fn c3a_s4_quit_update_restart_and_switch_reservations_pass_and_stop_this_boot_s_acp_children() {
        type Reserve = fn(&Coordinator) -> Result<Lifecycle, String>;
        let ways: [(&str, Reserve); 3] = [
            ("update", |coordinator| Lifecycle::acquire(coordinator)),
            ("quit", |coordinator| super::super::reserve_quit(coordinator)),
            ("restart", |coordinator| Lifecycle::acquire_for_restart(coordinator)),
        ];
        for (way, reserve) in ways {
            let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
            let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
            let (_a, _p) = open(&world.coordinator, gemini, 7001, 71).await;
            let (_b, _p) = open(&world.coordinator, grok, 7002, 72).await;
            let lease = reserve(&world.coordinator).unwrap_or_else(|error| panic!("{way} holds with {error}"));
            assert_eq!(world.processes.calls(), ["ask 7001", "ask 7002"], "{way}");
            assert!(held(&world.coordinator).is_empty(), "{way}");
            assert!(world.coordinator.lock().store.as_ref().unwrap().view().unwrap().children.is_empty(), "{way}");
            assert_eq!(free_slots(&world.coordinator), 2, "{way}");
            assert!(world.coordinator.lock().lifecycle.is_some());
            drop(lease);
            assert!(world.coordinator.lock().lifecycle.is_none());
        }
    }

    #[tokio::test]
    async fn c3a_s4_a_switch_scoped_to_one_agent_stops_only_that_agent_s_child() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
        let (_a, _p) = open(&world.coordinator, gemini, 7001, 71).await;
        let (_b, _p) = open(&world.coordinator, grok, 7002, 72).await;
        drop(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Grok)).expect("Grok's switch"));
        assert_eq!(world.processes.calls(), ["ask 7002"], "Gemini is not asked to end");
        assert_eq!(held(&world.coordinator), [gemini]);
        assert!(recorded(&world.coordinator, gemini).is_some() && recorded(&world.coordinator, grok).is_none());
        drop(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Codex)).expect("Codex's switch"));
        assert_eq!(world.processes.calls(), ["ask 7002"]);
        drop(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Gemini)).expect("Gemini's switch"));
        assert_eq!(world.processes.calls(), ["ask 7002", "ask 7001"]);
        assert!(held(&world.coordinator).is_empty());
    }

    #[tokio::test]
    async fn c3a_s4_a_slot_being_prepared_makes_a_reservation_wait_and_a_stop_refuse() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
        let (_a, _p) = open(&world.coordinator, gemini, 7001, 71).await;
        let (_b, _p) = open(&world.coordinator, grok, 7002, 72).await;
        set_preparing(&world.coordinator, gemini, Some(Uuid::new_v4()));
        for refused in [
            Lifecycle::acquire(&world.coordinator), super::super::reserve_quit(&world.coordinator),
            Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Gemini)),
        ] {
            assert_eq!(refused.err().as_deref(), Some(GEMINI_WAITING));
        }
        assert!(world.coordinator.lock().lifecycle.is_none(), "a refused reservation is released");
        assert!(world.processes.calls().is_empty(), "nothing was stopped by a refused reservation");
        assert_eq!(held(&world.coordinator), [gemini, grok]);
        assert_eq!(world.coordinator.stop_acp_slot(gemini), Err(GEMINI_WAITING));
        // Grok's switch goes ahead: only Gemini's slot is being prepared.
        drop(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Grok)).expect("Grok's switch does not wait for Gemini"));
        assert_eq!(world.processes.calls(), ["ask 7002"]);
        set_preparing(&world.coordinator, gemini, None);
        drop(Lifecycle::acquire(&world.coordinator).expect("the preparation ended"));
        assert_eq!(world.processes.calls(), ["ask 7002", "ask 7001"]);
        // The same for Grok's own slot.
        let (_c, _p) = open(&world.coordinator, grok, 7002, 72).await;
        set_preparing(&world.coordinator, grok, Some(Uuid::new_v4()));
        assert_eq!(Lifecycle::acquire_for(&world.coordinator, Some(AgentKind::Grok)).err().as_deref(), Some(GROK_WAITING));
    }

    fn show_window(coordinator: &Coordinator) -> PlacementRef {
        let mut state = coordinator.lock();
        state.placements.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({
                "id": "fixture-workspace", "name": "Sample project",
                "panes": [{"pane_id": "fixture-pane", "tabs": []}],
            })],
            ..Default::default()
        }, "fixture-instance", 1);
        state.placements.reference("main", "fixture-instance", 1, coordinator.generation()).unwrap()
    }

    #[tokio::test]
    async fn c3a_s4_the_last_window_s_close_stops_the_acp_children_but_not_one_being_prepared() {
        let world = world(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
        let (gemini, grok) = (shared_gemini(), grok_of_a_conversation());
        let (_a, _p) = open(&world.coordinator, gemini, 7001, 71).await;
        let (_b, _p) = open(&world.coordinator, grok, 7002, 72).await;
        let placement = show_window(&world.coordinator);
        let exits = || {
            let state = world.coordinator.lock();
            let ledger = state.store.as_ref().unwrap();
            let plan = close::Close::prepare(
                |_| None, |_| false, &state.placements, ledger, "main", placement, close::Scope::Window, Vec::new(), false,
            ).unwrap();
            plan.check_implicit_exit_with(true, ledger, &|slot| state.direct.acp_preparing(slot))
        };
        assert_eq!(exits(), Ok(()), "this boot's open children, no handshake under way, do not hold the last window (step 5, D20)");
        set_preparing(&world.coordinator, grok, Some(Uuid::new_v4()));
        assert_eq!(exits(), Err(GROK_WAITING), "the slot being prepared holds the close");
        world.coordinator.stop_idle_for_exit().expect("what is not being prepared is stopped");
        assert_eq!(world.processes.calls(), ["ask 7001"]);
        assert_eq!(held(&world.coordinator), [grok], "the slot being prepared is left");
        assert_eq!(exits(), Err(GROK_WAITING), "and it still holds the close");
        set_preparing(&world.coordinator, grok, None);
        world.coordinator.stop_idle_for_exit().unwrap();
        assert_eq!(world.processes.calls(), ["ask 7001", "ask 7002"]);
        assert_eq!(exits(), Ok(()));
    }

    #[tokio::test]
    async fn c3a_s4_the_last_window_stops_codex_s_idle_child_and_then_the_acp_children() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        let (_a, _p) = open(&world.coordinator, slot, 7001, 71).await;
        let (pid, birth, _generation, _transport) = attach_codex(&world.coordinator);
        world.coordinator.stop_idle_for_exit().unwrap();
        assert_ne!(connection::birth(pid), Some(birth));
        assert!(world.coordinator.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
        assert!(held(&world.coordinator).is_empty());
        assert_eq!(world.processes.calls(), ["ask 7001"]);
    }

    // ---- an earlier boot's child, the peer, a real child ----------------------------------------

    fn record(coordinator: &Coordinator, slot: ChildSlot, phase: Phase) {
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.set_child(slot, Some(ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase, targets: Vec::new(), boot_session: connection::os_boot(),
            }));
            Ok(())
        }).unwrap();
    }

    #[tokio::test]
    async fn c3a_s4_an_earlier_boot_s_acp_child_is_still_stopped_by_its_record_beside_this_boot_s() {
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
        let boot_with = |processes: &Arc<FakeProcesses>| {
            let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
            Coordinator::build(&trial, processes.clone()).unwrap()
        };
        let earlier = grok_of_a_conversation();
        let first = boot_with(&Arc::new(FakeProcesses::default()));
        record(&first, earlier, Phase::Observed { pid: 5005, birth: 15 });
        drop(first);
        let processes = Arc::new(FakeProcesses::with(&[(5005, 15, Ends::WhenAsked), (7001, 71, Ends::WhenAsked)]));
        let second = boot_with(&processes);
        // This boot cannot start a child in a slot an earlier boot's record still holds.
        let (launch, _side, _probes) = fake(7009, 79);
        assert_eq!(second.spawn_acp_with(earlier, launch).await.err().as_deref(), Some(GROK_UNCONFIRMED));
        let (_side, _probes) = open(&second, shared_gemini(), 7001, 71).await;
        drop(Lifecycle::acquire(&second).expect("this boot's child and the earlier boot's are both stopped"));
        assert_eq!(processes.calls(), ["ask 7001", "ask 5005"], "this boot's first, then the earlier boot's by its record");
        assert!(second.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
        assert!(held(&second).is_empty());
    }

    #[tokio::test]
    async fn c3a_s4_notifications_are_dropped_and_requests_are_answered_with_method_not_found() {
        let world = world(&[(7001, 71, Ends::WhenAsked)]);
        let slot = shared_gemini();
        let (mut side, _p) = open(&world.coordinator, slot, 7001, 71).await;
        side.send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {}})).await;
        side.send(json!({"jsonrpc": "2.0", "id": 9, "method": "session/request_permission", "params": {}})).await;
        let reply = tokio::time::timeout(Duration::from_secs(5), side.frame()).await.expect("the request is answered");
        assert_eq!(reply["jsonrpc"], "2.0");
        assert_eq!(reply["id"], json!(9));
        assert_eq!(reply["error"]["code"], json!(-32601));
        let state = world.coordinator.lock();
        assert!(state.direct.acp[&slot].ready && !state.direct.acp[&slot].uncertain, "the connection is not harmed");
    }

    /// Codex's shared child of this boot, recorded as the native stop tests record it.
    fn attach_codex(coordinator: &Coordinator) -> (u32, u64, Uuid, DuplexStream) {
        let child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::lifecycle_tests::isolated_stop_fixture_process"])
            .env_clear().env("MYCMUX_C2B_ISOLATED_STOP_CHILD", "fixture")
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).expect("fixture birth");
        let generation = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(ChildIntent {
                operation: Uuid::new_v4(), generation, phase: Phase::Observed { pid, birth }, targets: Vec::new(), boot_session: None,
            }));
            Ok(())
        }).unwrap();
        let transport = coordinator.attach_child_fixture(generation, child);
        (pid, birth, generation, transport)
    }

    /// A real `sh` stands in for the agent: it answers the handshake, starts a grandchild in its group and
    /// waits. `pids` (in its folder) tells its pid and the grandchild's.
    #[cfg(unix)]
    const REAL_CHILD: &str = "read line; echo '{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"version\":\"1.5.24\"}}}'; sleep 60 & echo \"$$ $!\" > pids; wait";

    #[cfg(unix)]
    #[tokio::test]
    async fn c3a_s4_a_real_child_is_recorded_leads_its_group_and_is_stopped_with_what_it_started() {
        use super::super::tree_stop::{Birth, Os, Processes};
        let (_runtime, coordinator) = boot();
        let folder = tempfile::tempdir().unwrap();
        let located = Located { image: PathBuf::from("/bin/sh"), search: std::env::var_os("PATH").unwrap_or_default() };
        let command = command_with(Agent::Gemini, located, folder.path(), &["-c", REAL_CHILD]).unwrap();
        let mut launch = Launch::real(command);
        launch.available_mib = None;
        let slot = shared_gemini();
        coordinator.spawn_acp_with(slot, launch).await.expect("the real child starts and answers");
        let (pid, birth) = {
            let state = coordinator.lock();
            let connection = &state.direct.acp[&slot];
            assert!(connection.ready && connection.child.is_some() && connection.job.is_some());
            (connection.pid, connection.birth)
        };
        assert_eq!(Os.birth(pid), Birth::At(birth), "the record names the running process");
        assert_eq!(recorded(&coordinator, slot).unwrap().phase, Phase::Observed { pid, birth });
        // SAFETY: a plain query of a process group.
        assert_eq!(unsafe { libc::getpgid(pid as libc::pid_t) }, pid as libc::pid_t, "it leads its own group");
        let pids = (0..200).find_map(|_| {
            let text = std::fs::read_to_string(folder.path().join("pids")).ok().filter(|text| text.ends_with('\n'));
            if text.is_none() { std::thread::sleep(Duration::from_millis(50)); }
            text
        }).expect("the child wrote its pids");
        let ids: Vec<u32> = pids.split_whitespace().map(|id| id.parse().unwrap()).collect();
        assert_eq!(ids[0], pid);
        coordinator.stop_acp_slot(slot).expect("stopped by its pid and start time");
        assert!(recorded(&coordinator, slot).is_none() && held(&coordinator).is_empty());
        let deadline = Instant::now() + Duration::from_secs(5);
        while Os.birth(ids[1]) != Birth::Gone && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(50)); }
        assert_eq!(Os.birth(ids[1]), Birth::Gone, "what the child started goes with it");
        assert_eq!(Os.birth(pid), Birth::Gone);
    }
}
