use serde::Serialize;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;
use super::agents::{self, AgentsRead, AgentsStatus, Running, Switches};
use super::slots::AgentKind;

const FLAG: &str = "agent-wire-trial.v1";
/// The product no longer offers the trial, so only a developer's variable lets the flag turn it on.
const DEVELOPER_ENV: &str = "MYCMUX_AGENT_WIRE_TRIAL";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ReadReason {
    Enabled,
    Disabled,
    Missing,
    Invalid,
    Link,
    Unavailable,
    /// The flag said ON, but the trial's ledger could not be opened: this boot runs as an OFF boot
    /// (review F-07).
    LedgerUnreadable,
    /// The flag said ON, but a later version of mycmux wrote the trial's ledger: this boot runs as an
    /// OFF boot (review F-07).
    LedgerNewer,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrialStatus {
    pub running_enabled: bool,
    pub next_enabled: Option<bool>,
    next_revision: String,
    read_reason: ReadReason,
    pub generation: Option<Uuid>,
    // DESIGN-C3 §3.5: only an ON boot has the agents' switches; an OFF status has no such key.
    #[serde(skip_serializing_if = "Option::is_none")]
    agents: Option<AgentsStatus>,
}

impl TrialStatus {
    #[cfg(test)]
    pub(super) fn next_revision(&self) -> &str {
        &self.next_revision
    }
}

struct NextSetting {
    enabled: Option<bool>,
    // The agents' switches the next boot reads; None when a write's result is unknown.
    agents: Option<Switches>,
    revision: u64,
}

pub(crate) struct Trial {
    /// False on a boot without the developer request: its flag file is not to be touched.
    requested: bool,
    runtime: Option<PathBuf>,
    reason: ReadReason,
    generation: Option<Uuid>,
    agents: Option<(Switches, AgentsRead)>,
    next: Mutex<NextSetting>,
}

impl Trial {
    pub(crate) fn read_at_startup(runtime: Result<PathBuf, String>) -> Self {
        // The crate's own tests drive the trial through this entrance.
        Self::read_requested(runtime, cfg!(test) || std::env::var_os(DEVELOPER_ENV).is_some())
    }

    /// Without the request the flag an earlier version left on is neither read nor rewritten.
    fn read_requested(runtime: Result<PathBuf, String>, requested: bool) -> Self {
        let read = |flag: &Path| if requested { read_flag(flag) } else { ReadReason::Disabled };
        Self { requested, ..Self::read_with(runtime, read) }
    }

    fn read_with(
        runtime: Result<PathBuf, String>,
        read: impl FnOnce(&Path) -> ReadReason,
    ) -> Self {
        Self::read_both(runtime, read, agents::read)
    }

    /// The agents' switches are read only when the trial's flag is on (DESIGN-C3 §3.5).
    pub(super) fn read_both(
        runtime: Result<PathBuf, String>,
        read: impl FnOnce(&Path) -> ReadReason,
        read_agents: impl FnOnce(&Path) -> (Switches, AgentsRead),
    ) -> Self {
        let runtime = runtime.ok();
        let reason = runtime.as_deref().map_or(ReadReason::Unavailable, |dir| read(&dir.join(FLAG)));
        let agents = runtime.as_deref().filter(|_| reason == ReadReason::Enabled).map(read_agents);
        Self {
            requested: true,
            runtime,
            reason,
            generation: (reason == ReadReason::Enabled).then(Uuid::new_v4),
            agents,
            next: Mutex::new(NextSetting {
                enabled: Some(reason == ReadReason::Enabled),
                agents: agents.map(|(switches, _)| switches),
                revision: 0,
            }),
        }
    }

    pub(crate) fn runtime(&self) -> Option<&Path> {
        self.runtime.as_deref()
    }

    pub(crate) fn generation(&self) -> Option<Uuid> {
        self.generation
    }

    /// This boot's switches for Gemini, Grok and Claude; None on an OFF boot.
    pub(super) fn agent_switches(&self) -> Option<Switches> {
        self.agents.map(|(switches, _)| switches)
    }

    /// This boot runs as an OFF boot, for `reason` (review F-07: the ledger could not be opened). The
    /// flag is left as it is, so the next boot reads it again.
    pub(super) fn run_as_off(&mut self, reason: ReadReason) {
        self.reason = reason;
        self.generation = None;
        self.agents = None;
    }

    pub(crate) fn status(&self) -> TrialStatus {
        self.status_with(&self.next.lock().unwrap_or_else(|error| error.into_inner()))
    }

    pub(crate) fn set_enabled(&self, enabled: bool) -> Result<TrialStatus, &'static str> {
        if !self.requested {
            return Err("disabled");
        }
        self.set_with(enabled, replace_flag)
    }

    /// One agent's switch for the next boot (DESIGN-C3 §3.5). Codex follows the trial's own switch.
    pub(super) fn set_agent(&self, agent: AgentKind, enabled: bool) -> Result<TrialStatus, &'static str> {
        self.set_agent_with(agent, enabled, agents::replace)
    }

    fn status_with(&self, next: &NextSetting) -> TrialStatus {
        TrialStatus {
            running_enabled: self.generation.is_some(),
            next_enabled: next.enabled,
            next_revision: next.revision.to_string(),
            read_reason: self.reason,
            generation: self.generation,
            agents: self.agents.map(|(switches, read_reason)| AgentsStatus {
                running: Running { codex: true, switches },
                next: next.agents,
                read_reason,
            }),
        }
    }

    fn set_with(
        &self,
        enabled: bool,
        replace: impl FnOnce(&Path, bool) -> io::Result<()>,
    ) -> Result<TrialStatus, &'static str> {
        let mut next = self.next.lock().map_err(|_| "trial_setting_unavailable")?;
        let runtime = self.runtime().ok_or("trial_setting_unavailable")?;
        next.revision = next.revision.checked_add(1).ok_or("trial_setting_unavailable")?;
        if replace(&runtime.join(FLAG), enabled).is_err() {
            next.enabled = None;
            return Err("trial_setting_result_unknown");
        }
        next.enabled = Some(enabled);
        Ok(self.status_with(&next))
    }

    pub(super) fn set_agent_with(
        &self,
        agent: AgentKind,
        enabled: bool,
        replace: impl FnOnce(&Path, Switches) -> io::Result<()>,
    ) -> Result<TrialStatus, &'static str> {
        let (running, _) = self.agents.ok_or("trial_disabled")?;
        let mut next = self.next.lock().map_err(|_| "trial_setting_unavailable")?;
        let switches = next.agents.unwrap_or(running).with(agent, enabled).ok_or("trial_agent_follows_trial")?;
        let runtime = self.runtime().ok_or("trial_setting_unavailable")?;
        next.revision = next.revision.checked_add(1).ok_or("trial_setting_unavailable")?;
        if replace(&runtime.join(agents::FILE), switches).is_err() {
            next.agents = None;
            return Err("trial_setting_result_unknown");
        }
        next.agents = Some(switches);
        Ok(self.status_with(&next))
    }
}

