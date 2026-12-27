use serde::Serialize;
#[cfg(any(test, target_os = "windows"))]
use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::commands::artifact::{
    artifact_path_from_uri, decode_link_candidate, decode_local_file_target, has_local_prefix,
};
use crate::pty::path_norm::posix_drive_to_windows;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLocalPathLink {
    pub existing_prefix: String,
    pub is_dir: bool,
}

/// Open the target in the OS file manager. Files are "revealed" (parent
/// opened with the file selected); directories are opened directly.
/// Cross-platform; mycmux ships on Windows so that path is the one
/// exercised in production.
#[tauri::command(async)]
pub async fn reveal_in_explorer(
    _trusted: crate::ipc_caller::TrustedAppCaller, path: String) -> Result<(), String> {
    crate::util::task::run_blocking("reveal_in_explorer", move || {
        reveal_path_in_os_file_manager(Path::new(&path))
    }).await
}

/// Open a file with the OS default application. For directories this is a
/// no-op in spirit (the UI hides this menu item for dirs). Cross-platform;
/// Windows delegates to Explorer so local files use the registered default app.
#[tauri::command(async)]
pub async fn open_with_default(
    _trusted: crate::ipc_caller::TrustedAppCaller, path: String) -> Result<(), String> {
    crate::util::task::run_blocking("open_with_default", move || {
        open_path_with_default_app_impl(Path::new(&path))
    }).await
}

#[cfg(any(windows, test))]
fn local_disk_device(name: &str) -> bool {
    // A mapped share can append a server and share to a volume name.
    if let Some(volume) = name.strip_prefix(r"\Device\Volume{") {
        return volume
            .split_once('}')
            .is_some_and(|(id, rest)| !id.is_empty() && !id.contains('\\') && rest.is_empty());
    }
    [r"\Device\Harddisk", r"\Device\CdRom", r"\Device\Floppy", r"\Device\Ramdisk"]
        .iter()
        .any(|prefix| name.starts_with(*prefix))
}

#[cfg(windows)]
fn local_link_drive(letter: u8) -> bool {
    // Read the DOS device name locally. Even a stat of the drive root can
    // reconnect a disconnected share and stall link detection.
    #[link(name = "kernel32")]
    extern "system" {
        fn QueryDosDeviceW(name: *const u16, target: *mut u16, capacity: u32) -> u32;
    }
    let name = [u16::from(letter), b':' as u16, 0];
    let mut target = [0u16; 512];
    // SAFETY: name is NUL-terminated and capacity is the writable length in WCHARs.
    let count = unsafe { QueryDosDeviceW(name.as_ptr(), target.as_mut_ptr(), target.len() as u32) };
    let current = target[..count as usize]
        .split(|&ch| ch == 0)
        .next()
        .unwrap_or_default();
    local_disk_device(&String::from_utf16_lossy(current))
}

#[cfg(not(windows))]
fn local_link_drive(_: u8) -> bool {
    false
}

#[tauri::command(async)]
pub async fn local_link_drives(_trusted: crate::ipc_caller::TrustedAppCaller) -> String {
    (b'A'..=b'Z')
        .filter(|&letter| local_link_drive(letter))
        .map(char::from)
        .collect()
}

#[tauri::command(async)]
pub async fn is_local_document_path(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    path: String,
) -> bool {
    check_asset_path_is_local(path).await
}

#[tauri::command(async)]
pub async fn resolve_local_path_links(
    candidates: Vec<String>,
) -> Vec<Option<ResolvedLocalPathLink>> {
    let candidate_count = candidates.len();
    tauri::async_runtime::spawn_blocking(move || {
        candidates
            .iter()
            .map(|candidate| resolve_local_path_link(candidate))
            .collect()
    })
    .await
    .unwrap_or_else(|_| vec![None; candidate_count])
}

fn resolve_local_path_link(candidate: &str) -> Option<ResolvedLocalPathLink> {
    // Recheck at the point of use: a drive can be remapped since the UI asked.
    resolve_link_if_local(candidate, local_link_drive, probe_local_path_link)
}

fn resolve_link_if_local(
    candidate: &str,
    local_drive: impl FnOnce(u8) -> bool,
    probe: impl FnOnce(&str) -> Option<ResolvedLocalPathLink>,
) -> Option<ResolvedLocalPathLink> {
    // The candidate can still include a time or URL after the path.
    let decoded = decode_link_candidate(candidate.trim());
    if !link_path_is_local(&decoded, local_drive) {
        return None;
    }
    probe(candidate)
}

pub(super) async fn check_asset_path_is_local(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || asset_path_is_local(&path))
        .await
        .unwrap_or(false)
}

pub(super) fn asset_path_is_local(decoded: &str) -> bool {
    // A native /x/... asset on Unix is not an MSYS drive.
    let local = |path: &str| {
        path_is_local(path, |letter| !cfg!(windows) || local_link_drive(letter), volume_is_local)
    };
    local(decoded) && link_target_is_local(Path::new(decoded), local)
}

/// A folder on this disk can be a link to a share. A file that opens but has no
/// resolved name counts as shared. A missing file has nothing to run, and it is
/// checked again when it is served.
fn link_target_is_local(path: &Path, local: impl Fn(&str) -> bool) -> bool {
    match std::fs::canonicalize(path) {
        Ok(target) => local(&target.to_string_lossy()),
        Err(_) => !path.exists(),
    }
}

#[cfg(target_os = "macos")]
fn volume_is_local(path: &str) -> bool {
    let Ok(path) = std::ffi::CString::new(path) else { return false };
    let mut stats = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: path is NUL-terminated and statfs fills the buffer on success.
    unsafe {
        libc::statfs(path.as_ptr(), stats.as_mut_ptr()) == 0
            && stats.assume_init().f_flags & libc::MNT_LOCAL as u32 != 0
    }
}

#[cfg(not(target_os = "macos"))]
fn volume_is_local(_: &str) -> bool {
    false
}

fn link_path_is_local(decoded: &str, local_drive: impl FnOnce(u8) -> bool) -> bool {
    // A terminal link must not touch a potentially disconnected mount before a click.
    path_is_local(decoded, local_drive, |_| false)
}

