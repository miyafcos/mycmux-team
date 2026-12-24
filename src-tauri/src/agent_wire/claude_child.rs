//! One native CLI per Claude conversation. The durable slot excludes restarts even when
//! the old process has no handle in this boot. The wire owns its lease, not a UI subscriber.
//! claude-codex is Claude Code pointed at Codex by its launcher: the same port and rules, with
//! the launcher's native program started instead of Claude's.
use super::{
    acp_child::{Launch, Started},
    capacity, child_command, claude_claim,
    claude_wire::Wire,
    connection,
    slots::{AgentKind, ChildSlot, SlotKey},
    stop_unconfirmed,
    store::{ChildIntent, Phase},
    tree_stop, Coordinator, StoppingSlot,
};
use crate::util::atomic_write::AtomicWrite;
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const AGENT: AgentKind = AgentKind::Claude;
const MISSING: &str = "trial_agent_missing_claude";
pub(super) const CODEX_MISSING: &str = "trial_agent_missing_claude-codex";
pub(super) const CODEX_MCP_UNAVAILABLE: &str = "trial_claude_mcp_config_unavailable";
const CODEX_MCP_FILE: &str = "claude-codex-mcp.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Mode {
    #[default]
    Default,
    Auto,
    Plan,
}

impl Mode {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Auto => "auto",
            Self::Plan => "plan",
        }
    }
}

#[derive(Clone)]
pub(super) struct Target {
    pub session: Uuid,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub mode: Mode,
    pub resume: bool,
}

impl Target {
    pub(super) fn args(&self) -> Result<Vec<String>, &'static str> {
        if self.session.is_nil() || !self.cwd.is_absolute() || !self.cwd.is_dir() {
            return Err("trial_claude_invalid_target");
        }
        let mut args = vec![
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            "--setting-sources",
            "user,project,local",
            "--permission-mode",
            self.mode.name(),
        ];
        if let Some(model) = self.model.as_deref() {
            if model.is_empty()
                || model.len() > 128
                || model.starts_with('-')
                || !model.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.:/[]".contains(&c))
            {
                return Err("trial_claude_model_invalid");
            }
            args.extend(["--model", model]);
        }
        args.push(if self.resume { "--resume" } else { "--session-id" });
        let mut result: Vec<_> = args.into_iter().map(str::to_owned).collect();
        result.push(self.session.to_string());
        Ok(result)
    }

    #[cfg(test)]
    pub(super) fn command(&self, image: &Path, search: OsString) -> Result<tokio::process::Command, &'static str> {
        self.command_for(AGENT, image, search, &self.cwd)
    }

    /// `folder` is where mycmux keeps the files a launch names.
    pub(super) fn command_for(
        &self, agent: AgentKind, image: &Path, search: OsString, folder: &Path,
    ) -> Result<tokio::process::Command, &'static str> {
        let mut args = self.args()?;
        let mut added = vec![("CLAUDE_CODE_ENTRYPOINT", "mycmux"), ("NO_COLOR", "1")];
        if agent == AgentKind::ClaudeCodex {
            args.splice(1..1, ["--mcp-config".to_owned(), codex_mcp_config(folder)?]);
            added.push(("CLAUDE_CODEX_KEEP_STDIN", "1"));
        }
        child_command::command(child_command::Child {
            agent,
            image,
            args: &args.iter().map(String::as_str).collect::<Vec<_>>(),
            cwd: &self.cwd,
            search: Some(search),
            added: &added,
            group_leader: true,
            codex_home: None,
        })
    }
}

