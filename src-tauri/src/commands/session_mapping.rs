use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Read pane-session mapping files written by launcher.sh
/// Returns a map of pane_session_id → claude_session_id
#[derive(Clone, serde::Serialize)]
pub struct AgentSessionMapping {
    pub agent_kind: Option<String>,
    pub session_id: String,
    /// In-process provenance; never part of the frontend wire contract.
    #[serde(skip)]
    pub(crate) hook_confirmed: bool,
}

pub(crate) fn is_agent_session_kind(value: &str) -> bool {
    matches!(value, "claude" | "codex" | "claude-codex" | "grok")
}

/// Fail closed: only `<known kind>:<id>` counts as a mapping.
///
/// The old fallback treated any unrecognised line as a bare session id, so a
/// junk line such as `claude-handoff:pty-…` came back as a session id with no
/// kind. The frontend then defaulted it to "claude" and persisted the whole
/// string, and restore later failed to validate it and downgraded to
/// `claude --continue`, adopting another tab's conversation in the same cwd.
/// Every writer emits `<kind>:<id>`, so nothing legitimate needs the fallback.
fn parse_agent_session_mapping(contents: &str) -> Option<AgentSessionMapping> {
    let trimmed = contents.trim_start_matches('\u{feff}').trim();
    let (kind, session_id) = trimmed.split_once(':')?;
    let kind = kind.trim();
    let session_id = session_id.trim();
    if !is_agent_session_kind(kind) || !is_safe_mapping_id(session_id) {
        return None;
    }
    Some(AgentSessionMapping {
        hook_confirmed: false,
        agent_kind: Some(kind.to_string()),
        session_id: session_id.to_string(),
    })
}

pub(crate) fn session_mapping_dir() -> Option<PathBuf> {
    crate::test_profile::runtime_dir()
        .ok()
        .map(|runtime_dir| runtime_dir.join("pane-sessions"))
}

pub(crate) fn is_safe_mapping_id(session_id: &str) -> bool {
    if session_id.is_empty()
        || session_id.len() > 240
        || session_id != session_id.trim()
        || matches!(session_id, "." | "..")
        || !session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return false;
    }
    let stem = session_id
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "." | ".." | "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

/// A mapping follows the tab through workspace and pane moves. Older
/// `pty-<workspace>-<pane>-<tab>` identifiers are migration inputs only.
fn stable_tab_id_from_legacy_session_id(session_id: &str) -> Option<&str> {
    let tab_id_start = session_id.len().checked_sub(36)?;
    let tab_id = session_id.get(tab_id_start..)?;
    (session_id.starts_with("pty-")
        && tab_id_start > 0
        && session_id.as_bytes().get(tab_id_start - 1) == Some(&b'-')
        && crate::util::ids::is_uuid_like(tab_id))
    .then_some(tab_id)
}

fn mapping_storage_id(session_id: &str) -> &str {
    stable_tab_id_from_legacy_session_id(session_id).unwrap_or(session_id)
}

const RACY_WINDOW: Duration = Duration::from_secs(2);

#[derive(Default)]
struct LegacyMappingIndex {
    stamp: Option<SystemTime>,
    by_tab: HashMap<String, Vec<PathBuf>>,
}

/// A missing UUID uses an indexed lookup rather than re-enumerating every
/// pane-session file. Directory mutations invalidate the bounded root cache.
fn legacy_mapping_indexes() -> &'static Mutex<HashMap<PathBuf, Arc<LegacyMappingIndex>>> {
    static INDEXES: OnceLock<Mutex<HashMap<PathBuf, Arc<LegacyMappingIndex>>>> = OnceLock::new();
    INDEXES.get_or_init(Mutex::default)
}