fn path_is_local(
    decoded: &str,
    local_drive: impl FnOnce(u8) -> bool,
    local_volume: impl FnOnce(&str) -> bool,
) -> bool {
    let first_word = decoded.split(is_local_path_boundary_char).next().unwrap_or_default();
    if !has_local_prefix(decoded) || first_word.contains("://") {
        return false;
    }
    let path = decoded.strip_prefix(r"\\?\").unwrap_or(decoded);
    match path.as_bytes() {
        [drive, b':', ..] | [b'/', drive, b':' | b'/', ..] if drive.is_ascii_alphabetic() => {
            if !local_drive(drive.to_ascii_uppercase()) {
                return false;
            }
        }
        [b'/' | b'\\', b'/' | b'\\', ..] => return false,
        _ => {}
    }
    if path.starts_with('/') {
        let mut depth = 0usize;
        for part in path.split('/') {
            match part {
                "" | "." => {}
                ".." => depth = depth.saturating_sub(1),
                _ if depth == 0 && part.eq_ignore_ascii_case("Volumes") => return local_volume(path),
                _ => depth += 1,
            }
        }
    }
    true
}

fn probe_local_path_link(candidate: &str) -> Option<ResolvedLocalPathLink> {
    // FE-N2 fast path: most candidates fished out of terminal output are not
    // real paths at all (paths from another machine/container, typos, plain
    // prose that happens to contain a drive-letter-shaped substring, ...).
    // Before trying up to 64 word-boundary-cut substrings (each up to two
    // stats), check whether the drive root + first real directory component
    // exists at all. Every cut prefix is a textual prefix of `candidate`
    // (see `local_path_candidate_cut_prefixes`), so if that minimal root is
    // missing, no cut prefix can resolve to an existing path either and the
    // whole scan can be skipped in one stat.
    if !candidate_root_component_exists(candidate) {
        return None;
    }
    for existing_prefix in local_path_candidate_cut_prefixes(candidate) {
        if is_bare_local_path_prefix(existing_prefix) {
            continue;
        }
        // A rejected component must not reach the raw spelling fallback.
        let Ok(path) = artifact_path_from_uri(existing_prefix) else {
            continue;
        };
        let Some(metadata) = fs::metadata(path).ok().or_else(|| {
            local_path_candidate_to_path(existing_prefix).and_then(|path| fs::metadata(path).ok())
        }) else {
            continue;
        };
        if metadata.is_dir() || metadata.is_file() {
            return Some(ResolvedLocalPathLink {
                existing_prefix: existing_prefix.to_string(),
                is_dir: metadata.is_dir(),
            });
        }
    }
    None
}

fn local_path_candidate_cut_prefixes(candidate: &str) -> Vec<&str> {
    let mut prefixes = Vec::new();
    push_candidate_cut_prefix(&mut prefixes, candidate);
    for (index, ch) in candidate.char_indices().rev() {
        if prefixes.len() >= 64 {
            break;
        }
        if is_local_path_boundary_char(ch) {
            push_candidate_cut_prefix(&mut prefixes, &candidate[..index]);
        }
    }
    prefixes
}

/// Cheap existence pre-filter for `resolve_local_path_link`.
///
/// Deliberately does *not* reuse the word-boundary-cut prefixes from
/// `local_path_candidate_cut_prefixes` as the "shortest candidate" to probe:
/// those cuts land on prose word boundaries (spaces, `、`, `。`, ...), which
/// can fall *inside* a single real path component (e.g. a directory literally
/// named "my folder"). Checking existence of such a cut could reject a
/// candidate whose real, longer prefix does exist.
///
/// Instead this walks `candidate`'s actual path components (real separators:
/// `\` / `/` only) and checks just the drive root plus first directory. That
/// is a genuine filesystem ancestor of anything `local_path_candidate_cut_prefixes`
/// could ever produce from `candidate` (every cut is a textual prefix of the
/// original string, so it shares this same leading root), so rejecting when
/// it is missing cannot produce a false negative. It mainly catches paths
/// that reference a different machine/container/OS root (e.g. `/home/...`,
/// `/app/...` copy-pasted from other terminal output) in a single stat,
/// rather than a fully accurate "does the full path exist" answer — a
/// missing leaf several components deep still falls through to the normal
/// scan below, which is unavoidable without duplicating real path-component
/// awareness into the word-boundary cutter itself.
fn candidate_root_component_exists(candidate: &str) -> bool {
    let Some(path) = local_path_candidate_to_path(candidate) else {
        // Empty or non-local: stop before the root stat and the prefix scan.
        return false;
    };
    let root: PathBuf = path.components().take(3).collect();
    // A short path can include trailing prose even in this first component.
    // In that case defer to the individually validated cuts.
    if root.as_os_str().is_empty()
        || root == path
        || root.to_string_lossy().contains(is_local_path_boundary_char)
        || decode_local_file_target(&root.to_string_lossy()).is_none()
    {
        return true;
    }
    root.exists()
}

fn push_candidate_cut_prefix<'a>(prefixes: &mut Vec<&'a str>, candidate: &'a str) {
    let trimmed = candidate.trim_end_matches(is_local_path_cut_trim_char);
    if trimmed.is_empty() || prefixes.last().copied() == Some(trimmed) {
        return;
    }
    prefixes.push(trimmed);
}

fn is_local_path_boundary_char(ch: char) -> bool {
    matches!(ch, ' ' | '\u{3000}' | '\t' | '、' | '。' | '・')
}

fn is_local_path_cut_trim_char(ch: char) -> bool {
    is_local_path_boundary_char(ch)
        || matches!(ch, '.' | ',' | ';' | ':' | ')' | ']' | '}' | '+' | '＋')
}

fn is_bare_local_path_prefix(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix("file:///") {
        return is_bare_drive_path_prefix(rest);
    }
    is_bare_drive_path_prefix(value) || is_bare_msys_drive_prefix(value)
}

fn is_bare_drive_path_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn is_bare_msys_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b'/'
}

fn local_path_candidate_to_path(value: &str) -> Option<PathBuf> {
    let mut path = value.trim();
    if path.is_empty() {
        return None;
    }
    if path.as_bytes().len() >= 7 && path.as_bytes()[..7].eq_ignore_ascii_case(b"file://") {
        path = &path[7..];
        if cfg!(windows) && path.starts_with('/') && path.len() > 2 && path.as_bytes()[2] == b':' {
            path = &path[1..];
        }
    }
    has_local_prefix(path).then(|| PathBuf::from(posix_drive_to_windows(path)))
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileTime {
    pub path: String,
    /// The newer of the creation and the modification time, in Unix milliseconds.
    pub changed_at: u64,
    pub created_at: Option<u64>,
    pub modified_at: Option<u64>,
}

impl LocalFileTime {
    fn from_times(path: String, created: Option<SystemTime>, modified: Option<SystemTime>) -> Option<Self> {
        let millis = |time: SystemTime| time.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64);
        let created_at = created.and_then(millis);
        let modified_at = modified.and_then(millis);
        Some(Self {
            path,
            changed_at: created_at.max(modified_at)?,
            created_at,
            modified_at,
        })
    }
}