/// The launcher gives a `-p` run that names no MCP configuration an empty one and no other, so the
/// user's servers would be gone. An empty one of our own adds nothing to theirs. It goes as a file:
/// a quote in an argument sends the launcher through Windows PowerShell, which drops it.
fn codex_mcp_config(folder: &Path) -> Result<String, &'static str> {
    const EMPTY: &[u8] = br#"{"mcpServers":{}}"#;
    let path = folder.join(CODEX_MCP_FILE);
    if std::fs::read(&path).ok().as_deref() != Some(EMPTY) {
        AtomicWrite::new("MCP configuration", "Failed to place the MCP configuration")
            .write_bytes(&path, EMPTY)
            .map_err(|_| CODEX_MCP_UNAVAILABLE)?;
    }
    path.to_str().map(str::to_owned).ok_or(CODEX_MCP_UNAVAILABLE)
}

pub(super) fn test_image(
    active: bool,
    read: impl Fn(&str) -> Option<OsString>,
) -> Result<Option<PathBuf>, &'static str> {
    if !active {
        return Ok(None);
    }
    let fake = read("MYCMUX_TEST_FAKE_CLAUDE_EXE");
    let real = read("MYCMUX_TEST_REAL_CLAUDE");
    match (fake, real.as_deref()) {
        (None, Some(value)) if value == "1" => Ok(None),
        (Some(path), None) if Path::new(&path).is_absolute() => {
            connection::native_image(Path::new(&path)).map(Some).ok_or(MISSING)
        }
        (Some(_), Some(_)) => Err("trial_claude_test_conflict"),
        _ => Err("trial_claude_blocked_on_test_machine"),
    }
}

pub(super) fn locate_in(search: &OsStr) -> Result<PathBuf, &'static str> {
    let file = if cfg!(windows) { "claude.exe" } else { "claude" };
    std::env::split_paths(search)
        .filter(|p| p.is_absolute())
        .find_map(|p| connection::native_image(&p.join(file)))
        .ok_or(MISSING)
}

/// The launcher the terminal runs is the first `claude-codex.cmd` on the PATH.
fn codex_launcher_in(search: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(search)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("claude-codex.cmd"))
        .find(|p| p.is_file())
}

/// The launcher's native program is the one part of it that can be spawned directly. It may hand over
/// to the PowerShell script by itself, which works as long as no argument holds a quote; what the script
/// warns about then comes before the first reply (`claude_startup`). Without the
/// program, or with `CLAUDE_CODEX_NATIVE=0`, claude-codex is not started.
pub(super) fn codex_image_in(search: &OsStr, native: Option<&OsStr>) -> Result<PathBuf, &'static str> {
    if native.is_some_and(|value| value == "0") {
        return Err(CODEX_MISSING);
    }
    codex_launcher_in(search)
        .and_then(|launcher| connection::native_image(&launcher.with_file_name("claude-codex-native.exe")))
        .ok_or(CODEX_MISSING)
}

/// The command that starts claude-codex's proxy, the way the launcher itself does.
pub(super) fn codex_proxy_command(
    search: OsString, named: Option<OsString>,
) -> Option<tokio::process::Command> {
    let proxy = match named {
        Some(path) => PathBuf::from(path),
        None => codex_launcher_in(&search)?.with_file_name("claude-codex-proxy.cmd"),
    };
    if !proxy.is_absolute() || !proxy.is_file() {
        return None;
    }
    let mut command = child_command::command(child_command::Child {
        agent: AgentKind::ClaudeCodex,
        image: &proxy,
        args: &["start"],
        cwd: proxy.parent()?,
        search: Some(search),
        added: &[],
        group_leader: true,
        codex_home: None,
    }).ok()?;
    // The proxy outlives this command and must not hold a pipe of ours.
    command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null());
    Some(command)
}

/// The launcher starts its proxy when none is running. Left to the conversation's child, the proxy would
/// be in that child's Job and end with it, under every terminal that uses claude-codex. So it is started
/// here first, outside any Job. A failure is left for the launcher in the child to report.
pub(super) async fn start_codex_proxy() {
    // The test machine's fake stands in for the whole launcher.
    if !matches!(test_image(crate::test_profile::is_active(), |key| std::env::var_os(key)), Ok(None)) {
        return;
    }
    let Some(mut command) = connection::path()
        .and_then(|search| codex_proxy_command(search, std::env::var_os("CLAUDE_CODEX_PROXY_CMD")))
    else { return };
    if let Ok(mut child) = command.spawn() {
        // A slow start is left running; the child's launcher waits for it.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(90), child.wait()).await;
    }
}