pub(super) fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Opening does not follow a link: Unix `O_NOFOLLOW` (with `O_NONBLOCK`, so a FIFO does not block),
/// Windows the reparse point itself. The caller checks the handle's own kind. The transcripts open
/// their files the same way (review SB-02).
pub(super) fn no_follow(options: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(OPEN_REPARSE_POINT);
    }
    options
}

pub(super) fn open_record(path: &Path) -> io::Result<File> {
    let file = no_follow(OpenOptions::new().read(true)).open(path)?;
    let meta = file.metadata()?;
    if is_link(&meta) || !meta.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

pub(super) fn check_runtime(path: &Path) -> Result<(), ReadReason> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) => Err(ReadReason::Link),
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(ReadReason::Invalid),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Err(ReadReason::Missing),
        Err(_) => Err(ReadReason::Unavailable),
    }
}

#[cfg(unix)]
pub(super) fn flag_link_count(file: &File) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata()?.nlink())
}

#[cfg(windows)]
pub(super) fn flag_link_count(file: &File) -> io::Result<u64> {
    use crate::util::windows_file_information::{FileInformation, GetFileInformationByHandle};
    use std::os::windows::io::AsRawHandle;
    let mut info = FileInformation::default();
    // The same open handle supplies both the link count and the flag bytes.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(u64::from(info.links))
}