const FILE_TIME_MAX_PATHS: usize = 64;
const FILE_TIME_WAIT: Duration = Duration::from_secs(3);
// A stat on a dead drive cannot be cancelled, so bound the threads it can hold.
const FILE_TIME_MAX_PROBES: usize = 16;
static FILE_TIME_PROBES: AtomicUsize = AtomicUsize::new(0);

/// Times of the paths that are existing regular files. Anything else, including
/// a file that does not answer in time, is left out.
#[tauri::command]
pub async fn local_file_times(
    _trusted: crate::ipc_caller::TrustedAppCaller, paths: Vec<String>) -> Result<Vec<LocalFileTime>, String> {
    crate::util::task::run_blocking("local_file_times", move || {
        Ok(local_file_times_within(paths, FILE_TIME_WAIT, local_file_time))
    })
    .await
}

/// The path rules of the file actions, minus shares: this runs without a click,
/// and merely looking at a share sends the user's credentials to its server.
fn file_time_path(raw: &str) -> Option<PathBuf> {
    // Space repair can select a different file from the one named in the reply.
    let decoded = decode_local_file_target(raw)?;
    let path = decoded.strip_prefix(r"\\?\").unwrap_or(&decoded);
    if matches!(path.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..]) {
        return None;
    }
    #[cfg(windows)]
    let decoded = posix_drive_to_windows(&decoded);
    let path = PathBuf::from(decoded);
    path.is_absolute().then_some(path)
}

fn local_file_time(raw: String, path: &Path) -> Option<LocalFileTime> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    LocalFileTime::from_times(raw, metadata.created().ok(), metadata.modified().ok())
}

/// Paths on one drive or volume share a thread, so a slow one cannot hide the others.
fn file_time_root(raw: &str) -> String {
    let path = raw.trim().replace('\\', "/").to_ascii_lowercase();
    let path = path.trim_start_matches("file:///");
    match path.as_bytes() {
        [drive, b':', ..] => char::from(*drive).to_string(),
        [b'/', drive, b'/', ..] => char::from(*drive).to_string(),
        _ => path
            .trim_start_matches('/')
            .strip_prefix("volumes/")
            .and_then(|rest| rest.split('/').next())
            .unwrap_or_default()
            .to_string(),
    }
}

fn local_file_times_within(
    mut paths: Vec<String>,
    wait: Duration,
    probe: impl Fn(String, &Path) -> Option<LocalFileTime> + Send + Sync + 'static,
) -> Vec<LocalFileTime> {
    paths.truncate(FILE_TIME_MAX_PATHS);
    let mut times = vec![None; paths.len()];
    let mut roots = std::collections::HashMap::<String, Vec<(usize, String, PathBuf)>>::new();
    for (index, raw) in paths.into_iter().enumerate() {
        if let Some(path) = file_time_path(&raw) {
            roots.entry(file_time_root(&raw)).or_default().push((index, raw, path));
        }
    }
    let deadline = Instant::now() + wait;
    let probe = Arc::new(probe);
    let (sender, receiver) = mpsc::channel();
    for group in roots.into_values() {
        if FILE_TIME_PROBES.fetch_add(1, Ordering::SeqCst) >= FILE_TIME_MAX_PROBES {
            FILE_TIME_PROBES.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let (sender, probe) = (sender.clone(), Arc::clone(&probe));
        let spawned = std::thread::Builder::new().name("file-times".into()).spawn(move || {
            for (index, raw, path) in group {
                // The caller has stopped waiting once the channel is closed.
                if sender.send((index, probe(raw, &path))).is_err() {
                    break;
                }
            }
            FILE_TIME_PROBES.fetch_sub(1, Ordering::SeqCst);
        });
        if spawned.is_err() {
            FILE_TIME_PROBES.fetch_sub(1, Ordering::SeqCst);
        }
    }
    drop(sender);
    while let Ok((index, time)) = receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        times[index] = time;
    }
    times.into_iter().flatten().collect()
}

#[tauri::command(async)]
pub async fn reveal_path_in_explorer(
    _trusted: crate::ipc_caller::TrustedAppCaller, uri: String) -> Result<(), String> {
    crate::util::task::run_blocking("reveal_path_in_explorer", move || {
        let path = artifact_path_from_uri(&uri)?;
        reveal_path_in_os_file_manager(&path)
    })
    .await
}

#[tauri::command(async)]
pub async fn open_path_with_default_app(
    _trusted: crate::ipc_caller::TrustedAppCaller, uri: String) -> Result<(), String> {
    crate::util::task::run_blocking("open_path_with_default_app", move || {
        let path = artifact_path_from_uri(&uri)?;
        open_path_with_default_app_impl(&path)
    })
    .await
}

fn file_action_diagnostic(path: &Path, normalized: bool, route: &str, outcome: &str) -> String {
    let bytes = path.as_os_str().as_encoded_bytes();
    let format = if bytes.starts_with(br"\\?\") {
        "extended"
    } else if bytes.starts_with(br"\\") {
        "unc"
    } else if matches!(bytes, [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic()) {
        "drive"
    } else if path.is_absolute() {
        "absolute"
    } else {
        "relative"
    };
    format!("input={format} normalized={normalized} route={route} outcome={outcome}")
}

fn launch_file_action(
    scope: &str, original: &Path, normalized: bool, route: &str, mut command: std::process::Command,
) -> Result<(), String> {
    let result = command.spawn();
    let outcome = if result.is_ok() { "spawned" } else { "spawn_failed" };
    crate::diag::warn(scope, &file_action_diagnostic(original, normalized, route, outcome));
    result.map(|_| ()).map_err(|error| format!("failed to launch file manager or default app: {error}"))
}

#[cfg(any(test, target_os = "macos"))]
fn macos_reveal_in_parent(path: &Path, is_dir: bool) -> bool {
    // Opening a bundle as a directory can launch it instead of showing its location.
    !is_dir || path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
        ["app", "workflow", "scptd", "pkg", "mpkg"]
            .iter()
            .any(|bundle| ext.eq_ignore_ascii_case(bundle))
    })
}

/// Both reveal commands select files and app bundles, and open ordinary directories.
pub(super) fn reveal_path_in_os_file_manager(path: &Path) -> Result<(), String> {
    reveal_path_in_os_file_manager_with_original(path, path)
}