pub(super) fn locate(agent: AgentKind) -> Result<(PathBuf, OsString), &'static str> {
    let fake = test_image(crate::test_profile::is_active(), |key| std::env::var_os(key))?;
    #[cfg(target_os = "macos")]
    let search = crate::commands::shell::cached_login_shell_path()
        .filter(|p| !p.is_empty())
        .map(OsString::from)
        .or_else(connection::path);
    #[cfg(not(target_os = "macos"))]
    let search = connection::path();
    let missing = if agent == AgentKind::ClaudeCodex { CODEX_MISSING } else { MISSING };
    let search = search.ok_or(missing)?;
    let image = match fake {
        Some(image) => image,
        // The launcher and its native program are Windows'.
        None if agent == AgentKind::ClaudeCodex && !cfg!(windows) => return Err(CODEX_MISSING),
        None if agent == AgentKind::ClaudeCodex => {
            codex_image_in(&search, std::env::var_os("CLAUDE_CODEX_NATIVE").as_deref())?
        }
        None => locate_in(&search)?,
    };
    Ok((image, search))
}

#[cfg(test)]
pub(super) fn slot(tab: Uuid) -> ChildSlot {
    slot_of(AGENT, tab)
}

pub(super) fn slot_of(agent: AgentKind, tab: Uuid) -> ChildSlot {
    ChildSlot { agent, key: SlotKey::Conversation(tab) }
}

pub(super) struct Opening {
    owner: Coordinator,
    slot: ChildSlot,
    operation: Uuid,
    reservation: Option<capacity::Reservation>,
}

impl Coordinator {
    /// An unconfirmed stop keeps its record with no owner left to settle it, and that record
    /// refuses an exit, an update, a switch and a close. The child has usually ended since
    /// (its Job is closed), so look once more. This sends no signal and does not wait.
    pub(super) fn forget_ended_claude(&self) {
        let (held, processes) = {
            let state = self.lock();
            let Some(data) = state.store.as_ref().and_then(|store| store.view().ok()) else { return };
            let held: Vec<_> = state.unstopped.iter()
                .filter(|(slot, ..)| slot.agent.claude_port() && !state.stopping.contains(slot))
                .filter_map(|(slot, operation, _)| {
                    let row = data.children.get(slot).filter(|row| row.operation == *operation)?;
                    let Phase::Observed { pid, birth } = row.phase else { return None };
                    Some((*slot, *operation, pid, birth))
                })
                .collect();
            (held, state.processes.clone())
        };
        for (slot, operation, pid, birth) in held {
            match processes.birth(pid) {
                tree_stop::Birth::At(now) if now != birth => {}
                tree_stop::Birth::Gone => {
                    // As in a confirmed stop, what is left of its group may still run.
                    #[cfg(unix)]
                    processes.end_rest(pid);
                }
                _ => continue,
            }
            let _ = self.forget_child(slot, operation);
        }
    }
}

