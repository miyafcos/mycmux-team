use serde::Serialize;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

const FLAG: &str = "agent-wire-trial.v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ReadReason {
    Enabled,
    Disabled,
    Missing,
    Invalid,
    Link,
    Unavailable,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrialStatus {
    pub running_enabled: bool,
    pub next_enabled: Option<bool>,
    next_revision: String,
    read_reason: ReadReason,
    pub generation: Option<Uuid>,
}

struct NextSetting {
    enabled: Option<bool>,
    revision: u64,
}

pub(crate) struct Trial {
    runtime: Option<PathBuf>,
    reason: ReadReason,
    generation: Option<Uuid>,
    next: Mutex<NextSetting>,
}

impl Trial {
    pub(crate) fn read_at_startup(runtime: Result<PathBuf, String>) -> Self {
        Self::read_with(runtime, read_flag)
    }

    fn read_with(
        runtime: Result<PathBuf, String>,
        read: impl FnOnce(&Path) -> ReadReason,
    ) -> Self {
        let runtime = runtime.ok();
        let reason = runtime.as_deref().map_or(ReadReason::Unavailable, |dir| read(&dir.join(FLAG)));
        Self {
            runtime,
            reason,
            generation: (reason == ReadReason::Enabled).then(Uuid::new_v4),
            next: Mutex::new(NextSetting { enabled: Some(reason == ReadReason::Enabled), revision: 0 }),
        }
    }

    pub(crate) fn runtime(&self) -> Option<&Path> {
        self.runtime.as_deref()
    }

    pub(crate) fn generation(&self) -> Option<Uuid> {
        self.generation
    }

    pub(crate) fn status(&self) -> TrialStatus {
        self.status_with(&self.next.lock().unwrap_or_else(|error| error.into_inner()))
    }

    pub(crate) fn set_enabled(&self, enabled: bool) -> Result<TrialStatus, &'static str> {
        self.set_with(enabled, replace_flag)
    }

    fn status_with(&self, next: &NextSetting) -> TrialStatus {
        TrialStatus {
            running_enabled: self.generation.is_some(),
            next_enabled: next.enabled,
            next_revision: next.revision.to_string(),
            read_reason: self.reason,
            generation: self.generation,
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

pub(super) fn open_record(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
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
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if is_link(&meta) || !meta.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

fn check_runtime(path: &Path) -> Result<(), ReadReason> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) => Err(ReadReason::Link),
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(ReadReason::Invalid),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Err(ReadReason::Missing),
        Err(_) => Err(ReadReason::Unavailable),
    }
}

#[cfg(unix)]
fn flag_link_count(file: &File) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata()?.nlink())
}

#[cfg(windows)]
fn flag_link_count(file: &File) -> io::Result<u64> {
    use crate::util::windows_file_information::{FileInformation, GetFileInformationByHandle};
    use std::os::windows::io::AsRawHandle;
    let mut info = FileInformation::default();
    // The same open handle supplies both the link count and the flag bytes.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(u64::from(info.links))
}

fn read_flag(path: &Path) -> ReadReason {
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
    // Both names are on the same volume and live for the duration of this call.
    if unsafe { MoveFileExW(old.as_ptr(), new.as_ptr(), REPLACE_EXISTING | WRITE_THROUGH) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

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
        let ordinary = Trial::read_at_startup(Ok(runtime.clone()));
        assert!(crate::agent_wire::Coordinator::from_boot(&ordinary).is_none());

        fs::hard_link(source.join(FLAG), runtime.join(FLAG)).unwrap();
        let linked = Trial::read_at_startup(Ok(runtime.clone()));
        assert_eq!(linked.reason, ReadReason::Link);
        assert_eq!(linked.generation(), ordinary.generation());
        assert!(crate::agent_wire::Coordinator::from_boot(&linked).is_none());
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