/// Reveal the checked path, preserving the original spelling for mapped-drive lookup.
pub(super) fn reveal_path_in_os_file_manager_with_original(path: &Path, original: &Path) -> Result<(), String> {
    if !path.exists() {
        crate::diag::warn("reveal", &file_action_diagnostic(original, false, "none", "missing"));
        return Err("ファイルまたはフォルダが見つかりません。場所を確認してください。".into());
    }
    let normalized = path.canonicalize();
    let canonical = normalized.as_deref().unwrap_or(path);
    let is_dir = canonical.is_dir();
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let target = windows_target_from_canonical(&normalized, path, original, |path| std::path::absolute(path));
        let mut command = std::process::Command::new("explorer.exe");
        command.raw_arg(windows_explorer_command_line(&target, is_dir));
        return launch_file_action("reveal", original, normalized.is_ok(),
            if is_dir { "explorer-open" } else { "explorer-select" }, command);
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("open");
        let select = macos_reveal_in_parent(canonical, is_dir);
        if select { command.arg("-R"); }
        command.arg(canonical);
        return launch_file_action("reveal", original, normalized.is_ok(),
            if select { "open-reveal" } else { "open" }, command);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if is_dir { canonical } else { canonical.parent().unwrap_or(canonical) };
        let mut command = std::process::Command::new("xdg-open");
        command.arg(target);
        return launch_file_action("reveal", original, normalized.is_ok(), "xdg-open", command);
    }
    #[allow(unreachable_code)]
    Err("unsupported platform".into())
}

fn open_path_with_default_app_impl(path: &Path) -> Result<(), String> {
    if !path.exists() {
        crate::diag::warn("open", &file_action_diagnostic(path, false, "none", "missing"));
        return Err("ファイルまたはフォルダが見つかりません。場所を確認してください。".into());
    }
    let normalized = path.canonicalize();
    #[cfg(target_os = "windows")]
    let (route, target) = ("explorer.exe",
        windows_shell_path(&windows_target_from_canonical(&normalized, path, path, |path| std::path::absolute(path))));
    #[cfg(target_os = "macos")]
    let (route, target) = ("open", normalized.as_deref().unwrap_or(path));
    #[cfg(all(unix, not(target_os = "macos")))]
    let (route, target) = ("xdg-open", normalized.as_deref().unwrap_or(path));
    #[cfg(any(target_os = "windows", unix))]
    {
        let mut command = std::process::Command::new(route);
        command.arg(target);
        return launch_file_action("open", path, normalized.is_ok(), route, command);
    }
    #[allow(unreachable_code)]
    Err("unsupported platform".into())
}

#[cfg(any(test, target_os = "windows"))]
const WINDOWS_VERBATIM_UNC_PREFIX: &str = r"\\?\UNC\";

// Inspect Windows path spelling without using the host OS's path parser.
#[cfg(any(test, target_os = "windows"))]
fn select_windows_explorer_path(
    original_absolute: Option<PathBuf>,
    canonical: &Path,
) -> Cow<'_, Path> {
    if let Some(absolute) = original_absolute {
        let bytes = absolute.as_os_str().as_encoded_bytes();
        let drive_path = bytes.strip_prefix(br"\\?\").unwrap_or(bytes);
        if matches!(drive_path, [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
            && canonical
                .as_os_str()
                .as_encoded_bytes()
                .starts_with(WINDOWS_VERBATIM_UNC_PREFIX.as_bytes())
        {
            return Cow::Owned(absolute);
        }
    }
    Cow::Borrowed(canonical)
}

#[cfg(any(test, target_os = "windows"))]
fn windows_target_from_canonical<'a>(
    canonical: &'a std::io::Result<PathBuf>,
    fallback: &'a Path,
    original: &Path,
    absolute: impl FnOnce(&Path) -> std::io::Result<PathBuf>,
) -> Cow<'a, Path> {
    match canonical {
        Ok(path) => select_windows_explorer_path(absolute(original).ok(), path),
        Err(_) => Cow::Borrowed(fallback),
    }
}

#[cfg(all(test, target_os = "windows"))]
fn windows_explorer_target<'a>(original: Option<&Path>, canonical: &'a Path) -> Cow<'a, Path> {
    let absolute = original.and_then(|path| std::path::absolute(path).ok());
    select_windows_explorer_path(absolute, canonical)
}