impl Opening {
    pub(super) fn reserve(owner: &Coordinator, tab: Uuid, free: Option<u64>) -> Result<Self, String> {
        owner.forget_ended_claude();
        let operation = Uuid::new_v4();
        let mut state = owner.lock();
        let agent = state.store.as_ref().and_then(|store| store.view().ok())
            .map_or(AGENT, |data| data.claude_port_agent(tab));
        let slot = slot_of(agent, tab);
        if let Some(reason) = state.gate.refusal(agent) {
            return Err(reason);
        }
        if state.lifecycle.is_some() || state.close.is_some() {
            return Err(state.busy().into());
        }
        let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
        let data = store.view()?;
        if let Some(reason) = data.start_refusal(agent) {
            return Err(reason.into());
        }
        if state.stopping.contains(&slot) || data.children.contains_key(&slot) {
            return Err(stop_unconfirmed(agent).into());
        }
        // Include old or uncertain ledger rows not owned by a live Reservation.
        if data.children.keys().filter(|s| s.agent.claude_port()).count() >= 2 {
            return Err("trial_conversation_limit_claude:2".into());
        }
        let reservation = state.reservations.reserve(agent, 0, free)?;
        let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
        let record = ChildIntent {
            operation,
            generation: Uuid::new_v4(),
            phase: Phase::Prepared,
            targets: Vec::new(),
            boot_session: connection::os_boot(),
        };
        store.edit(|data| {
            data.set_child(slot, Some(record));
            Ok(())
        })?;
        store.edit(|data| {
            data.child_mut(slot).ok_or("trial_child_not_spawned")?.phase = Phase::Spawning;
            Ok(())
        })?;
        Ok(Self { owner: owner.clone(), slot, operation, reservation: Some(reservation) })
    }

    // After a spawn attempt, lack of proof that it failed is not proof it is gone.
    pub(super) fn cancel(mut self, uncertain: bool) {
        if !uncertain && self.owner.forget_child(self.slot, self.operation).is_ok() {
            self.reservation.take();
        }
    }

    pub(super) fn observe(
        self,
        pid: u32,
        birth: u64,
        child: Option<tokio::process::Child>,
        job: Option<Box<dyn Send>>,
    ) -> Result<Lease, &'static str> {
        let result = self.owner.lock().store.as_mut().ok_or("trial_store_unavailable").and_then(|store| {
            store.edit(|data| {
                let row = data
                    .child_mut(self.slot)
                    .filter(|row| row.operation == self.operation && row.phase == Phase::Spawning)
                    .ok_or("trial_process_unconfirmed")?;
                row.phase = Phase::Observed { pid, birth };
                Ok(())
            })
        });
        let lease = Lease(Some(Running { opening: self, pid, birth, child, job }));
        if let Err(code) = result {
            let _ = lease.stop();
            return Err(code);
        }
        Ok(lease)
    }
}

impl Drop for Opening {
    fn drop(&mut self) {
        if let Some(reservation) = self.reservation.take() {
            self.owner.lock().unstopped.push((self.slot, self.operation, reservation));
        }
    }
}

pub(super) struct Lease(Option<Running>);

// Move the whole process and its reservation together. The cleanup itself has
// no Lease destructor, even if a background task is cancelled before it starts.
struct Running {
    opening: Opening,
    pid: u32,
    birth: u64,
    child: Option<tokio::process::Child>,
    job: Option<Box<dyn Send>>,
}

impl Lease {
    pub(super) fn identity(&self) -> Option<(Uuid, Uuid)> {
        let running = self.0.as_ref()?;
        let opening = &running.opening;
        let state = opening.owner.lock();
        let child = state.store.as_ref()?.view().ok()?.children.get(&opening.slot)?;
        (child.operation == opening.operation
            && matches!(child.phase, Phase::Observed { pid, birth } if pid == running.pid && birth == running.birth))
            .then_some((child.operation, child.generation))
    }

    pub(super) fn ready(&mut self) {
        if let Some(reservation) = self.0.as_mut().and_then(|r| r.opening.reservation.as_mut()) {
            reservation.started()
        }
    }

    pub(super) fn stop(mut self) -> Result<(), &'static str> {
        self.0.take().map_or(Ok(()), Running::finish)
    }

    pub(super) async fn stop_async(self) -> Result<(), &'static str> {
        let agent = self.0.as_ref().map_or(AGENT, |running| running.opening.slot.agent);
        tokio::task::spawn_blocking(move || self.stop()).await.map_err(|_| stop_unconfirmed(agent))?
    }
}