fn unique_legacy_mapping_path(map_dir: &Path, tab_id: &str) -> Option<PathBuf> {
    let scan_started = SystemTime::now();
    let stamp = std::fs::metadata(map_dir).ok()?.modified().ok();
    let cached = legacy_mapping_indexes().lock().unwrap_or_else(|p| p.into_inner())
        .get(map_dir).filter(|index| stamp.is_some() && index.stamp == stamp).cloned();
    let index = cached.unwrap_or_else(|| {
        // Windows directory stamps tick at ~1 ms locally (up to 15.6 ms on CI).
        // A stamp at least 2 s old makes later mutations land in a different tick.
        let reusable_stamp = stamp.filter(|modified| {
            scan_started
                .duration_since(*modified)
                .is_ok_and(|age| age >= RACY_WINDOW)
        });
        let mut index = LegacyMappingIndex { stamp: reusable_stamp, ..Default::default() };
        if let Ok(entries) = std::fs::read_dir(map_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if let Some(id) = name.strip_suffix(".txt").and_then(stable_tab_id_from_legacy_session_id) {
                    if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                        index.by_tab.entry(id.to_string()).or_default().push(entry.path());
                    }
                }
            }
        }
        // If it changed during the walk, do not cache an incomplete snapshot.
        if std::fs::metadata(map_dir).ok().and_then(|m| m.modified().ok()) != stamp {
            index.stamp = None;
        }
        let index = Arc::new(index);
        let mut indexes = legacy_mapping_indexes().lock().unwrap_or_else(|p| p.into_inner());
        if indexes.len() >= 16 && !indexes.contains_key(map_dir) { indexes.clear(); }
        indexes.insert(map_dir.to_path_buf(), index.clone());
        index
    });
    let candidates = index.by_tab.get(tab_id)?;
    (candidates.len() == 1).then(|| candidates[0].clone())
}

fn read_valid_mapping(path: &Path) -> Option<AgentSessionMapping> {
    parse_agent_session_mapping(&std::fs::read_to_string(path).ok()?)
}

fn read_session_mapping_files_unlocked<I, S>(
    map_dir: &Path,
    session_ids: I,
) -> HashMap<String, AgentSessionMapping>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut mappings = HashMap::new();
    for session_id in session_ids {
        let session_id = session_id.as_ref();
        if !is_safe_mapping_id(session_id) || mappings.contains_key(session_id) {
            continue;
        }
        let storage_id = mapping_storage_id(session_id);
        let path = map_dir.join(format!("{storage_id}.txt"));
        if path.exists() {
            if let Some(mapping) = read_valid_mapping(&path) {
                mappings.insert(session_id.to_string(), mapping);
            }
            continue;
        }
        let Some(tab_id) = stable_tab_id_from_legacy_session_id(session_id)
            .or_else(|| crate::util::ids::is_uuid_like(session_id).then_some(session_id))
        else {
            continue;
        };
        let Some(legacy_path) = unique_legacy_mapping_path(map_dir, tab_id) else {
            continue;
        };
        let Some(mapping) = read_valid_mapping(&legacy_path) else {
            continue;
        };
        if std::fs::rename(&legacy_path, &path).is_ok() {
            mappings.insert(session_id.to_string(), mapping);
        }
    }
    mappings
}

// Serializes hook/monitor writes so a tick captured before a hook cannot
// put its old id back afterwards. Provenance lasts only for the current launch.
fn hook_mappings() -> &'static Mutex<HashMap<PathBuf, AgentSessionMapping>> {
    static MAPPINGS: OnceLock<Mutex<HashMap<PathBuf, AgentSessionMapping>>> = OnceLock::new();
    MAPPINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Serialize one mapping's read/commit/provenance, while unrelated panes
/// and the global hook table remain available during a drive flush.
fn mapping_gate(path: &Path) -> Arc<Mutex<()>> {
    static GATES: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
    let mut gates = GATES.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
    gates.retain(|_, gate| gate.strong_count() != 0);
    if let Some(gate) = gates.get(path).and_then(Weak::upgrade) { return gate; }
    let gate = Arc::new(Mutex::new(()));
    gates.insert(path.to_path_buf(), Arc::downgrade(&gate));
    gate
}

fn mapping_path(map_dir: &Path, session_id: &str) -> PathBuf {
    map_dir.join(format!("{}.txt", mapping_storage_id(session_id)))
}

pub(crate) fn read_session_mapping_files_for_ids<I, S>(map_dir: &Path, session_ids: I) -> HashMap<String, AgentSessionMapping>
where I: IntoIterator<Item = S>, S: AsRef<str>,
{
    let mut mappings = HashMap::new();
    for id in session_ids {
        let id = id.as_ref();
        if !is_safe_mapping_id(id) || mappings.contains_key(id) { continue; }
        let path = mapping_path(map_dir, id);
        let gate = mapping_gate(&path);
        let _guard = gate.lock().unwrap_or_else(|p| p.into_inner());
        let mut read = read_session_mapping_files_unlocked(map_dir, [id]);
        if let Some(mut mapping) = read.remove(id) {
            let mut hooks = hook_mappings().lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hook) = hooks.get(&path) {
                if hook.agent_kind == mapping.agent_kind && hook.session_id == mapping.session_id {
                    mapping.hook_confirmed = true;
                } else { hooks.remove(&path); }
            }
            mappings.insert(id.to_string(), mapping);
        }
    }
    mappings
}