pub(super) fn read_flag(path: &Path) -> ReadReason {
    let Some(runtime) = path.parent() else { return ReadReason::Unavailable; };
    if let Err(reason) = check_runtime(runtime) {
        return reason;
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) => return ReadReason::Link,
        Ok(meta) if !meta.is_file() || meta.len() != 2 => return ReadReason::Invalid,
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return ReadReason::Missing,
        Err(_) => return ReadReason::Unavailable,
    }

    let mut bytes = [0; 3];
    let Ok(mut file) = open_record(path) else {
        return ReadReason::Unavailable;
    };
    match flag_link_count(&file) {
        Ok(1) => {}
        Ok(0) | Err(_) => return ReadReason::Unavailable,
        Ok(_) => return ReadReason::Link,
    }
    if file.read_exact(&mut bytes[..2]).is_err() {
        return ReadReason::Unavailable;
    }
    match file.read(&mut bytes[2..]) {
        Ok(0) => match &bytes[..2] {
            b"1\n" => ReadReason::Enabled,
            b"0\n" => ReadReason::Disabled,
            _ => ReadReason::Invalid,
        },
        Ok(_) => ReadReason::Invalid,
        Err(_) => ReadReason::Unavailable,
    }
}

fn replace_flag(path: &Path, enabled: bool) -> io::Result<()> {
    let runtime = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    match check_runtime(runtime) {
        Ok(()) => {}
        Err(ReadReason::Missing) => fs::create_dir(runtime)?,
        Err(_) => return Err(io::ErrorKind::InvalidData.into()),
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(error) => return Err(error),
    }
    let mut temp = tempfile::Builder::new().prefix(".agent-wire-trial-").tempfile_in(runtime)?;
    temp.write_all(if enabled { b"1\n" } else { b"0\n" })?;
    temp.as_file().sync_all()?;
    durable_replace(temp, path)
}