/// Preprocess a Windows path for handing to explorer.exe (open or reveal).
/// Strips the `\\?\` long-path prefix (including UNC), normalizes separators,
/// and drops trailing backslashes except for a drive root (`C:\`).
#[cfg(any(test, target_os = "windows"))]
fn windows_shell_path(path: &Path) -> String {
    let mut value = path.to_string_lossy().into_owned();
    const LONG_PREFIX: &str = r"\\?\";
    if let Some(rest) = value.strip_prefix(WINDOWS_VERBATIM_UNC_PREFIX) {
        value = format!(r"\\{rest}");
    } else if let Some(rest) = value.strip_prefix(LONG_PREFIX) {
        value = rest.to_string();
    }
    value = value.replace('/', r"\");
    while value.ends_with('\\') {
        let without = &value[..value.len() - 1];
        if is_windows_drive_letter_colon(without) {
            break;
        }
        value.truncate(value.len() - 1);
        if value.is_empty() {
            break;
        }
    }
    value
}

#[cfg(any(test, target_os = "windows"))]
fn is_windows_drive_letter_colon(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

#[cfg(target_os = "windows")]
fn is_windows_drive_root(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
}

/// Returns the COMPLETE command line to hand to explorer.exe via raw_arg.
/// file -> `/select,"C:\dir\file"` ; directory -> `"C:\dir"` ; drive root -> `C:\` (unquoted)
#[cfg(target_os = "windows")]
fn windows_explorer_command_line(path: &Path, is_dir: bool) -> String {
    let shell_path = windows_shell_path(path);
    if is_windows_drive_root(&shell_path) {
        return shell_path;
    }
    if is_dir {
        format!("\"{shell_path}\"")
    } else {
        format!("/select,\"{shell_path}\"")
    }
}

#[cfg(test)]
mod windows_explorer_path_tests {
    use super::*;

    #[test]
    fn decoded_document_paths_use_the_current_drive_mapping() {
        for path in ["X:/team/report.html", r"x:\team\report.htm"] {
            assert!(!link_path_is_local(path, |drive| drive == b'C'));
            assert!(link_path_is_local(path, |drive| drive == b'X'));
        }
        #[cfg(windows)]
        assert!(link_path_is_local(r"\\?\x:\team\report.htm", |drive| drive == b'X'));
        for path in ["//server/team/report.html", "/Volumes/Team/report.html"] {
            assert!(!link_path_is_local(path, |_| true));
        }
        assert!(link_path_is_local("/Users/demo/Volumes/report.html", |_| false));
    }

    #[test]
    fn a_link_on_this_disk_is_judged_by_the_folder_it_leads_to() {
        let dir = tempfile::tempdir().unwrap();
        let share = dir.path().join("share");
        std::fs::create_dir(&share).unwrap();
        std::fs::write(share.join("doc.html"), "x").unwrap();
        let link = dir.path().join("link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&share, &link).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .args([&link, &share])
            .output()
            .unwrap()
            .status
            .success());
        let on_this_disk = |path: &str| !Path::new(path).components().any(|part| part.as_os_str() == "share");
        assert!(on_this_disk(link.join("doc.html").to_str().unwrap()));
        assert!(!link_target_is_local(&link.join("doc.html"), on_this_disk));
        assert!(link_target_is_local(&link.join("doc.html"), |_| true));
        assert!(link_target_is_local(&link.join("missing.html"), on_this_disk));
        assert!(asset_path_is_local(link.join("doc.html").to_str().unwrap()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn local_mac_volumes_are_allowed_for_assets_but_not_link_probes() {
        // The mount directory itself is local even without a USB disk attached.
        assert!(asset_path_is_local("/Volumes"));
        let path = "/Volumes/External Disk/chart.html";
        assert!(path_is_local(path, |_| false, |target| target == path));
        assert!(!path_is_local(path, |_| true, |_| false));
        assert!(!link_path_is_local(path, |_| true));
    }

    #[test]
    fn network_and_disconnected_drives_never_reach_the_filesystem_probe() {
        let mut probes = Vec::new();
        for candidate in [
            r"X:\team\report.html",
            r"\\?\x:\team\report.pdf",
            "/x/team/report.xlsx",
            "file:///X:/team/report.docx",
            "file:///X%3A/team/report.docx",
            "FILE:///x%3a/team/report.md: 3 rows",
            "X%3A/team/report.md at 12:30",
            "file://host/team/report.md and https://example.com",
            "file:%2F%2Fhost/team/report.md",
            "https://example.com/report.md",
            "%5C%5Cserver%5Cteam%5Creport.md: 3 rows",
            "file:///%2Fserver/team/report.md at 12:30",
            "/Users/My Docs/../../%56olumes/team/report.md and https://example.com",
            r"\\server\team\report.md",
            "//server/team/report.md",
            "/Volumes/team/report.md",
            "file:///Volumes/team/report.md",
            "/Volumes/team/../other/report.md",
            "/Users/example/../../Volumes/share/report.md",
        ] {
            let result = resolve_link_if_local(candidate, |drive| drive == b'C', |value| {
                probes.push(value.to_owned());
                None
            });
            assert!(result.is_none());
        }
        assert!(probes.is_empty(), "{probes:?}");
        for local in ["C:/work/doc.md", "/c/team/file.html", "/Users/example/Volumes/doc.md"] {
            let _ = resolve_link_if_local(local, |drive| drive == b'C', |value| {
                probes.push(value.to_owned());
                None
            });
        }
        assert_eq!(probes.len(), 3);
    }

    #[test]
    fn resolve_local_path_link_keeps_files_and_directories_before_prose() {
        let temp = tempfile::tempdir().unwrap();
        let docs = temp.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let file = docs.join("report.csv");
        fs::write(&file, b"a,b\n").unwrap();

        for (target, suffix, is_dir) in [
            (&file, ": 3 rows", false),
            (&file, " を 12:30 に更新しました", false),
            (&file, " と https://example.com を見る", false),
            (&docs, ": 資料の置き場", true),
        ] {
            let existing_prefix = target.to_string_lossy().into_owned();
            let candidate = format!("{existing_prefix}{suffix}");
            assert_eq!(
                resolve_local_path_link(&candidate),
                Some(ResolvedLocalPathLink { existing_prefix, is_dir }),
                "{candidate}",
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn a_trailing_url_must_not_become_part_of_the_root_probe() {
        // A URL adds extra path components even if the file is directly under /tmp.
        assert!(candidate_root_component_exists("/tmp/report.md と https://example.com"));
    }

    #[test]
    fn rejected_uri_does_not_fall_back_to_a_literal_file() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("doc%3A%2F%2Fref.csv");
        fs::write(&file, b"literal").unwrap();

        assert_eq!(probe_local_path_link(&file.to_string_lossy()), None);
    }

    #[test]
    fn macos_reveals_application_bundles_without_launching_them() {
        for bundle in ["Tool.app", "Tool.APP/", "Task.workflow", "Script.scptd", "Installer.pkg"] {
            assert!(macos_reveal_in_parent(Path::new(bundle), true), "{bundle}");
        }
        assert!(macos_reveal_in_parent(Path::new("run.command"), false));
        assert!(!macos_reveal_in_parent(Path::new("/Volumes/team/docs"), true));
    }

    #[test]
    fn only_known_local_dos_devices_are_probed() {
        assert!(local_disk_device(r"\Device\HarddiskVolume3"));
        assert!(local_disk_device(r"\Device\Volume{12345678-1234-1234-1234-123456789abc}"));
        for remote in [
            r"\Device\Volume{12345678-1234-1234-1234-123456789abc}\server\share",
            r"\Device\Volume{12345678-1234-1234-1234-123456789abc}\server\share{other}",
            r"\Device\Mup\server\share",
            r"\Device\LanmanRedirector\;X:1234\server\share",
            r"\Device\WebDavRedirector\server\share",
            r"\??\UNC\server\share",
            "",
        ] {
            assert!(!local_disk_device(remote), "{remote}");
        }
    }

    #[test]
    fn l6_keeps_the_original_verbatim_mapped_drive() {
        assert_eq!(
            shell_path(Some(r"\\?\X:\project\fixture.txt"), r"\\?\UNC\server\share\project\fixture.txt"),
            r"X:\project\fixture.txt"
        );
        assert_eq!(shell_path(Some(r"\\?\X:\"), r"\\?\UNC\server\share\"), r"X:\");
        assert_eq!(
            shell_path(Some(r"\\?\UNC\server\share\old"), r"\\?\UNC\server\share\new"),
            r"\\server\share\new"
        );
    }


    fn shell_path(original_absolute: Option<&str>, canonical: &str) -> String {
        let target =
            select_windows_explorer_path(original_absolute.map(PathBuf::from), Path::new(canonical));
        windows_shell_path(&target)
    }

    #[test]
    fn shell_target_uses_the_fallback_after_canonicalization_fails() {
        let failure = Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        let fallback = Path::new(r"relative\record.txt");
        let target = windows_target_from_canonical(&failure, fallback, Path::new(r"X:\alias"), |_| {
            panic!("the failed canonicalization must not select the alternate path");
        });
        assert_eq!(target.as_ref(), fallback);
    }

    #[test]
    fn shell_target_absolutizes_the_original_relative_input() {
        let canonical = Ok(PathBuf::from(r"\\?\UNC\server\share\record.txt"));
        let original = Path::new(r"relative\record.txt");
        let target = windows_target_from_canonical(&canonical, Path::new("fallback"), original, |raw| {
            assert_eq!(raw, original);
            Ok(PathBuf::from(r"X:\relative\record.txt"))
        });
        assert_eq!(target.as_ref(), Path::new(r"X:\relative\record.txt"));
    }

    #[test]
    fn mapped_directory_keeps_drive_path_and_strips_trailing_separator() {
        assert_eq!(
            shell_path(Some(r"X:\dir\sub\"), r"\\?\UNC\server\Share-1\dir\sub"),
            r"X:\dir\sub"
        );
    }

    #[test]
    fn mapped_file_keeps_spaces_and_japanese_and_normalizes_separators() {
        assert_eq!(
            shell_path(
                Some("X:/dir/a b/ファイル.pdf"),
                r"\\?\UNC\server\Share-1\dir\a b\ファイル.pdf",
            ),
            r"X:\dir\a b\ファイル.pdf"
        );
    }

    #[test]
    fn junction_to_mapped_drive_keeps_original_path() {
        assert_eq!(
            shell_path(
                Some(r"C:\Users\u\会社 Dropbox\名前\dir"),
                r"\\?\UNC\server\Share-1\dir",
            ),
            r"C:\Users\u\会社 Dropbox\名前\dir"
        );
    }

    #[test]
    fn original_unc_uses_canonical_unc_path() {
        assert_eq!(
            shell_path(Some(r"\\server\share\dir"), r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
        assert_eq!(
            shell_path(Some(r"\\server\alias\dir"), r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
    }

    #[test]
    fn local_canonical_path_keeps_existing_shell_path() {
        assert_eq!(shell_path(Some(r"C:\a\b"), r"\\?\C:\a\b"), r"C:\a\b");
        assert_eq!(shell_path(Some(r"C:\a\b"), r"\\?\C:\target\b"), r"C:\target\b");
    }

    #[test]
    fn mapped_drive_root_keeps_trailing_separator() {
        assert_eq!(shell_path(Some(r"X:\"), r"\\?\UNC\server\Share-1\"), r"X:\");
    }

    #[test]
    fn missing_absolute_candidate_keeps_fallback_shell_path() {
        assert_eq!(shell_path(None, r"C:/a b/"), r"C:\a b");
        assert_eq!(
            shell_path(None, r"\\?\UNC\server\Share-1\dir"),
            r"\\server\Share-1\dir"
        );
    }
}

// Not inside `tests` below: these also run on macOS.
#[cfg(test)]
mod local_file_time_tests {
    use super::*;

    fn display_path(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    #[tokio::test]
    async fn local_file_times_leaves_out_missing_files_folders_shares_and_relative_names() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("made.docx");
        std::fs::write(&file, b"made").unwrap();
        let file_text = display_path(&file);

        let times = local_file_times(
            crate::ipc_caller::TrustedAppCaller,
            vec![
                display_path(&temp.path().join("missing.docx")),
                display_path(temp.path()),
                r"\\fileserver.example.test\share\made.docx".to_string(),
                "made.docx".to_string(),
                file_text.clone(),
            ],
        )
        .await
        .unwrap();

        assert_eq!(times.iter().map(|time| time.path.as_str()).collect::<Vec<_>>(), vec![file_text.as_str()]);
    }

    #[test]
    fn local_file_times_does_not_repair_spaces_in_missing_paths() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("final report.pdf");
        std::fs::write(&file, b"made").unwrap();
        let encoded = display_path(&file).replace('\\', "/").replace(' ', "%20");
        let uri = if cfg!(windows) { format!("file:///{encoded}") } else { format!("file://{encoded}") };
        let paths = vec![
            display_path(&temp.path().join("finalreport.pdf")),
            display_path(&temp.path().join("final  report.pdf")),
            uri.clone(),
        ];

        let times = local_file_times_within(paths, FILE_TIME_WAIT, local_file_time);

        assert_eq!(times.iter().map(|time| &time.path).collect::<Vec<_>>(), vec![&uri]);
    }

    #[test]
    fn local_file_times_reports_the_newer_of_the_two_times() {
        let at = |seconds| UNIX_EPOCH + Duration::from_secs(seconds);
        let newer_unix_ms = |created, modified| {
            LocalFileTime::from_times(String::new(), created, modified).map(|time| time.changed_at)
        };
        // A copy keeps the old modification time and gets a new creation time.
        assert_eq!(newer_unix_ms(Some(at(20)), Some(at(10))), Some(20_000));
        assert_eq!(newer_unix_ms(Some(at(10)), Some(at(20))), Some(20_000));
        assert_eq!(newer_unix_ms(None, Some(at(10))), Some(10_000));
        assert_eq!(newer_unix_ms(None, None), None);

        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("rewritten.xlsx");
        std::fs::write(&file, b"made").unwrap();
        // Ahead of the clock: moving it back can also move the creation time on macOS.
        let later = UNIX_EPOCH + Duration::from_secs(4_000_000_000);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(later).unwrap();
        let times = local_file_times_within(vec![display_path(&file)], FILE_TIME_WAIT, local_file_time);
        assert_eq!(times.len(), 1);
        assert_eq!(times[0].changed_at, 4_000_000_000_000);
    }

    #[test]
    fn local_file_times_preserves_creation_and_modification_for_turn_matching() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("later.pdf");
        std::fs::write(&file, b"made").unwrap();
        let later = UNIX_EPOCH + Duration::from_secs(4_000_000_000);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(later).unwrap();
        let created = fs::metadata(&file).unwrap().created().ok().map(|time| {
            time.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
        });

        let times = local_file_times_within(vec![display_path(&file)], FILE_TIME_WAIT, local_file_time);
        let data = serde_json::to_value(&times[0]).unwrap();

        assert_eq!(data.get("createdAt"), Some(&serde_json::json!(created)));
        assert_eq!(data["modifiedAt"], 4_000_000_000_000u64);
    }

    #[test]
    fn local_file_times_takes_at_most_sixty_four_paths() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("made.pdf");
        std::fs::write(&file, b"made").unwrap();

        let times = local_file_times_within(vec![display_path(&file); 70], FILE_TIME_WAIT, local_file_time);

        assert_eq!(times.len(), 64);
    }

    #[test]
    fn local_file_times_gives_up_on_a_drive_that_does_not_answer() {
        let (release, blocked) = mpsc::channel::<()>();
        let blocked = std::sync::Mutex::new(blocked);
        let paths = vec!["X:/slow/a.pdf".to_string(), "C:/quick/b.pdf".to_string()];
        // Roots are spelled differently per host.
        let paths = if cfg!(windows) { paths } else { vec!["/Volumes/slow/a.pdf".to_string(), "/quick/b.pdf".to_string()] };
        let quick = paths[1].clone();

        let times = local_file_times_within(paths, Duration::from_millis(500), move |raw, _| {
            if raw.contains("slow") {
                let _ = blocked.lock().unwrap().recv_timeout(Duration::from_secs(10));
            }
            Some(LocalFileTime { path: raw, changed_at: 1, created_at: None, modified_at: Some(1) })
        });
        drop(release);

        assert_eq!(times, vec![LocalFileTime { path: quick, changed_at: 1, created_at: None, modified_at: Some(1) }]);
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn missing_local_path_explains_both_file_actions_in_japanese() {
        let dir = TestTempDir::new();
        let missing = dir.path.join("absent.txt");
        for result in [
            reveal_path_in_os_file_manager(&missing),
            open_path_with_default_app_impl(&missing),
        ] {
            assert_eq!(result.unwrap_err(), "ファイルまたはフォルダが見つかりません。場所を確認してください。");
        }
    }

    struct TestTempDir {
        path: PathBuf,
    }

    impl TestTempDir {
        fn new() -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "mycmux-resolve-local-path-links-{unique}-{}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn display_path(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    fn msys_path(path: &Path) -> String {
        let value = display_path(path).replace('\\', "/");
        let bytes = value.as_bytes();
        if bytes.len() >= 3 && bytes[1] == b':' && bytes[2] == b'/' {
            let drive = char::from(bytes[0]).to_ascii_lowercase();
            format!("/{drive}{}", &value[2..])
        } else {
            value
        }
    }

    #[test]
    fn automatic_link_probes_never_resolve_a_shared_document() {
        for candidate in [
            r"\\fileserver.example.test\share\doc.html",
            "//fileserver.example.test/share/doc.html",
            "file:////fileserver.example.test/share/doc.html",
        ] {
            assert!(
                local_path_candidate_to_path(candidate).is_none(),
                "{candidate}"
            );
        }
    }

    #[test]
    fn utf8_slice_regression_local_path_candidate_survives_multibyte_prefixes() {
        // Terminal link candidates can begin with multibyte prose. The old
        // file-scheme check sliced byte 7 even when it was inside a character.
        for candidate in [
            "レポート.md",
            "│ 出力",
            "日本語",
            "を参照",
            "file",
            "file:/",
        ] {
            assert_eq!(
                local_path_candidate_to_path(candidate),
                Some(PathBuf::from(candidate))
            );
        }
        assert_eq!(
            local_path_candidate_to_path("FILE://C:/x"),
            Some(PathBuf::from("C:/x"))
        );
    }

    #[tokio::test]
    async fn utf8_slice_regression_resolve_batch_survives_multibyte_candidate() {
        // A spawn-blocking panic is converted to an all-None result. Keep a
        // real second candidate so the old panic cannot look like success.
        let temp = TestTempDir::new();
        let dir = temp.path.join("resolved-after-japanese-candidate");
        std::fs::create_dir_all(&dir).unwrap();
        let dir_text = display_path(&dir);

        assert_eq!(
            resolve_local_path_links(vec!["日本語だけの候補".to_string(), dir_text.clone()]).await,
            vec![
                None,
                Some(ResolvedLocalPathLink {
                    existing_prefix: dir_text,
                    is_dir: true,
                }),
            ]
        );
    }

    #[test]
    fn explicit_unc_file_actions_preserve_the_selected_document() {
        let uri = r"\\fileserver.example.test\share\annual report.html";
        let path = artifact_path_from_uri(uri).unwrap();
        // Inspect both shell arguments without starting Explorer or probing the share.
        assert_eq!(windows_shell_path(&path), uri);
        assert_eq!(
            windows_explorer_command_line(&path, false),
            format!(r#"/select,"{uri}""#)
        );
    }

    #[test]
    fn explorer_command_line_file_with_spaces() {
        let line = windows_explorer_command_line(
            Path::new(r"C:\Users\example\Desktop\sample doc.pdf"),
            false,
        );
        assert_eq!(
            line,
            r#"/select,"C:\Users\example\Desktop\sample doc.pdf""#
        );
    }

    #[test]
    fn explorer_command_line_directory() {
        let line = windows_explorer_command_line(Path::new(r"C:\Users\example\Desktop"), true);
        assert_eq!(line, r#""C:\Users\example\Desktop""#);
    }

    #[test]
    fn explorer_command_line_japanese_space_and_forward_slashes() {
        let input = format!(
            "C:/Users/example/Dropbox/\u{4e00}\u{6b21}\u{539f}\u{7a3f} v2/a b.md"
        );
        let line = windows_explorer_command_line(Path::new(&input), false);
        let expected = format!(
            "/select,\"C:\\Users\\example\\Dropbox\\\u{4e00}\u{6b21}\u{539f}\u{7a3f} v2\\a b.md\""
        );
        assert_eq!(line, expected);
    }

    #[test]
    fn explorer_command_line_strips_trailing_separator() {
        assert_eq!(
            windows_explorer_command_line(Path::new(r#"C:\a b\"#), true),
            r#""C:\a b""#
        );
        assert_eq!(
            windows_explorer_command_line(Path::new(r"C:\a b/"), true),
            r#""C:\a b""#
        );
    }

    #[test]
    fn explorer_command_line_unc_long_path() {
        let line =
            windows_explorer_command_line(Path::new(r"\\?\UNC\server\share\dir"), true);
        assert_eq!(line, r#""\\server\share\dir""#);
    }

    #[test]
    fn explorer_command_line_strips_verbatim_prefix_for_file() {
        let line = windows_explorer_command_line(Path::new(r"\\?\C:\x\y.txt"), false);
        assert_eq!(line, r#"/select,"C:\x\y.txt""#);
    }

    #[test]
    fn explorer_command_line_drive_root_unquoted() {
        let line = windows_explorer_command_line(Path::new(r"C:\"), true);
        assert_eq!(line, r"C:\");
    }

    #[test]
    fn explorer_command_line_mapped_directory() {
        let target = windows_explorer_target(
            Some(Path::new(r"X:\dir\sub\")),
            Path::new(r"\\?\UNC\server\Share-1\dir\sub"),
        );
        assert_eq!(windows_explorer_command_line(&target, true), r#""X:\dir\sub""#);

        let root = windows_explorer_target(
            Some(Path::new(r"X:\")),
            Path::new(r"\\?\UNC\server\Share-1\"),
        );
        assert_eq!(windows_explorer_command_line(&root, true), r"X:\");
    }

    #[test]
    fn explorer_command_line_mapped_file() {
        let target = windows_explorer_target(
            Some(Path::new("X:/dir/skip/../a b/ファイル.pdf")),
            Path::new(r"\\?\UNC\server\Share-1\dir\a b\ファイル.pdf"),
        );
        assert_eq!(
            windows_explorer_command_line(&target, false),
            r#"/select,"X:\dir\a b\ファイル.pdf""#
        );
    }

    #[test]
    fn resolve_local_path_link_handles_extensionless_dirs_files_and_prose() {
        let temp = TestTempDir::new();
        let dir = temp.path.join("3_サンプル原稿");
        let spaced_dir = temp.path.join("my folder");
        let extensionless_file = temp.path.join("artifact without extension");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&spaced_dir).unwrap();
        std::fs::write(&extensionless_file, "ok").unwrap();

        let dir_text = display_path(&dir);
        let spaced_dir_text = display_path(&spaced_dir);
        let file_text = display_path(&extensionless_file);

        assert_eq!(
            resolve_local_path_link(&dir_text),
            Some(ResolvedLocalPathLink {
                existing_prefix: dir_text.clone(),
                is_dir: true,
            })
        );
        assert_eq!(
            resolve_local_path_link(&format!("{spaced_dir_text} を参照")),
            Some(ResolvedLocalPathLink {
                existing_prefix: spaced_dir_text.clone(),
                is_dir: true,
            })
        );
        assert_eq!(
            resolve_local_path_link(&format!("{dir_text}。")),
            Some(ResolvedLocalPathLink {
                existing_prefix: dir_text.clone(),
                is_dir: true,
            })
        );
        assert_eq!(
            resolve_local_path_link(&file_text),
            Some(ResolvedLocalPathLink {
                existing_prefix: file_text,
                is_dir: false,
            })
        );
    }

    #[test]
    fn resolve_local_path_link_rejects_missing_and_bare_prefix_candidates() {
        let temp = TestTempDir::new();
        let missing = display_path(&temp.path.join("does not exist"));

        assert_eq!(resolve_local_path_link(&missing), None);
        assert_eq!(resolve_local_path_link(r"C:\"), None);
        assert_eq!(resolve_local_path_link("/c/"), None);
        assert_eq!(resolve_local_path_link("file:///C:/"), None);
    }

    #[test]
    fn resolve_local_path_link_accepts_msys_form_and_returns_input_substring() {
        let temp = TestTempDir::new();
        let dir = temp.path.join("my folder").join("3_サンプル原稿");
        std::fs::create_dir_all(&dir).unwrap();

        let candidate = format!("{} を参照", msys_path(&dir));
        let resolved = resolve_local_path_link(&candidate).unwrap();

        assert!(resolved.is_dir);
        assert!(candidate.contains(&resolved.existing_prefix));
        assert_eq!(resolved.existing_prefix, msys_path(&dir));
    }

    // FE-N2 regression coverage: the early root-component rejection must
    // reject genuinely fictional path-looking strings without breaking any
    // of the resolution behavior above.

    #[test]
    fn candidate_root_component_exists_matches_real_and_fake_drive_roots() {
        // A real, always-present directory: the check should not reject it.
        assert!(candidate_root_component_exists(r"C:\Users\someone\file.txt"));
        // A first-level directory that (almost certainly) does not exist at
        // the drive root should be rejected in the cheap pre-check.
        assert!(!candidate_root_component_exists(
            r"C:\mycmux-fe-n2-definitely-not-a-real-directory-8f3c1\deep\file.txt"
        ));
        // Bare drive root alone — nothing to probe below it, must not reject.
        assert!(candidate_root_component_exists(r"C:\"));
    }

    #[test]
    fn resolve_local_path_link_rejects_fictional_root_without_scanning_full_prefix_list() {
        // No real filesystem I/O needed beyond the drive-root probe: this
        // directory name is unique enough that it cannot exist for real, so
        // `resolve_local_path_link` must return None via the fast path.
        let candidate = concat!(
            r"C:\mycmux-fe-n2-definitely-not-a-real-directory-8f3c1",
            r"\deeply\nested\path\that\does\not\exist\report.txt for details"
        );
        assert_eq!(resolve_local_path_link(candidate), None);
    }

    #[test]
    fn resolve_local_path_link_still_resolves_real_paths_with_spaces_after_root_prefilter() {
        // Guards against a naive "reject if the shortest word-boundary-cut
        // prefix doesn't exist" implementation: that shortest cut can land
        // inside a real directory name containing a space (e.g. "my folder"
        // cut down to just "my"), which must not be used as the rejection
        // signal. The FE-N2 pre-filter instead only probes the drive root +
        // first real path component, so this must still resolve correctly.
        let temp = TestTempDir::new();
        let dir = temp.path.join("my folder").join("nested nested-two");
        std::fs::create_dir_all(&dir).unwrap();

        let dir_text = display_path(&dir);
        assert_eq!(
            resolve_local_path_link(&format!("{dir_text} を参照")),
            Some(ResolvedLocalPathLink {
                existing_prefix: dir_text,
                is_dir: true,
            })
        );
    }
}

#[cfg(test)]
#[test]
fn l6_fix2_missing_path_diagnostic_does_not_log_the_input_or_error_path() {
    let path = Path::new("sample/person@example.test/file.pdf");
    let diagnostic = file_action_diagnostic(path, false, "none", "missing");
    assert!(!diagnostic.contains("person@example.test"));
    assert!(!diagnostic.contains("file.pdf"));
    assert!(diagnostic.contains("missing"));
}