pub(crate) fn clear_hook_session_mapping(map_dir: &Path, session_id: &str) {
    let path = mapping_path(map_dir, session_id);
    let gate = mapping_gate(&path);
    let _guard = gate.lock().unwrap_or_else(|p| p.into_inner());
    hook_mappings().lock().unwrap_or_else(|p| p.into_inner()).remove(&path);
}

// A verified process identifies the conversation, but both Claude variants
// report provider "claude". Its default is not evidence for later hooks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HookMappingKind {
    ClaudeFallback,
    Confirmed(&'static str),
}

impl HookMappingKind {
    pub(crate) fn from_claude_kind(kind: &str) -> Option<Self> {
        match kind {
            "claude" => Some(Self::Confirmed("claude")),
            "claude-codex" => Some(Self::Confirmed("claude-codex")),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeFallback => "claude",
            Self::Confirmed(kind) => kind,
        }
    }
}

pub(crate) fn write_hook_session_mapping(
    map_dir: &Path,
    terminal_session_id: &str,
    provider: &str,
    provider_session_id: &str,
    previous: Option<HookMappingKind>,
) -> Result<HookMappingKind, &'static str> {
    write_hook_session_mapping_with(
        map_dir, terminal_session_id, provider, provider_session_id, previous, write_text_file_atomic,
    )
}

fn write_hook_session_mapping_with(
    map_dir: &Path,
    terminal_session_id: &str,
    provider: &str,
    provider_session_id: &str,
    previous: Option<HookMappingKind>,
    write: impl FnOnce(&Path, &str) -> Result<(), String>,
) -> Result<HookMappingKind, &'static str> {
    use HookMappingKind::{ClaudeFallback, Confirmed};

    if !is_safe_mapping_id(terminal_session_id) || !is_safe_mapping_id(provider_session_id) {
        return Err("malformed");
    }
    if !matches!(provider, "claude" | "codex" | "grok") { return Err("wrong_provider"); }
    let path = mapping_path(map_dir, terminal_session_id);
    let gate = mapping_gate(&path);
    let _guard = gate.lock().unwrap_or_else(|p| p.into_inner());
    let mappings = read_session_mapping_files_unlocked(map_dir, [terminal_session_id]);
    let existing = mappings.get(terminal_session_id);
    let existing_kind = existing.and_then(|mapping| mapping.agent_kind.as_deref());
    let same_session = existing.is_some_and(|mapping| mapping.session_id == provider_session_id);
    // Check compatibility under the write lock even for an already known kind.
    let resolved = match (provider, existing_kind) {
        ("claude", None | Some("claude" | "claude-codex")) => match previous {
            Some(known @ Confirmed("claude" | "claude-codex")) => known,
            Some(Confirmed(_)) => return Err("wrong_provider"),
            // The launcher can finish after SessionStart. Ignore a child's
            // different id and never confirm a read of our own default.
            Some(ClaudeFallback) if same_session && existing_kind == Some("claude-codex") => {
                Confirmed("claude-codex")
            }
            Some(ClaudeFallback) => ClaudeFallback,
            None => existing_kind.and_then(HookMappingKind::from_claude_kind).unwrap_or(ClaudeFallback),
        },
        ("codex", None | Some("codex")) => Confirmed("codex"),
        ("grok", None | Some("grok")) => Confirmed("grok"),
        _ => return Err("wrong_provider"),
    };
    let kind = resolved.as_str();
    if existing_kind != Some(kind) || !same_session {
        write(&path, &format!("{kind}:{provider_session_id}\n")).map_err(|_| "queue_dropped")?;
    }
    hook_mappings().lock().unwrap_or_else(|p| p.into_inner()).insert(path, AgentSessionMapping {
        agent_kind: Some(kind.to_string()), session_id: provider_session_id.to_string(), hook_confirmed: true,
    });
    Ok(resolved)
}

pub(crate) fn agent_mappings_for_ids<I, S>(session_ids: I) -> HashMap<String, AgentSessionMapping>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let Some(map_dir) = session_mapping_dir() else {
        return HashMap::new();
    };
    read_session_mapping_files_for_ids(&map_dir, session_ids)
}