#[cfg(not(windows))]
pub(super) fn durable_replace(temp: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    temp.persist(path).map_err(|error| error.error)?;
    File::open(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?.sync_all()
}

#[cfg(windows)]
pub(super) fn durable_replace(temp: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const REPLACE_EXISTING: u32 = 0x1;
    const WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(old: *const u16, new: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }
    let old = wide(temp.path());
    let new = wide(path);
    // A scanner or backup can hold either file for a moment. One failed ledger save
    // closes the conversation view until a restart, so wait it out (350 ms at most).
    let mut waits = [10, 20, 40, 80, 100, 100].into_iter();
    loop {
        // Both names are on the same volume and live for the duration of this call.
        if unsafe { MoveFileExW(old.as_ptr(), new.as_ptr(), REPLACE_EXISTING | WRITE_THROUGH) } != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
        match waits.next() {
            Some(wait) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(wait));
            }
            _ => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[cfg(windows)]
    #[test]
    fn a_replacement_waits_out_a_short_hold_and_a_lasting_hold_keeps_the_old_file() {
        use std::os::windows::fs::OpenOptionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ledger.json");
        let staged = |text: &[u8]| {
            let mut temp = tempfile::NamedTempFile::new_in(directory.path()).unwrap();
            temp.write_all(text).unwrap();
            temp
        };
        fs::write(&path, b"old").unwrap();
        // Like a scanner: others may read, but not replace the file.
        let hold = || fs::OpenOptions::new().read(true).share_mode(0x1).open(&path).unwrap();

        let held = hold();
        assert!(durable_replace(staged(b"lost"), &path).is_err());
        drop(held);
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);

        let held = hold();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            drop(held);
        });
        durable_replace(staged(b"new"), &path).unwrap();
        release.join().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
    }

    #[test]
    fn boot_uses_one_read_and_next_write_only_applies_to_the_next_boot() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().to_owned();
        let reads = Cell::new(0);
        let boot = Trial::read_with(Ok(runtime.clone()), |flag| {
            reads.set(reads.get() + 1);
            read_flag(flag)
        });
        assert_eq!(reads.get(), 1);
        assert_eq!(boot.reason, ReadReason::Missing);
        assert!(boot.set_enabled(true).unwrap().next_enabled.unwrap());
        assert!(!boot.status().running_enabled);
        assert_eq!(reads.get(), 1);
        let next = Trial::read_at_startup(Ok(runtime));
        assert!(next.status().running_enabled);
        let generation = next.generation();
        assert!(!next.set_enabled(false).unwrap().next_enabled.unwrap());
        assert!(next.status().running_enabled);
        assert_eq!(generation, next.generation());
    }

    #[test]
    fn samehome_disabled_boot_never_migrates_or_creates_a_codex_home() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FLAG), b"0\n").unwrap();
        let directory = temp.path().join("agent-wire/v1");
        fs::create_dir_all(&directory).unwrap();
        let previous = br#"{"version":2}"#;
        fs::write(directory.join("ledger.json"), previous).unwrap();
        let mut boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert!(crate::agent_wire::Coordinator::boot(&mut boot).is_none());
        assert_eq!(boot.reason, ReadReason::Disabled);
        assert_eq!(fs::read(directory.join("ledger.json")).unwrap(), previous);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
    }

    /// Review F-07: a trial boot whose ledger cannot be opened, or that a later version wrote, runs as
    /// an OFF boot and says why. The flag and the ledger are left as they were, so the next boot tries
    /// again.
    #[test]
    fn c3g_review_a_trial_boot_whose_ledger_cannot_be_opened_runs_as_an_off_boot() {
        use crate::agent_wire::Coordinator;
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FLAG), b"1\n").unwrap();
        let mut good = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert!(Coordinator::boot(&mut good).is_some(), "a ledger the boot can open");
        assert_eq!((good.reason, good.generation().is_some()), (ReadReason::Enabled, true));
        let ledger = temp.path().join("agent-wire").join("v1").join("ledger.json");
        let mut later: serde_json::Value = serde_json::from_slice(&fs::read(&ledger).unwrap()).unwrap();
        // 4 is this build's ledger with claude-codex rows.
        later["version"] = serde_json::json!(later["version"].as_u64().unwrap() + 2);
        for (bytes, reason) in [
            (b"{".to_vec(), ReadReason::LedgerUnreadable),
            (serde_json::to_vec(&later).unwrap(), ReadReason::LedgerNewer),
        ] {
            fs::write(&ledger, &bytes).unwrap();
            let mut boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
            assert!(Coordinator::boot(&mut boot).is_none(), "{reason:?}");
            let status = boot.status();
            assert_eq!((status.running_enabled, status.next_enabled, status.generation, status.read_reason),
                (false, Some(true), None, reason));
            assert_eq!(boot.agent_switches(), None);
            let shown = serde_json::to_value(&status).unwrap();
            assert!(shown.get("agents").is_none(), "{shown}");
            assert_eq!(shown["readReason"], if reason == ReadReason::LedgerNewer { "ledgerNewer" } else { "ledgerUnreadable" });
            assert!(crate::agent_wire::trial_boot_script(&boot).is_none(), "the screen starts as OFF");
            assert!(crate::agent_wire::conversation_declaration(&boot).is_empty());
            assert_eq!(fs::read(&ledger).unwrap(), bytes, "the ledger is left as it was");
            assert_eq!(fs::read(temp.path().join(FLAG)).unwrap(), b"1\n");
        }
    }

    #[test]
    fn a_flag_left_on_starts_off_without_the_developer_request() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FLAG), b"1\n").unwrap();
        let mut product = Trial::read_requested(Ok(temp.path().to_owned()), false);
        assert_eq!((product.reason, product.generation()), (ReadReason::Disabled, None));
        assert!(!product.status().running_enabled);
        assert_eq!(product.agent_switches(), None);
        assert!(crate::agent_wire::Coordinator::boot(&mut product).is_none());
        assert_eq!(product.set_enabled(false).err(), Some("disabled"));
        assert_eq!(fs::read(temp.path().join(FLAG)).unwrap(), b"1\n");
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1, "no ledger is created");

        let developer = Trial::read_requested(Ok(temp.path().to_owned()), true);
        assert_eq!(developer.reason, ReadReason::Enabled);
        assert!(developer.generation().is_some());
        assert!(developer.agent_switches().is_some());
        assert_eq!(fs::read(temp.path().join(FLAG)).unwrap(), b"1\n");
    }

    #[test]
    fn old_trial_conversations_and_an_on_flag_do_not_intercept_terminal_closes() {
        use crate::agent_wire::{c2i2_tests, trial_boot_script, Coordinator};
        use crate::window_registry::{WindowFragment, WindowRegistry};

        let (runtime, prior, _) = c2i2_tests::boot_after_kill();
        drop(prior);
        let ledger = runtime.path().join("agent-wire/v1/ledger.json");
        let before = fs::read(&ledger).unwrap();
        assert_eq!(fs::read(runtime.path().join(FLAG)).unwrap(), b"1\n");
        let mut product = Trial::read_requested(Ok(runtime.path().to_owned()), false);
        let windows = WindowRegistry::new().with_agent_wire(Coordinator::boot(&mut product));
        assert!(windows.agent_wire().is_none());
        assert!(trial_boot_script(&product).is_none());
        for count in [2, 1] {
            let tabs: Vec<_> = (0..count).map(|id| serde_json::json!({
                "tab_id": format!("tab-{id}"), "session_id": format!("pty-{id}"), "type": "terminal",
            })).collect();
            assert!(windows.publish_live_fragment(WindowFragment {
                window_label: "main".into(),
                workspaces: vec![serde_json::json!({
                    "id": "fixture-workspace", "panes": [{ "pane_id": "fixture-pane", "tabs": tabs }],
                })], ..Default::default()
            }, None));
        }
        assert_eq!(fs::read(&ledger).unwrap(), before);
    }

    #[test]
    fn only_the_complete_on_flag_enables_the_trial() {
        let temp = tempfile::tempdir().unwrap();
        for (bytes, expected) in [
            (b"1\n".as_slice(), ReadReason::Enabled),
            (b"0\n", ReadReason::Disabled),
            (b"1", ReadReason::Invalid),
            (b"", ReadReason::Invalid),
            (b"1\r\n", ReadReason::Invalid),
            (b"!\n", ReadReason::Invalid),
        ] {
            fs::write(temp.path().join(FLAG), bytes).unwrap();
            let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
            assert_eq!(boot.reason, expected);
            assert_eq!(boot.generation().is_some(), expected == ReadReason::Enabled);
        }
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn c2ff_linked_flag_keeps_the_off_startup_path() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source-profile");
        let runtime = temp.path().join("test-profile");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&runtime).unwrap();
        fs::write(source.join(FLAG), b"1\n").unwrap();

        let enabled = Trial::read_at_startup(Ok(source.clone()));
        assert!(enabled.status().running_enabled);
        // The product's boot (review F-07 moved lib.rs from `from_boot` to `boot`).
        let mut ordinary = Trial::read_at_startup(Ok(runtime.clone()));
        assert!(crate::agent_wire::Coordinator::boot(&mut ordinary).is_none());

        fs::hard_link(source.join(FLAG), runtime.join(FLAG)).unwrap();
        let mut linked = Trial::read_at_startup(Ok(runtime.clone()));
        assert_eq!(linked.reason, ReadReason::Link);
        assert_eq!(linked.generation(), ordinary.generation());
        assert!(crate::agent_wire::Coordinator::boot(&mut linked).is_none());
        assert_eq!(linked.reason, ReadReason::Link);
        assert!(!runtime.join("agent-wire").exists());
        assert_eq!(fs::read(source.join(FLAG)).unwrap(), b"1\n");
    }

    #[test]
    fn unknown_replace_result_keeps_the_running_generation() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FLAG), b"1\n").unwrap();
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let generation = boot.generation();
        let result = boot.set_with(false, |path, enable| {
            replace_flag(path, enable)?;
            Err(io::Error::other("synthetic acknowledgement failure"))
        });
        assert!(result.is_err());
        assert_eq!(boot.generation(), generation);
        assert_eq!(boot.status().next_enabled, None);
        let next = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert!(!next.status().running_enabled);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn c2bf_off_does_not_read_or_write_the_flag_in_a_linked_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let other = temp.path().join("other-profile");
        let runtime = temp.path().join("trial-profile");
        fs::create_dir(&other).unwrap();
        fs::write(other.join(FLAG), b"1\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, &runtime).unwrap();
        #[cfg(windows)]
        {
            let output = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J", "trial-profile", "other-profile"])
                .current_dir(temp.path())
                .output()
                .unwrap();
            assert!(output.status.success(), "junction fixture failed: {:?}", output.status);
        }
        assert!(is_link(&fs::symlink_metadata(&runtime).unwrap()));
        let boot = Trial::read_at_startup(Ok(runtime));
        assert!(!boot.status().running_enabled);
        assert_eq!(boot.reason, ReadReason::Link);
        assert!(boot.set_enabled(false).is_err());
        assert_eq!(fs::read(other.join(FLAG)).unwrap(), b"1\n");
    }

    #[cfg(unix)]
    #[test]
    fn the_boot_flag_never_follows_a_link() {
        let temp = tempfile::tempdir().unwrap();
        let other = temp.path().join("other");
        fs::write(&other, b"1\n").unwrap();
        std::os::unix::fs::symlink(other, temp.path().join(FLAG)).unwrap();
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert_eq!(boot.reason, ReadReason::Link);
        assert!(!boot.status().running_enabled);
    }
}
