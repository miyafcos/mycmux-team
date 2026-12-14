//! Free space on the destination volume, injectable per fixture (including worker threads).
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const GIB: u64 = 1 << 30;
pub(crate) const FLOOR: u64 = 3 * GIB;
pub(crate) const RESUME: u64 = 4 * GIB;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reason {
    Low,
    Unknown,
}

pub(crate) fn hold(bytes: Option<u64>, paused: bool, floor: u64, resume: u64) -> Option<Reason> {
    let required = if paused { resume } else { floor };
    match bytes {
        None => Some(Reason::Unknown),
        Some(n) if n < required => Some(Reason::Low),
        _ => None,
    }
}

/// Remember a pause across jobs, but never carry it over to another destination.
#[derive(Default)]
pub(crate) struct Watch(Mutex<HashMap<PathBuf, Reason>>);

impl Watch {
    pub(crate) fn check(
        &self,
        path: &Path,
        bytes: Option<u64>,
        floor: u64,
        resume: u64,
    ) -> Option<Reason> {
        let mut held = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let reason = hold(bytes, held.get(path) == Some(&Reason::Low), floor, resume);
        if let Some(reason) = reason {
            held.insert(path.to_owned(), reason);
        } else {
            held.remove(path);
        }
        reason
    }

    pub(crate) fn reason(&self, path: &Path) -> Option<Reason> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(path)
            .copied()
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Volume {
    drive: Option<char>,
    free_bytes: Option<u64>,
}

pub(crate) fn volume(path: &Path, free_bytes: Option<u64>) -> Volume {
    #[cfg(windows)]
    let drive = {
        use std::path::{Component, Prefix};
        let resolved = directory_for(path, Path::canonicalize);
        match resolved.as_deref().unwrap_or(path).components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(char::from(letter).to_ascii_uppercase()),
                _ => None,
            },
            _ => None,
        }
    };
    #[cfg(not(windows))]
    let drive = { let _ = path; None };
    Volume { drive, free_bytes }
}

pub(crate) fn available(destination: &Path) -> Option<u64> {
    #[cfg(test)]
    {
        fixture_available(destination)
    }
    #[cfg(not(test))]
    {
        measure(destination)
    }
}

pub(crate) fn measure(destination: &Path) -> Option<u64> {
    measure_with(destination, Path::canonicalize)
}

fn measure_with(destination: &Path, resolve: impl Fn(&Path) -> std::io::Result<PathBuf>) -> Option<u64> {
    free_on(&directory_for(destination, resolve)?)
}

fn directory_for(destination: &Path, resolve: impl Fn(&Path) -> std::io::Result<PathBuf>) -> Option<PathBuf> {
    // A first run may have neither the file nor its immediate parent yet.
    // Resolve junctions/symlinks before probing, including a linked database.
    for candidate in destination.ancestors() {
        match resolve(candidate) {
            Ok(p) => return if p.is_dir() { Some(p) } else { p.parent().map(Path::to_owned) },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            // Some virtual volumes do not support canonicalization. Probe
            // the closest existing directory using the original spelling.
            Err(_) => return candidate.ancestors().find(|p| p.is_dir()).map(Path::to_owned),
        }
    }
    None
}

// A single path query avoids enumerating and waking every volume on each
// live transcript update. Both APIs report the caller's available quota.
#[cfg(windows)]
fn free_on(directory: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            free: *mut u64,
            total: *mut u64,
            disk_free: *mut u64,
        ) -> i32;
    }
    let path: Vec<_> = directory.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: path is NUL-terminated, free is writable and both totals are optional.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(unix)]
fn free_on(directory: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(directory.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is a C string, and a successful call initializes info.
    if unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
}

#[cfg(test)]
#[derive(Clone, Copy)]
enum Probe {
    Bytes(Option<u64>),
    Forbidden,
}

#[cfg(test)]
static FIXTURES: std::sync::LazyLock<Mutex<HashMap<PathBuf, Probe>>> =
    std::sync::LazyLock::new(Default::default);

#[cfg(test)]
fn fixture_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let plain = crate::pty::path_norm::strip_extended_length_prefix(&path.to_string_lossy());
        PathBuf::from(plain.to_lowercase())
    }
    #[cfg(not(windows))]
    path.to_owned()
}

#[cfg(test)]
pub(crate) fn simulate(path: &Path, bytes: Option<u64>) {
    FIXTURES.lock().unwrap().insert(fixture_key(path), Probe::Bytes(bytes));
}

#[cfg(test)]
pub(crate) fn forbid_probe(path: &Path) {
    FIXTURES.lock().unwrap().insert(fixture_key(path), Probe::Forbidden);
}

#[cfg(test)]
fn fixture_available(path: &Path) -> Option<u64> {
    let key = fixture_key(path);
    let probe = FIXTURES.lock().unwrap().get(&key).copied();
    let probe = probe.or_else(|| {
        let resolved = directory_for(path, Path::canonicalize);
        let fixtures = FIXTURES.lock().unwrap();
        let nearest = |p: &Path| fixture_key(p).ancestors().find_map(|p| fixtures.get(p).copied());
        resolved.as_deref().and_then(nearest).or_else(|| nearest(path))
    });
    match probe {
        Some(Probe::Bytes(bytes)) => bytes,
        Some(Probe::Forbidden) => panic!("the mirror is disabled"),
        None => Some(u64::MAX),
    }
}

#[cfg(test)]
#[test]
fn storage_r2_history_virtual_volume_uses_an_existing_parent_if_resolution_is_denied() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("not-yet-created/history.db");
    let result = measure_with(&target, |_| Err(std::io::ErrorKind::PermissionDenied.into()));
    assert!(result.is_some());
}