fn unique_mapping_tmp_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("mapping.txt");
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    path.with_file_name(format!(
        "{file_name}.tmp-{}-{timestamp}",
        std::process::id()
    ))
}

/// True when the file already holds exactly `contents`, having first moved its
/// modified time to now.
///
/// Every pane launch rewrites its mapping file, including the reconnects that
/// re-run `create_session` for a session that already exists — and the rewrite
/// is a create, an fsync and a rename. On macOS `sync_all` is `F_FULLFSYNC`,
/// which flushes the drive's own cache and costs tens of milliseconds, so the
/// read that avoids it is far cheaper than the write it replaces (the file is
/// one short line).
///
/// The timestamp still has to move. `livebrief::newest_pane_by_mapping_mtime`
/// breaks ties between two panes bound to the same agent session by mapping
/// mtime, so a launch that stopped touching the file would quietly hand the
/// live brief to the other pane. Stamping the time costs an open and a
/// `futimens`, not a rename and a drive flush.
fn already_written(path: &Path, contents: &str) -> bool {
    if std::fs::read_to_string(path).is_ok_and(|current| current == contents) {
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .and_then(|file| {
                file.set_times(std::fs::FileTimes::new().set_modified(SystemTime::now()))
            });
        return true;
    }
    false
}

fn write_text_file_atomic(path: &Path, contents: &str) -> Result<(), String> {
    if already_written(path, contents) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("create mapping dir {}: {error}", parent.display()))?;
    }
    let tmp_path = unique_mapping_tmp_path(path);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|error| format!("create mapping tmp {}: {error}", tmp_path.display()))?;
    file.write_all(contents.as_bytes())
        .map_err(|error| format!("write mapping tmp {}: {error}", tmp_path.display()))?;
    file.sync_all()
        .map_err(|error| format!("flush mapping tmp {}: {error}", tmp_path.display()))?;
    drop(file);
    std::fs::rename(&tmp_path, path)
        .inspect_err(|_error| {
            let _ = std::fs::remove_file(&tmp_path);
        })
        .map_err(|error| {
            format!(
                "replace mapping {} with {}: {error}",
                path.display(),
                tmp_path.display()
            )
        })
}

pub(crate) fn write_session_mapping_file_to_dir(
    map_dir: &Path,
    session_id: &str,
    agent_kind: &str,
    agent_session_id: &str,
) -> Result<(), String> {
    if !is_safe_mapping_id(session_id)
        || agent_kind.trim().is_empty()
        || agent_session_id.trim().is_empty()
        || !is_agent_session_kind(agent_kind)
    {
        return Ok(());
    }
    let path = mapping_path(map_dir, session_id);
    let gate = mapping_gate(&path);
    let _guard = gate.lock().unwrap_or_else(|p| p.into_inner());
    if hook_mappings().lock().unwrap_or_else(|p| p.into_inner()).contains_key(&path) { return Ok(()); }
    write_text_file_atomic(&path, &format!("{agent_kind}:{agent_session_id}\n"))?;
    Ok(())
}

pub(crate) fn write_session_mapping_file(
    session_id: &str,
    agent_kind: &str,
    agent_session_id: &str,
) -> Result<(), String> {
    let Some(map_dir) = session_mapping_dir() else {
        return Ok(());
    };
    write_session_mapping_file_to_dir(&map_dir, session_id, agent_kind, agent_session_id)
}

fn remove_session_mapping_file_from_dir(map_dir: &Path, session_id: &str) -> Result<(), String> {
    if !is_safe_mapping_id(session_id) {
        return Ok(());
    }
    let path = map_dir.join(format!("{}.txt", mapping_storage_id(session_id)));
    let gate = mapping_gate(&path);
    let _guard = gate.lock().unwrap_or_else(|p| p.into_inner());
    hook_mappings().lock().unwrap_or_else(|p| p.into_inner()).remove(&path);
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("remove mapping {}: {error}", path.display())),
    }
    Ok(())
}

pub(crate) fn remove_session_mapping_file(session_id: &str) -> Result<(), String> {
    let Some(map_dir) = session_mapping_dir() else {
        return Ok(());
    };
    remove_session_mapping_file_from_dir(&map_dir, session_id)
}