impl Running {
    fn finish(self) -> Result<(), &'static str> {
        let Self { mut opening, pid, birth, child, job } = self;
        let slot = opening.slot;
        let owner = opening.owner.clone();
        let processes = {
            let mut state = owner.lock();
            if !state.stopping.insert(slot) {
                // The first stop owns the signals. Keep its root, Job and capacity
                // until StoppingSlot publishes the outcome, even across spurious wakes.
                while state.stopping.contains(&slot) {
                    state = owner.0.stopped.wait(state).unwrap_or_else(|error| error.into_inner());
                }
                let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
                if data.children.get(&slot).is_some_and(|row| row.operation == opening.operation) {
                    return Err(stop_unconfirmed(slot.agent));
                }
                // The old operation is gone. Never forget or stop a replacement.
                drop(state);
                opening.reservation.take();
                return Ok(());
            }
            state.processes.clone()
        };
        let _mark = StoppingSlot { coordinator: &owner, slot };
        // taskkill /T can still find helpers born before Job assignment while
        // the recorded root lives. Closing the Job first loses that opportunity.
        let outcome = tree_stop::stop_recorded(&*processes, pid, birth, processes.wait());
        drop(job);
        if outcome == tree_stop::TreeStop::Unconfirmed {
            return Err(stop_unconfirmed(slot.agent));
        }
        #[cfg(unix)]
        if outcome == tree_stop::TreeStop::Gone && processes.birth(pid) == tree_stop::Birth::Gone {
            processes.end_rest(pid);
        }
        drop(child);
        owner.forget_child(slot, opening.operation)?;
        opening.reservation.take();
        Ok(())
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let Some(running) = self.0.take() else { return };
        // An abandoned open or a cancelled owner cannot await the stop. Leave
        // the ledger and capacity held until the blocking worker confirms it.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            drop(runtime.spawn_blocking(move || running.finish()));
        } else {
            let _ = std::thread::Builder::new().name("agent-wire-claude-stop".into()).spawn(move || running.finish());
        }
    }
}

/// Only after placement authorization. Use the same launch pair as Gemini/Grok,
/// with no I/O or await between starting the child and assigning its Job.
pub(super) fn launch(owner: &Coordinator, agent: AgentKind, target: &Target) -> Result<Launch, String> {
    let (image, search) = locate(agent)?;
    let ledger = owner.lock().store.as_ref().map(|store| store.directory().to_owned())
        .ok_or("trial_store_unavailable")?;
    Ok(Launch::real(target.command_for(agent, &image, search, &ledger)?))
}

pub(super) async fn start_with(owner: &Coordinator, tab: Uuid, target: Target, launch: Launch) -> Result<Wire, String> {
    let opening = Opening::reserve(owner, tab, launch.available_mib)?;
    let agent = opening.slot.agent;
    let claimed = (|| {
        let state = owner.lock();
        let runtime = state
            .store
            .as_ref()
            .and_then(|s| s.directory().parent())
            .and_then(Path::parent)
            .ok_or("trial_store_unavailable")?;
        claude_claim::publish_as(runtime, agent.name(), tab, target.session)
    })();
    if let Err(code) = claimed {
        opening.cancel(false);
        return Err(code.into());
    }
    let started = match (launch.start)() {
        Ok(started) => started,
        Err(code) => {
            opening.cancel(code == "trial_process_unconfirmed");
            return Err(code.into());
        }
    };
    let job = (launch.enclose)(started.child.as_ref());
    let Started { pid, birth, child, reader, writer } = started;
    let job = match job {
        Ok(job) => job,
        Err(code) => {
            opening.observe(pid, birth, child, None)?.stop_async().await?;
            return Err(code.into());
        }
    };
    let lease = opening.observe(pid, birth, child, Some(job))?;
    Ok(Wire::open(target, agent, reader, writer, Some(lease)).await?)
}