#[tauri::command(async)]
pub async fn read_agent_session_mappings(
    state: tauri::State<'_, crate::AppState>,
    session_ids: Vec<String>,
) -> Result<HashMap<String, AgentSessionMapping>, String> {
    let manager = state.session_manager.clone();
    Ok(crate::util::task::run_blocking_value("read_agent_session_mappings", move || {
        mapping_read_worker::read_agent_session_mappings(session_ids, &manager)
    }).await)
}

mod mapping_read_worker {
    use super::{AgentSessionMapping, HashMap};

    pub fn read_agent_session_mappings(session_ids: Vec<String>, manager: &crate::pty::manager::SessionManager) -> HashMap<String, AgentSessionMapping> {
        session_ids.into_iter().filter_map(|pane| {
            let identity = manager.trusted_agent_identity(&pane).map(|identity| (identity.kind, identity.session_id))
                .or_else(|| manager.current_requested_conversation(&pane));
            identity.map(|(kind, id)| (pane, AgentSessionMapping { agent_kind: Some(kind), session_id: id, hook_confirmed: false }))
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    fn set_directory_modified(dir: &Path, modified: SystemTime) {
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            std::fs::OpenOptions::new()
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(dir)
                .unwrap()
        };
        #[cfg(unix)]
        let file = std::fs::File::open(dir).unwrap();
        file.set_modified(modified).unwrap();
    }

    #[test]
    fn a_left_launch_conversation_is_no_longer_the_tabs_history() {
        let manager = crate::pty::manager::SessionManager::new();
        manager.install_fixture_owner("pty", 0, std::time::Duration::ZERO, crate::pty::monitor::new_metadata_store());
        manager.remember_requested_conversation("pty", "claude-codex", "old");
        let read = || super::mapping_read_worker::read_agent_session_mappings(vec!["pty".to_string()], &manager);
        manager.leave_requested_conversation("pty", "another");
        assert_eq!(read().get("pty").map(|mapping| mapping.session_id.as_str()), Some("old"));
        manager.leave_requested_conversation("pty", "old");
        manager.remember_requested_conversation("pty", "claude-codex", "old");
        assert!(read().is_empty());
        assert!(manager.requested_conversation("pty").is_some(), "the launch is still known");
    }

    #[test]
    fn recent_directory_stamp_does_not_hide_a_new_legacy_mapping() {
        let dir = tempfile::tempdir().unwrap();
        let tab_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        let stamp = std::fs::metadata(dir.path()).unwrap().modified().unwrap();
        assert!(read_session_mapping_files_for_ids(dir.path(), [tab_id]).is_empty());

        let legacy = dir.path().join(format!("pty-old-pane-{tab_id}.txt"));
        std::fs::write(&legacy, "codex:restored\n").unwrap();
        // Reproduce a Windows directory mutation within the same clock tick.
        set_directory_modified(dir.path(), stamp);
        assert_eq!(
            std::fs::metadata(dir.path()).unwrap().modified().unwrap(),
            stamp
        );

        let mappings = read_session_mapping_files_for_ids(dir.path(), [tab_id]);
        assert_eq!(
            mappings.get(tab_id).map(|mapping| mapping.session_id.as_str()),
            Some("restored")
        );
        assert!(dir.path().join(format!("{tab_id}.txt")).is_file());
        assert!(!legacy.exists());
    }

    #[test]
    fn verified_claude_kind_repairs_a_missing_file_but_respects_other_providers() {
        use super::*;
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pane-a.txt");
        let sync = || {
            write_hook_session_mapping(
                dir.path(),
                "pane-a",
                "claude",
                "own",
                Some(HookMappingKind::Confirmed("claude-codex")),
            )
        };
        assert_eq!(sync(), Ok(HookMappingKind::Confirmed("claude-codex")));
        assert_eq!(fs::read_to_string(&path).unwrap(), "claude-codex:own\n");
        for foreign in ["codex:external\n", "grok:external\n"] {
            fs::write(&path, foreign).unwrap();
            assert_eq!(sync(), Err("wrong_provider"));
            assert_eq!(fs::read_to_string(&path).unwrap(), foreign);
        }
    }

    #[test]
    fn hook_fsync_releases_global_lock_but_stale_same_pane_monitor_cannot_overwrite() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        write_session_mapping_file_to_dir(dir.path(), "pane-a", "codex", "old").unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let dir = dir.path();
            let hook = scope.spawn(move || write_hook_session_mapping_with(dir, "pane-a", "codex", "new", None, |path, contents| {
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
                write_text_file_atomic(path, contents)
            }));
            started_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
            assert!(hook_mappings().try_lock().is_ok());
            write_session_mapping_file_to_dir(dir, "pane-b", "codex", "unrelated").unwrap();
            let monitor = scope.spawn(move || write_session_mapping_file_to_dir(dir, "pane-a", "codex", "old"));
            release_tx.send(()).unwrap();
            hook.join().unwrap().unwrap();
            monitor.join().unwrap().unwrap();
        });
        let mappings = read_session_mapping_files_for_ids(dir.path(), ["pane-a", "pane-b"]);
        assert_eq!(mappings["pane-a"].session_id, "new");
        assert!(mappings["pane-a"].hook_confirmed);
        assert_eq!(mappings["pane-b"].session_id, "unrelated");
    }

    #[test]
    fn missing_mapping_ids_reuse_the_directory_index_and_mutations_invalidate_it() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        set_directory_modified(dir.path(), SystemTime::now() - Duration::from_secs(60));
        let missing = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        assert!(read_session_mapping_files_for_ids(dir.path(), [missing]).is_empty());
        let first = legacy_mapping_indexes().lock().unwrap().get(dir.path()).unwrap().clone();
        for _ in 0..20 { assert!(read_session_mapping_files_for_ids(dir.path(), [missing]).is_empty()); }
        let second = legacy_mapping_indexes().lock().unwrap().get(dir.path()).unwrap().clone();
        assert!(Arc::ptr_eq(&first, &second), "a missing id must not enumerate pane-sessions again");
        let legacy = dir.path().join(format!("pty-old-pane-{missing}.txt"));
        std::fs::write(&legacy, "codex:restored\n").unwrap();
        assert_eq!(read_session_mapping_files_for_ids(dir.path(), [missing])[missing].session_id, "restored");
        assert!(dir.path().join(format!("{missing}.txt")).is_file());
        assert!(!legacy.exists());
    }
    use super::*;

    #[test]
    fn an_identical_mapping_is_reused_instead_of_replaced() {
        // Every pane launch writes this file, reconnects to an existing session
        // included, and the write is a create plus an fsync plus a rename. On
        // macOS that fsync is F_FULLFSYNC: tens of milliseconds each time.
        let dir = tempfile::tempdir().unwrap();
        write_session_mapping_file_to_dir(dir.path(), "pane-a", "claude", "s1").unwrap();
        let path = mapping_path(dir.path(), "pane-a");

        // A second name for the same file. An atomic replace renames a new file
        // over the mapping, which leaves this name on the old contents; reusing
        // the file leaves both names on the same one.
        let witness = dir.path().join("witness");
        std::fs::hard_link(&path, &witness).unwrap();
        let pinned = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(pinned))
            .unwrap();

        write_session_mapping_file_to_dir(dir.path(), "pane-a", "claude", "s1").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "claude:s1\n");
        assert!(
            std::fs::metadata(&witness).unwrap().modified().unwrap() > pinned,
            "an unchanged mapping must keep its file — and move its timestamp, \
             which is how livebrief breaks ties between panes on one agent session"
        );

        // A mapping that really changed still goes through the atomic replace,
        // which is what leaves the old file behind under the second name.
        write_session_mapping_file_to_dir(dir.path(), "pane-a", "claude", "s2").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "claude:s2\n");
        assert_eq!(std::fs::read_to_string(&witness).unwrap(), "claude:s1\n");
    }

    #[test]
    fn c1b_mapping_reads_reject_glob_patterns_and_unsafe_conversation_ids() {
        for kind in ["claude", "claude-codex", "codex", "grok"] {
            for id in ["*", "a?", "a[bc]", "../other", "a/b", "a\\b", "a b", ".", "..", "CON", "a\nb"] {
                assert!(parse_agent_session_mapping(&format!("{kind}:{id}")).is_none(), "{kind}:{id:?}");
            }
            assert!(parse_agent_session_mapping(&format!("{kind}:{}", "a".repeat(241))).is_none());
        }
    }

    #[test]
    fn parse_agent_session_mapping_with_kind() {
        let mapping = parse_agent_session_mapping("claude:abc-123\n").unwrap();
        assert_eq!(mapping.agent_kind.as_deref(), Some("claude"));
        assert_eq!(mapping.session_id, "abc-123");
    }

    #[test]
    fn parse_agent_session_mapping_with_bom_prefixed_kind() {
        let mapping = parse_agent_session_mapping("\u{feff}claude:abc-123\n").unwrap();
        assert_eq!(mapping.agent_kind.as_deref(), Some("claude"));
        assert_eq!(mapping.session_id, "abc-123");
    }

    #[test]
    fn parse_agent_session_mapping_accepts_every_known_kind() {
        for kind in ["claude", "codex", "claude-codex", "grok"] {
            let mapping = parse_agent_session_mapping(&format!("{kind}:abc-123\n")).unwrap();
            assert_eq!(mapping.agent_kind.as_deref(), Some(kind));
            assert_eq!(mapping.session_id, "abc-123");
        }
    }

    #[test]
    fn parse_agent_session_mapping_rejects_handoff_kinds() {
        // Junk written by the pre-fix handoff branches: the source pane id, not
        // an agent session id. Adopting it downgraded restore to `--continue`.
        for line in [
            "claude-handoff:pty-0d0aaee6-6932d3e6-2eeb40f0\n",
            "codex-handoff:pty-0d0aaee6-6932d3e6-2eeb40f0\n",
            "claude-codex-handoff:pty-0d0aaee6-6932d3e6-2eeb40f0\n",
        ] {
            assert!(parse_agent_session_mapping(line).is_none(), "{line}");
        }
    }

    #[test]
    fn parse_agent_session_mapping_rejects_lines_without_a_known_kind() {
        // No colon at all (legacy bare id), empty kind, empty id, blank file.
        for line in ["abc-123\n", ":abc-123\n", "claude:\n", "claude:   \n", "", "\n", "   \n"] {
            assert!(parse_agent_session_mapping(line).is_none(), "{line:?}");
        }
    }

    #[test]
    fn targeted_mapping_read_skips_unparseable_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pane-1.txt"), "claude:session-1\n").unwrap();
        std::fs::write(
            dir.path().join("pane-2.txt"),
            "claude-handoff:pty-abc-def\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("pane-3.txt"), "session-3\n").unwrap();

        let mappings =
            read_session_mapping_files_for_ids(dir.path(), ["pane-1", "pane-2", "pane-3"]);

        assert_eq!(mappings.len(), 1);
        assert_eq!(mappings["pane-1"].session_id, "session-1");
    }

    #[test]
    fn targeted_mapping_read_ignores_stale_and_unsafe_ids() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pane-1.txt"), "codex:session-1\n").unwrap();
        std::fs::write(dir.path().join("pane-2.txt"), "claude:session-2\n").unwrap();
        for index in 0..100 {
            std::fs::write(
                dir.path().join(format!("stale-{index}.txt")),
                format!("codex:stale-{index}\n"),
            )
            .unwrap();
        }

        let mappings = read_session_mapping_files_for_ids(
            dir.path(),
            [
                "pane-1",
                "pane-2",
                "pane-1",
                "",
                ".",
                "..",
                "../pane-1",
                "C:outside",
                "name:stream",
                "unsafe id",
                "CON",
                "COM1",
            ],
        );

        assert_eq!(mappings.len(), 2);
        assert_eq!(mappings["pane-1"].session_id, "session-1");
        assert_eq!(mappings["pane-2"].session_id, "session-2");
    }

    #[test]
    fn write_session_mapping_file_to_dir_is_atomic() {
        let dir = tempfile::tempdir().unwrap();

        write_session_mapping_file_to_dir(dir.path(), "pane-1", "codex", "old-session").unwrap();
        write_session_mapping_file_to_dir(dir.path(), "pane-1", "codex", "new-session").unwrap();

        assert_eq!(
            std::fs::read_to_string(dir.path().join("pane-1.txt")).unwrap(),
            "codex:new-session\n"
        );
        assert!(!std::fs::read_dir(dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".tmp-")
        }));
    }

    #[test]
    fn hook_provenance_is_private_and_stable_tab_aliases_share_the_write_guard() {
        let dir = tempfile::tempdir().unwrap();
        let tab = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
        let composite = format!("pty-5231da42-1111-4111-8111-111111111111-bb391b49-3333-4333-8333-333333333333-{tab}");
        write_hook_session_mapping(dir.path(), &composite, "claude", "hook-session", None).unwrap();
        write_session_mapping_file_to_dir(dir.path(), tab, "claude", "stale-tick").unwrap();
        let mappings = read_session_mapping_files_for_ids(dir.path(), [tab]);
        assert!(mappings[tab].hook_confirmed);
        assert_eq!(serde_json::to_value(&mappings[tab]).unwrap(), serde_json::json!({"agent_kind":"claude","session_id":"hook-session"}));
        // A launcher's direct replacement clears provenance on the next read.
        std::fs::write(mapping_path(dir.path(), tab), "claude:external-launch\n").unwrap();
        assert!(!read_session_mapping_files_for_ids(dir.path(), [tab])[tab].hook_confirmed);
        write_session_mapping_file_to_dir(dir.path(), tab, "claude", "successor").unwrap();
        assert_eq!(read_session_mapping_files_for_ids(dir.path(), [tab])[tab].session_id, "successor");
        write_hook_session_mapping(dir.path(), tab, "claude", "hook-session", None).unwrap();
        remove_session_mapping_file_from_dir(dir.path(), &composite).unwrap();
        write_session_mapping_file_to_dir(dir.path(), tab, "codex", "new-process").unwrap();
        assert_eq!(read_session_mapping_files_for_ids(dir.path(), [tab])[tab].session_id, "new-process");
    }

    #[test]
    fn remove_session_mapping_file_from_dir_removes_only_the_target() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pane-1.txt"), "claude:session-1\n").unwrap();
        std::fs::write(dir.path().join("pane-2.txt"), "claude:session-2\n").unwrap();

        remove_session_mapping_file_from_dir(dir.path(), "pane-1").unwrap();

        assert!(!dir.path().join("pane-1.txt").exists());
        assert!(dir.path().join("pane-2.txt").exists());
        remove_session_mapping_file_from_dir(dir.path(), "pane-1").unwrap();
    }

    #[test]
    fn migrates_five_moved_tab_legacy_mappings_to_stable_tab_keys() {
        let dir = tempfile::tempdir().unwrap();
        let old_workspace = "5231da42-1111-4111-8111-111111111111";
        let pane_id = "bb391b49-3333-4333-8333-333333333333";
        let tab_ids = [
            "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
            "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
            "33333333-cccc-4ccc-8ccc-ccccccccccc3",
            "44444444-dddd-4ddd-8ddd-ddddddddddd4",
            "55555555-eeee-4eee-8eee-eeeeeeeeeee5",
        ];

        for (index, tab_id) in tab_ids.iter().enumerate() {
            let tab_id = *tab_id;
            let legacy_id = format!("pty-{old_workspace}-{pane_id}-{tab_id}");
            std::fs::write(
                dir.path().join(format!("{legacy_id}.txt")),
                format!("codex:session-{index}\n"),
            )
            .unwrap();

            let mappings = read_session_mapping_files_for_ids(dir.path(), [tab_id]);
            let expected = format!("session-{index}");
            assert_eq!(mappings.get(tab_id).map(|mapping| mapping.session_id.as_str()), Some(expected.as_str()));
            assert!(dir.path().join(format!("{tab_id}.txt")).exists());
            assert!(!dir.path().join(format!("{legacy_id}.txt")).exists());
        }
    }

    #[test]
    fn write_uses_the_stable_tab_key_for_a_composite_session_id() {
        let dir = tempfile::tempdir().unwrap();
        let tab_id = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
        let session_id = format!(
            "pty-5231da42-1111-4111-8111-111111111111-bb391b49-3333-4333-8333-333333333333-{tab_id}"
        );

        write_session_mapping_file_to_dir(dir.path(), &session_id, "codex", "session-a").unwrap();

        assert!(dir.path().join(format!("{tab_id}.txt")).exists());
        assert!(!dir.path().join(format!("{session_id}.txt")).exists());
    }

    #[test]
    fn ambiguous_legacy_mappings_do_not_migrate() {
        let dir = tempfile::tempdir().unwrap();
        let tab_id = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
        let old_a = format!(
            "pty-5231da42-1111-4111-8111-111111111111-bb391b49-3333-4333-8333-333333333333-{tab_id}"
        );
        let old_b = format!(
            "pty-c30892d0-2222-4222-8222-222222222222-bb391b49-3333-4333-8333-333333333333-{tab_id}"
        );
        std::fs::write(dir.path().join(format!("{old_a}.txt")), "codex:session-a\n").unwrap();
        std::fs::write(dir.path().join(format!("{old_b}.txt")), "codex:session-b\n").unwrap();

        assert!(read_session_mapping_files_for_ids(dir.path(), [tab_id]).is_empty());
        assert!(!dir.path().join(format!("{tab_id}.txt")).exists());
    }
}
