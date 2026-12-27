//! Agent-session restore validation for `create_session`.
//!
//! Answers one question: is the saved session this pane wants to resume
//! actually on disk? Claude Code keeps a per-project transcript file; Codex
//! keeps a rollout log whose first line carries the session id. The launcher
//! chooses the working directory for a valid Claude session, so this module
//! only decides whether its saved id may be passed through. When an id does not
//! exist, `create_session` starts a fresh agent and surfaces a warning instead
//! of resuming another conversation.
//!
//! It also reads the effort a Claude conversation last ran at, so that a
//! restored pane resumes at that effort instead of the shared default.

use std::collections::HashMap;
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::resolve_launch_cwd;
use crate::commands::session_mapping::is_agent_session_kind;
use crate::pty::path_norm::{claude_project_key, normalize_cwd_key};
use crate::session_list::OpenCheck;
use crate::util::ids::is_uuid_like;

/// Path of the Claude Code transcript for `session_id` under `cwd`.
fn claude_session_path(cwd: &str, session_id: &str) -> Option<PathBuf> {
    Some(crate::test_profile::agent_projects_dir("claude")?.join(claude_project_key(cwd)).join(format!("{session_id}.jsonl")))
}

fn claude_session_path_from_home(home: &Path, cwd: &str, session_id: &str) -> PathBuf {
    home.join(".claude")
        .join("projects")
        .join(claude_project_key(cwd))
        .join(format!("{session_id}.jsonl"))
}

/// The UUID precedes either .jsonl or .jsonl.zst in a Codex rollout name.
fn codex_session_id_from_path(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let stem = name.strip_suffix(".jsonl").or_else(|| {
        name.strip_prefix("rollout-")?.strip_suffix(".jsonl.zst")
    })?;
    let id = stem.get(stem.len().saturating_sub(36)..)?;
    is_uuid_like(id).then(|| id.to_string())
}
fn codex_session_file_matches(path: &Path, session_id: &str) -> bool {
    if codex_session_id_from_path(path).as_deref() != Some(session_id) {
        return false;
    }
    if path.extension().is_some_and(|ext| ext == "zst") {
        let Ok(meta) = std::fs::symlink_metadata(path) else { return false; };
        if !meta.is_file() { return false; }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 { return false; }
        }
        // Codex decompresses and validates the rollout on resume, so only check the Zstd magic here.
        let mut magic = [0; 4];
        return crate::transcript_io::TranscriptFile::open("agent_restore", path)
            .and_then(|mut file| file.read_exact(&mut magic)).is_ok()
            && magic == [0x28, 0xb5, 0x2f, 0xfd];
    }
    let Ok(file) = crate::transcript_io::TranscriptFile::open("agent_restore", path) else {
        return false;
    };
    let mut lines = std::io::BufReader::new(file).lines();
    let Some(Ok(line)) = lines.next() else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
        return false;
    };
    let payload = value.get("payload");
    let payload_id = payload
        .and_then(|payload| payload.get("id"))
        .and_then(|id| id.as_str());
    if payload_id != Some(session_id) {
        return false;
    }
    true
}

const CODEX_SESSION_INDEX_TTL: Duration = Duration::from_secs(5);

struct CodexSessionIndex {
    sessions_dir: PathBuf,
    built_at: Instant,
    candidates: HashMap<String, Vec<PathBuf>>,
    file_count: usize,
}

static CODEX_SESSION_INDEX: OnceLock<Mutex<Option<CodexSessionIndex>>> = OnceLock::new();
/// `None` until the first report. Seeding this with `Instant::now() - 60s` would
/// panic when the first lookup happens within a minute of boot, because the
/// Windows Instant epoch is boot time.
static CODEX_SESSION_INDEX_LAST_DIAGNOSTIC: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn codex_entry_is_dir(entry: &std::fs::DirEntry, follow: impl FnOnce() -> bool) -> bool {
    match entry.file_type() {
        Ok(kind) if !kind.is_symlink() => kind.is_dir(),
        _ => follow(),
    }
}

fn index_codex_sessions_dir(
    dir: &Path,
    candidates: &mut HashMap<String, Vec<PathBuf>>,
    file_count: &mut usize,
    mut visited: Option<&mut std::collections::HashSet<PathBuf>>,
) {
    // A linked date folder can point back into the same list tree.
    if let Some(seen) = visited.as_deref_mut() {
        let Ok(target) = dir.canonicalize() else { return; };
        if !seen.insert(target) { return; }
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if codex_entry_is_dir(&entry, || path.is_dir()) {
            index_codex_sessions_dir(&path, candidates, file_count, visited.as_deref_mut());
            continue;
        }
        if let Some(session_id) = codex_session_id_from_path(&path) {
            // Cache the logical path once, even if Codex restores the file during the index TTL.
            let plain = if path.extension().is_some_and(|ext| ext == "zst") {
                path.with_extension("")
            } else {
                path
            };
            let paths = candidates.entry(session_id).or_default();
            if paths.contains(&plain) { continue; }
            paths.push(plain);
        }
        *file_count += 1;
    }
}

fn build_codex_session_index(sessions_dir: &Path) -> CodexSessionIndex {
    let mut candidates = HashMap::new();
    let mut file_count = 0;
    index_codex_sessions_dir(sessions_dir, &mut candidates, &mut file_count, None);
    CodexSessionIndex {
        sessions_dir: sessions_dir.to_path_buf(),
        built_at: Instant::now(),
        candidates,
        file_count,
    }
}

// Keep the full list scan independent of the short-lived restore cache.
pub(crate) fn codex_list_candidates(sessions_dir: &Path) -> HashMap<String, Vec<PathBuf>> {
    let mut candidates = HashMap::new();
    let mut visited = std::collections::HashSet::new();
    index_codex_sessions_dir(sessions_dir, &mut candidates, &mut 0, Some(&mut visited));
    candidates
}

#[derive(Debug)]
pub(crate) struct ListSession {
    pub cwd: String,
    pub codex_home: Option<PathBuf>,
}

impl ListSession {
    pub(crate) fn new(cwd: &str) -> Self {
        Self { cwd: cwd.to_owned(), codex_home: None }
    }
}

pub(crate) fn check_list_session(
    kind: &str, id: &str, cwd: &str, source: Option<&Path>,
) -> Result<ListSession, OpenCheck> {
    // A trial must not start a second CLI on a conversation the installed app has open.
    if crate::livebrief::reads_live_records() { return Err(OpenCheck::MissingRecord); }
    let root = match kind {
        "codex" => return check_codex_list_session(
            id, cwd, source, crate::ailog::codex_root().as_deref(),
            crate::session_list::codex_state::configured_home(),
        ),
        "claude" | "claude-codex" => crate::test_profile::agent_projects_dir(kind),
        "grok" => crate::ailog::grok_root(),
        _ => None,
    }.ok_or(OpenCheck::MissingRecord)?;
    check_list_session_in(kind, id, cwd, &root)
}

// The row can select one of the two known stores, never supply a new home.
pub(crate) fn check_codex_list_session(
    id: &str, cwd: &str, source: Option<&Path>, default_root: Option<&Path>, configured: Option<&Path>,
) -> Result<ListSession, OpenCheck> {
    if let Some(path) = source {
        if codex_session_id_from_path(path).as_deref() != Some(id)
            || path.components().any(|part| part == std::path::Component::ParentDir)
        {
            return Err(OpenCheck::MissingRecord);
        }
        if !default_root.is_some_and(|root| path.starts_with(root)) {
            let home = configured.ok_or(OpenCheck::MissingRecord)?;
            let root = home.join("sessions");
            if !path.starts_with(&root) {
                return Err(OpenCheck::MissingRecord);
            }
            let mut verified = check_list_session_in("codex", id, cwd, &root)?;
            verified.codex_home = Some(home.to_owned());
            return Ok(verified);
        }
    }
    check_list_session_in("codex", id, cwd, default_root.ok_or(OpenCheck::MissingRecord)?)
}

pub(crate) fn list_record_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let meta = path.symlink_metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 { return None; }
    }
    (!meta.is_symlink()).then_some(meta)
}

pub(crate) fn check_list_session_in(kind: &str, id: &str, cwd: &str, root: &Path) -> Result<ListSession, OpenCheck> {
    use crate::session_list::OpenCheck::{AmbiguousRecord, MissingFolder, MissingRecord};
    if !is_uuid_like(id) { return Err(MissingRecord); }
    if !matches!(kind, "claude" | "claude-codex")
        && (!Path::new(cwd).is_absolute() || !Path::new(cwd).is_dir())
    {
        return Err(MissingFolder);
    }
    if kind == "codex" {
        // A new duplicate or a moved file must be visible even within the restore cache TTL.
        let paths = codex_list_candidates(root).remove(id).ok_or(MissingRecord)?;
        let [plain] = paths.as_slice() else { return Err(AmbiguousRecord); };
        let path = if plain.try_exists().map_err(|_| MissingRecord)? {
            plain.clone()
        } else {
            plain.with_extension("jsonl.zst")
        };
        if list_record_metadata(&path).is_some_and(|meta| meta.is_file())
            && codex_session_file_matches(&path, id)
        {
            return Ok(ListSession::new(cwd));
        }
        return Err(MissingRecord);
    }

    if kind == "grok" && !list_record_metadata(root).is_some_and(|meta| meta.is_dir()) {
        return Err(MissingRecord);
    }
    let mut found = None;
    for entry in std::fs::read_dir(root).map_err(|_| MissingRecord)? {
        let bucket = entry.map_err(|_| MissingRecord)?.path();
        if !list_record_metadata(&bucket).is_some_and(|meta| meta.is_dir()) { continue; }
        let path = match kind {
            "claude" | "claude-codex" => bucket.join(format!("{id}.jsonl")),
            "grok" => {
                let session = bucket.join(id);
                if !list_record_metadata(&session).is_some_and(|meta| meta.is_dir()) { continue; }
                session.join("chat_history.jsonl")
            }
            _ => return Err(MissingRecord),
        };
        if !list_record_metadata(&path).is_some_and(|meta| meta.is_file()) { continue; }
        if found.replace(path).is_some() { return Err(AmbiguousRecord); }
    }
    let path = found.ok_or(MissingRecord)?;
    let mut file = crate::transcript_io::TranscriptFile::open("agent_restore", &path)
        .map_err(|_| MissingRecord)?;
    if kind == "grok" {
        file.read_exact(&mut [0]).map_err(|_| MissingRecord)?;
        return Ok(ListSession::new(cwd));
    }

    // Both launchers locate Claude records by filename and use the first matching project cwd.
    let project = path.parent().and_then(Path::file_name).and_then(|name| name.to_str())
        .ok_or(MissingRecord)?;
    for line in std::io::BufReader::new(file.take(TRANSCRIPT_TAIL_LIMIT)).lines().map_while(Result::ok) {
        let Ok(row) = serde_json::from_str::<serde_json::Value>(line.trim_start_matches('\u{feff}')) else { continue; };
        let Some(original) = row.get("cwd").and_then(|value| value.as_str()) else { continue; };
        if !claude_project_key(original).eq_ignore_ascii_case(project) { continue; }
        if !Path::new(original).is_absolute() || !Path::new(original).is_dir() {
            return Err(MissingFolder);
        }
        return Ok(ListSession::new(original));
    }
    Err(MissingRecord)
}

fn should_report_codex_session_index() -> bool {
    let last_diagnostic = CODEX_SESSION_INDEX_LAST_DIAGNOSTIC.get_or_init(|| Mutex::new(None));
    let mut last_diagnostic = last_diagnostic
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if last_diagnostic.is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
        return false;
    }
    *last_diagnostic = Some(Instant::now());
    true
}

fn codex_session_candidates(
    sessions_dir: &Path,
    session_id: &str,
) -> (Vec<PathBuf>, bool, usize, u128) {
    static REBUILD: Mutex<()> = Mutex::new(());
    codex_session_candidates_with(
        CODEX_SESSION_INDEX.get_or_init(|| Mutex::new(None)), &REBUILD,
        sessions_dir, session_id, build_codex_session_index,
    )
}

fn codex_session_candidates_with(
    index: &Mutex<Option<CodexSessionIndex>>, rebuild: &Mutex<()>,
    sessions_dir: &Path, session_id: &str,
    build: impl FnOnce(&Path) -> CodexSessionIndex,
) -> (Vec<PathBuf>, bool, usize, u128) {
    let started = Instant::now();
    let cached = |index: &Option<CodexSessionIndex>| index.as_ref().filter(|cached| {
        cached.sessions_dir == sessions_dir && cached.built_at.elapsed() < CODEX_SESSION_INDEX_TTL
    }).map(|cached| (
        cached.candidates.get(session_id).cloned().unwrap_or_default(), true,
        cached.file_count, started.elapsed().as_millis(),
    ));
    if let Some(hit) = cached(&index.lock().unwrap_or_else(|p| p.into_inner())) { return hit; }
    // Only cache misses queue behind the rebuild gate. The index itself stays
    // available while walking the disk; concurrent misses reuse the new result.
    let _rebuild = rebuild.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(hit) = cached(&index.lock().unwrap_or_else(|p| p.into_inner())) { return hit; }
    let built = build(sessions_dir);
    let result = (built.candidates.get(session_id).cloned().unwrap_or_default(), false,
        built.file_count, started.elapsed().as_millis());
    *index.lock().unwrap_or_else(|p| p.into_inner()) = Some(built);
    result
}

fn codex_session_exists_in_dir(sessions_dir: &Path, session_id: &str) -> bool {
    let mut forced_rescan = false;
    loop {
        let (candidates, cache_hit, file_count, index_ms) =
            codex_session_candidates(sessions_dir, session_id);
        let found = candidates.iter().any(|path| {
            codex_session_file_matches(path, session_id)
                || codex_session_file_matches(&path.with_extension("jsonl.zst"), session_id)
        });
        if should_report_codex_session_index() {
            let diagnostic = format!(
                "[mycmux-diag codex_index] cache_hit={} files={} candidates={} index_ms={} forced_rescan={}",
                cache_hit,
                file_count,
                candidates.len(),
                index_ms,
                forced_rescan,
            );
            eprintln!("{diagnostic}");
            crate::diag::log(&diagnostic);
        }
        if found || forced_rescan || !cache_hit || !candidates.is_empty() {
            return found;
        }
        forced_rescan = true;
        let index = CODEX_SESSION_INDEX.get_or_init(|| Mutex::new(None));
        let mut index = index.lock().unwrap_or_else(|error| error.into_inner());
        *index = None;
    }
}

fn codex_session_exists(session_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    let sessions_dir = home.join(".codex").join("sessions");
    if !sessions_dir.exists() {
        return false;
    }
    codex_session_exists_in_dir(&sessions_dir, session_id)
}

/// The transcript of `session_id` under `projects_dir`: first under the
/// project key of `cwd`, then in every other project directory, because the
/// cwd a pane saved is not always the directory its conversation started in.
fn find_claude_session_file(
    projects_dir: &Path,
    cwd: Option<&str>,
    session_id: &str,
) -> Option<PathBuf> {
    // The id becomes a file name, so only a uuid is looked up: a stale or
    // forged value must not be matched against every project directory.
    if !is_uuid_like(session_id) {
        return None;
    }
    let file_name = format!("{session_id}.jsonl");
    if let Some(cwd) = cwd {
        let primary = projects_dir.join(claude_project_key(cwd)).join(&file_name);
        if primary.is_file() {
            return Some(primary);
        }
    }
    std::fs::read_dir(projects_dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|project_dir| project_dir.is_dir())
        .map(|project_dir| project_dir.join(&file_name))
        .find(|candidate| candidate.is_file())
}

fn claude_session_exists_in_projects_dir(
    projects_dir: &Path,
    cwd: Option<&str>,
    session_id: &str,
) -> bool {
    find_claude_session_file(projects_dir, cwd, session_id).is_some()
}

/// A wrapper maps to the same hook provider as Claude Code. Only correct a
/// saved wrapper when its exact conversation exists exclusively in Claude's
/// store. An unavailable or custom store cannot establish that distinction.
pub(crate) struct ClaudeRestoreProjects {
    plain: PathBuf,
    wrapper: PathBuf,
    slim: Option<PathBuf>,
}

impl ClaudeRestoreProjects {
    pub(crate) fn current() -> Option<Self> {
        let production = !crate::test_profile::has_own_records();
        if production
            && ["CLAUDE_CONFIG_DIR", "CLAUDE_CODEX_HOME"]
                .iter()
                .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty()))
        {
            return None;
        }
        Self::from_dirs(
            crate::test_profile::agent_projects_dir("claude")?,
            crate::test_profile::agent_projects_dir("claude-codex")?,
            production,
        )
    }

    pub(crate) fn from_dirs(plain: PathBuf, wrapper: PathBuf, include_slim: bool) -> Option<Self> {
        // The external launcher can select either config or config-slim.
        // A test profile has just one synthetic tree per provider.
        let slim = if include_slim {
            let base = wrapper.parent()?.parent()?;
            Some(base.join("config-slim").join("projects"))
        } else {
            None
        };
        Some(Self {
            plain,
            wrapper,
            slim,
        })
    }

    pub(crate) fn only_in_plain(
        &self,
        session_id: &str,
        cwd: Option<&str>,
        launch_env: Option<&HashMap<String, String>>,
    ) -> bool {
        // Respect explicit dispatch (including shell-only tabs) and do not
        // probe alternate paths supplied by a saved workspace.
        const OVERRIDES: &[&str] = &[
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODEX_HOME",
            "HOME",
            "USERPROFILE",
            "MYCMUX_LAUNCH_TARGET",
            "MYCMUX_HANDOFF",
        ];
        let overridden = launch_env.is_some_and(|env| {
            env.iter().any(|(key, value)| {
                !value.is_empty() && OVERRIDES.iter().any(|name| key.eq_ignore_ascii_case(name))
            })
        });
        if overridden || !is_uuid_like(session_id) {
            return false;
        }
        let filename = format!("{session_id}.jsonl");
        let wrappers = || std::iter::once(&self.wrapper).chain(self.slim.iter());
        // A normal wrapper resume should need only the cwd lookup.
        if let Some(cwd) = cwd {
            let key = claude_project_key(cwd);
            if wrappers().any(|root| root.join(&key).join(&filename).is_file()) {
                return false;
            }
        }
        let Some(plain) = find_claude_session_file(&self.plain, cwd, session_id) else {
            return false;
        };
        if !plain
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        {
            return false;
        }
        wrappers().all(|root| matches!(wrapper_transcript_absent(root, &filename), Ok(true)))
    }

    fn wrapper_roots(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.wrapper).chain(self.slim.iter())
    }

    /// Only a wrapper store that is there, can be read and holds no transcript
    /// under this id says there is nothing to resume.
    fn wrapper_conversation_missing(&self, session_id: &str) -> bool {
        if !is_uuid_like(session_id) {
            return false;
        }
        let filename = format!("{session_id}.jsonl");
        self.wrapper_roots().any(|root| root.is_dir())
            && self.wrapper_roots()
                .all(|root| matches!(wrapper_transcript_absent(root, &filename), Ok(true)))
    }
}

/// A pane that points the wrapper at another home keeps its transcripts there.
pub(super) fn wrapper_store_overridden(env: &HashMap<String, String>) -> bool {
    env.iter().any(|(key, value)| {
        !value.is_empty()
            && ["CLAUDE_CONFIG_DIR", "CLAUDE_CODEX_HOME", "HOME", "USERPROFILE"]
                .iter()
                .any(|name| key.eq_ignore_ascii_case(name))
    })
}

fn wrapper_restore_error(
    env: &HashMap<String, String>,
    session_id: &str,
    projects: impl FnOnce() -> Option<ClaudeRestoreProjects>,
) -> Option<String> {
    if wrapper_store_overridden(env)
        || !projects().is_some_and(|projects| projects.wrapper_conversation_missing(session_id))
    {
        return None;
    }
    Some(format!(
        "Cannot restore claude-codex session {session_id}. Saved session was not found."
    ))
}

/// A failed lookup is not evidence of absence. Even an empty file in another
/// project or an unresolved link is reason enough to keep the saved wrapper.
fn wrapper_transcript_absent(root: &Path, filename: &str) -> std::io::Result<bool> {
    use std::io::ErrorKind;
    match root.symlink_metadata() {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Ok(false),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(true),
        Err(error) => return Err(error),
    }
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Ok(false);
        }
        if !kind.is_dir() {
            continue;
        }
        match entry.path().join(filename).symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
            Ok(_) => return Ok(false),
        }
    }
    Ok(true)
}

pub(super) enum GrokSessions {
    Default(PathBuf),
    Account(PathBuf),
}

pub(super) fn grok_sessions_dir(
    context: Option<&crate::cli_accounts::account_homes::AccountLaunchContext>,
) -> Option<GrokSessions> {
    match context {
        Some(account) => Some(GrokSessions::Account(account.home().join("sessions"))),
        None => crate::ailog::grok_root().map(GrokSessions::Default),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum GrokHistory {
    Unavailable,
    Empty,
    Recorded,
}

impl GrokSessions {
    fn metadata(&self, path: &Path) -> std::io::Result<std::fs::Metadata> {
        if matches!(self, Self::Default(_)) {
            return path.metadata();
        }
        // An account must never follow a link into another store.
        let meta = path.symlink_metadata()?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
        }
        if meta.is_symlink() {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        Ok(meta)
    }

    fn buckets(&self) -> impl Iterator<Item = PathBuf> + '_ {
        let (Self::Default(root) | Self::Account(root)) = self;
        let entries = self.metadata(root).ok()
            .filter(|m| m.is_dir())
            .and_then(|_| std::fs::read_dir(root).ok());
        entries.into_iter().flatten().filter_map(move |entry| {
            let path = entry.ok()?.path();
            self.metadata(&path).ok()?.is_dir().then_some(path)
        })
    }

    fn absent(path: &Path) -> bool {
        path.symlink_metadata().is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    }

    // The normal search skips unreadable buckets. Never discard a saved id on that evidence.
    fn session_absent(&self, id: &str) -> bool {
        if !is_uuid_like(id) { return false; }
        let (Self::Default(root) | Self::Account(root)) = self;
        if Self::absent(root) { return true; }
        if !self.metadata(root).is_ok_and(|meta| meta.is_dir()) { return false; }
        let Ok(mut entries) = std::fs::read_dir(root) else { return false };
        entries.all(|entry| {
            let Ok(entry) = entry else { return false };
            let bucket = entry.path();
            self.metadata(&bucket).is_ok_and(|meta| !meta.is_dir() || Self::absent(&bucket.join(id)))
        })
    }

    fn history(&self, session: &Path) -> GrokHistory {
        if !self.metadata(session).is_ok_and(|m| m.is_dir()) {
            return GrokHistory::Unavailable;
        }
        let file = session.join("chat_history.jsonl");
        match self.metadata(&file) {
            Ok(m) if m.is_file() && m.len() > 0 => GrokHistory::Recorded,
            Ok(m) if m.is_file() => GrokHistory::Empty,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && Self::absent(&file) => GrokHistory::Empty,
            _ => GrokHistory::Unavailable,
        }
    }

    fn session_by_id(&self, id: &str) -> Result<PathBuf, &'static str> {
        if !is_uuid_like(id) { return Err("grok_record_not_found"); }
        let mut matches = self.buckets().map(|bucket| bucket.join(id))
            .filter(|path| self.metadata(path).is_ok_and(|meta| meta.is_dir()));
        let session = matches.next().ok_or("grok_record_not_found")?;
        if matches.next().is_some() { return Err("grok_record_ambiguous"); }
        Ok(session)
    }

    fn history_by_id(&self, id: &str) -> GrokHistory {
        self.session_by_id(id).map_or(GrokHistory::Unavailable, |session| self.history(&session))
    }

    fn summary(&self, session: &Path) -> Option<serde_json::Value> {
        let file = session.join("summary.json");
        if !self.metadata(&file).ok()?.is_file() { return None; }
        serde_json::from_slice(&std::fs::read(file).ok()?).ok()
    }

    // Missing history can also mean a previously used file was lost.
    pub(super) fn confirm_unsent(&self, id: &str, sent: Option<bool>) -> Result<(), &'static str> {
        let session = match self.session_by_id(id) {
            Err("grok_record_not_found") if sent == Some(false) && self.session_absent(id) => return Ok(()),
            other => other?,
        };
        if sent == Some(true) || self.history(&session) != GrokHistory::Empty {
            return Err("grok_record_not_found");
        }
        if sent == Some(false) && Self::absent(&session.join("summary.json")) {
            return Ok(());
        }
        self.summary(&session).filter(|summary| {
            summary["info"]["id"].as_str() == Some(id) && summary["num_chat_messages"].as_u64() == Some(0)
        }).map(|_| ()).ok_or("grok_record_not_found")
    }

    fn activity(
        &self, session: &Path, id: &str, same_cwd: &mut impl FnMut(&str) -> bool,
    ) -> Option<chrono::DateTime<chrono::FixedOffset>> {
        if !is_uuid_like(id) || self.history(session) != GrokHistory::Recorded {
            return None;
        }
        let summary = self.summary(session)?;
        // A parent id also identifies the source of an interactive fork or restore.
        match summary.get("session_kind") {
            Some(kind) if matches!(kind.as_str(), Some("interactive" | "tui")) => {}
            // Grok omits the kind on interactive records with chat messages.
            None if summary.get("num_chat_messages")?.as_u64()? > 0 => {}
            _ => return None,
        }
        let info = summary.get("info")?;
        if info.get("id")?.as_str()? != id || !same_cwd(info.get("cwd")?.as_str()?) {
            return None;
        }
        let at = summary.get("last_active_at").and_then(|value| value.as_str())
            .or_else(|| summary.get("updated_at")?.as_str())?;
        chrono::DateTime::parse_from_rfc3339(at).ok()
    }
}

fn grok_session_exists(id: &str) -> bool {
    grok_sessions_dir(None).is_some_and(|store| store.history_by_id(id) == GrokHistory::Recorded)
}

pub(super) fn fresh_grok_id(store: Option<&GrokSessions>, preferred: Option<&str>) -> String {
    let mut candidate = preferred.filter(|id| is_uuid_like(id)).map(str::to_string);
    loop {
        let id = candidate.take().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        // An abandoned directory still occupies its id, even without a conversation.
        if !store.is_some_and(|s| s.buckets().any(|bucket| bucket.join(&id).symlink_metadata().is_ok())) {
            return id;
        }
    }
}

fn grok_cwd(cwd: &str) -> String {
    use crate::pty::path_norm::{normalize_agent_cwd, posix_drive_to_windows, strip_extended_length_prefix};
    let path = strip_extended_length_prefix(&posix_drive_to_windows(cwd));
    let trimmed = path.trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return if path.is_empty() { String::new() } else { "/".into() };
    }
    // Trimming a drive root before canonicalizing would resolve a drive-relative path.
    if trimmed.len() == 2 && trimmed.ends_with(':') && path.len() > trimmed.len() {
        return normalize_agent_cwd(&format!(r"{trimmed}\."));
    }
    normalize_agent_cwd(&path)
}

fn grok_drive_or_share(cwd: &str) -> Option<String> {
    use crate::pty::path_norm::{posix_drive_to_windows, strip_extended_length_prefix};
    let path = strip_extended_length_prefix(&posix_drive_to_windows(cwd));
    #[cfg(windows)]
    let path = path.replace('/', "\\");
    if let Some(unc) = path.strip_prefix(r"\\") {
        let mut parts = unc.split(['\\', '/']);
        return Some(format!(r"\\{}\{}", parts.next()?, parts.next()?).to_lowercase());
    }
    path.get(..2).filter(|s| s.ends_with(':')).map(str::to_ascii_uppercase)
}

pub(super) fn recent_grok_sessions(store: &GrokSessions, cwd: &str) -> Vec<Vec<String>> {
    recent_grok_sessions_with(store, cwd, grok_cwd)
}

fn recent_grok_sessions_with(
    store: &GrokSessions, cwd: &str, mut resolve: impl FnMut(&str) -> String,
) -> Vec<Vec<String>> {
    if cwd.is_empty() { return Vec::new(); }
    let mut target = None;
    let mut matches = HashMap::new();
    let mut same_cwd = |recorded: &str| {
        if recorded == cwd { return true; }
        *matches.entry(recorded.to_owned()).or_insert_with(|| {
            let (resolved, roots) = target.get_or_insert_with(|| {
                let path = resolve(cwd);
                let roots = [grok_drive_or_share(cwd), grok_drive_or_share(&path)];
                (path, roots)
            });
            if recorded == resolved.as_str() { return true; }
            // Probing an unrelated mapped drive or share can block until it times out.
            let root = grok_drive_or_share(recorded);
            if root.is_some() && !roots.contains(&root) { return false; }
            resolve(recorded) == *resolved
        })
    };
    let mut sessions = std::collections::BTreeMap::new();
    // Long folder keys are shortened, and a mapped drive can resolve to a UNC path.
    for bucket in store.buckets() {
        let Ok(entries) = std::fs::read_dir(bucket) else { continue; };
        for entry in entries.flatten() {
            let Ok(id) = entry.file_name().into_string() else { continue; };
            if let Some(at) = store.activity(&entry.path(), &id, &mut same_cwd) {
                sessions.entry(at).or_insert_with(Vec::new).push(id);
            }
        }
    }
    // Keep ties intact until tabs, running PTYs and pending launches have been excluded.
    sessions.into_values().rev().collect()
}

fn claude_session_exists(cwd: Option<&str>, session_id: &str) -> bool {
    let Some(projects) = crate::test_profile::agent_projects_dir("claude") else { return false; };
    claude_session_exists_in_projects_dir(&projects, cwd, session_id)
}

/// Levels Claude Code takes on `--effort`. A transcript can also say `auto`,
/// `ultracode` or nothing at all; those are left to Claude Code's default.
const CLAUDE_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
/// A transcript is read backwards in blocks of this size...
const TRANSCRIPT_TAIL_BLOCK: u64 = 64 * 1024;
/// ...and never further back than this from its end. One line can pass a
/// megabyte (a large tool result), but a restore must not read the whole of a
/// transcript that has grown to hundreds of megabytes.
const TRANSCRIPT_TAIL_LIMIT: u64 = 32 * 1024 * 1024;

/// The effort Claude `session_id` last ran at, so a restored pane can resume
/// there. Claude Code brings the model back from the transcript on `--resume`
/// but takes the effort from the shared settings default, and `/effort max` is
/// never saved there, so a pane that ran at `max` would otherwise come back at
/// the default.
pub(super) fn last_claude_effort(kind: &str, cwd: Option<&str>, session_id: &str) -> Option<String> {
    let roots = if kind == "claude-codex" {
        ClaudeRestoreProjects::current()?.wrapper_roots().cloned().collect()
    } else {
        vec![crate::test_profile::agent_projects_dir("claude")?]
    };
    last_effort_in(&roots, cwd, session_id)
}

/// claude-codex keeps two stores, so the transcript written last is the one the
/// conversation ran in.
fn last_effort_in(roots: &[PathBuf], cwd: Option<&str>, session_id: &str) -> Option<String> {
    let path = roots
        .iter()
        .filter_map(|root| find_claude_session_file(root, cwd, session_id))
        .max_by_key(|path| path.metadata().and_then(|meta| meta.modified()).ok())?;
    read_last_claude_effort(&path)
}

/// The effort of the last real reply in a Claude transcript.
///
/// Claude Code 2.1.278 and later writes `effort` and `perTurnEffort` on every
/// assistant line and itself reads `perTurnEffort ?? effort`. Sidechain
/// (subagent) lines, API error lines and `<synthetic>` placeholders are not
/// replies of the conversation and are passed over. The last real reply then
/// decides alone: when it carries no level `--effort` takes, the answer is
/// `None`, never an older reply's level, because that is not what the
/// conversation was last running at.
///
/// The file is read backwards from its end in 64 KiB blocks, 32 MiB at most,
/// so the cost does not grow with the conversation. A line that does not parse
/// (the last one, while it is still being written) is skipped, and CRLF line
/// ends are accepted.
fn read_last_claude_effort(path: &Path) -> Option<String> {
    let mut file = crate::transcript_io::TranscriptFile::open("agent_restore", path).ok()?;
    let len = file.metadata().ok()?.len();
    let floor = len.saturating_sub(TRANSCRIPT_TAIL_LIMIT);
    let mut pos = len;
    // The end of the line whose start lies before `pos`, kept as blocks in
    // reverse file order so that a long line is copied once, when its start
    // turns up.
    let mut tail: Vec<Vec<u8>> = Vec::new();
    while pos > floor {
        let start = pos.saturating_sub(TRANSCRIPT_TAIL_BLOCK).max(floor);
        let mut block = vec![0; (pos - start) as usize];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(&mut block).ok()?;
        pos = start;
        let mut end = block.len();
        // Each newline starts the line that runs from it up to `end`, and on
        // through `tail` for the first line found in this block.
        while let Some(newline) = block[..end].iter().rposition(|&byte| byte == b'\n') {
            let verdict = if tail.is_empty() {
                reply_effort(&block[newline + 1..end])
            } else {
                let mut line = block[newline + 1..end].to_vec();
                for piece in tail.drain(..).rev() {
                    line.extend_from_slice(&piece);
                }
                reply_effort(&line)
            };
            if let ControlFlow::Break(effort) = verdict {
                return effort;
            }
            end = newline;
        }
        block.truncate(end);
        tail.push(block);
    }
    // At the start of the file what is left is its first line, which has no
    // newline before it. Stopped by the read limit, it is only the cut-off end
    // of a longer line.
    if pos > 0 {
        return None;
    }
    let mut line = Vec::new();
    for piece in tail.iter().rev() {
        line.extend_from_slice(piece);
    }
    match reply_effort(&line) {
        ControlFlow::Break(effort) => effort,
        ControlFlow::Continue(()) => None,
    }
}

/// `Break` with the effort of `line` when it is a real reply, `Continue` for
/// any other line, including one that does not parse.
fn reply_effort(line: &[u8]) -> ControlFlow<Option<String>> {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    let Ok(entry) = serde_json::from_slice::<serde_json::Value>(line) else {
        return ControlFlow::Continue(());
    };
    let text = |pointer: &str| entry.pointer(pointer).and_then(serde_json::Value::as_str);
    let flag = |key: &str| entry.get(key).and_then(serde_json::Value::as_bool) == Some(true);
    if text("/type") != Some("assistant")
        || flag("isSidechain")
        || flag("isApiErrorMessage")
        || text("/message/model") == Some("<synthetic>")
    {
        return ControlFlow::Continue(());
    }
    let effort = text("/perTurnEffort").or_else(|| text("/effort"));
    ControlFlow::Break(
        effort
            .filter(|effort| CLAUDE_EFFORT_LEVELS.contains(effort))
            .map(str::to_string),
    )
}

fn interactive_user_text(text: &str) -> bool {
    let text = text.trim_start();
    !text.is_empty() && ![
        "<command-name>", "<command-message>", "<local-command-stdout>", "<local-command-caveat>",
        "<task-notification>", "<system-reminder>", "[Request interrupted",
    ].iter().any(|prefix| text.starts_with(prefix))
}

fn interactive_cli_user(row: &serde_json::Value) -> bool {
    if row["type"] != "user" || row["entrypoint"] != "cli"
        || row["isSidechain"].as_bool() == Some(true) || row["isMeta"].as_bool() == Some(true)
        || row.get("toolUseResult").is_some() { return false; }
    let content = &row["message"]["content"];
    content.as_str().is_some_and(interactive_user_text) || content.as_array().is_some_and(|blocks|
        blocks.iter().any(|block| block["type"] == "image" || (block["type"] == "text"
            && block["text"].as_str().is_some_and(interactive_user_text))))
}

fn unattended_sdk_transcript(path: &Path) -> bool {
    let Ok(file) = crate::transcript_io::TranscriptFile::open("agent_restore", path) else { return false; };
    let mut first_entrypoint = None;
    for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) else { continue; };
        if first_entrypoint.is_none() {
            first_entrypoint = row.get("entrypoint").and_then(|value| value.as_str()).map(str::to_string);
        }
        if first_entrypoint.as_deref().is_some_and(|entrypoint| entrypoint != "sdk-cli") { return false; }
        if interactive_cli_user(&row) { return false; }
    }
    first_entrypoint.as_deref() == Some("sdk-cli")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RestoreChoice {
    kind: String,
    agent_session_id: String,
    candidates: Vec<String>,
    candidate_details: Vec<RestoreCandidate>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RestoreCandidate {
    agent_session_id: String,
    title: String,
    last_written_at: Option<u64>,
}

fn restore_candidate(path: &Path, id: &str) -> RestoreCandidate {
    let mut title = "\u{5143}\u{306e}\u{4f1a}\u{8a71}".to_string();
    if let Ok(file) = crate::transcript_io::TranscriptFile::open("agent_restore", path) {
        for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) else { continue; };
            if !interactive_cli_user(&row) { continue; }
            let content = &row["message"]["content"];
            let text = content.as_str().map(str::to_string).unwrap_or_else(|| {
                content.as_array().into_iter().flatten().filter_map(|block|
                    (block["type"] == "text").then(|| block["text"].as_str()).flatten())
                    .filter(|text| interactive_user_text(text)).collect::<Vec<_>>().join(" ")
            });
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if text.is_empty() {
                title = "\u{753b}\u{50cf}\u{306e}\u{3042}\u{308b}\u{4f1a}\u{8a71}".to_string();
            } else {
                title = text.chars().take(40).collect();
                if text.chars().count() > 40 { title.push('\u{2026}'); }
            }
            break;
        }
    }
    let last_written_at = path.metadata().ok().and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64);
    RestoreCandidate { agent_session_id: id.to_string(), title, last_written_at }
}

pub(super) fn unattended_restore_choice(kind: &str, id: &str, cwd: Option<&str>, tab_id: Option<&str>, history: &[String]) -> Option<RestoreChoice> {
    if !matches!(kind, "claude" | "claude-codex") { return None; }
    let projects = crate::test_profile::agent_projects_dir(kind)?;
    let path = find_claude_session_file(&projects, cwd, id)?;
    if !unattended_sdk_transcript(&path) { return None; }
    let mut candidates = Vec::new();
    let mut candidate_details = Vec::new();
    for candidate in tab_id.into_iter().chain(history.iter().map(String::as_str)) {
        if candidate == id || !is_uuid_like(candidate) || candidates.iter().any(|id| id == candidate) { continue; }
        if let Some(path) = find_claude_session_file(&projects, cwd, candidate) {
            if unattended_sdk_transcript(&path) { continue; }
            candidates.push(candidate.to_string());
            candidate_details.push(restore_candidate(&path, candidate));
        }
    }
    Some(RestoreChoice { kind: kind.to_string(), agent_session_id: id.to_string(), candidates, candidate_details })
}

pub(crate) fn can_restore_agent_session(kind: &str, session_id: &str, cwd: Option<&str>) -> bool {
    match kind {
        "claude" => claude_session_exists(cwd, session_id),
        "codex" => codex_session_exists(session_id),
        // claude-codex is an optional external wrapper; do not block it here.
        // The launch path checks its store itself, see wrapper_restore_error.
        "claude-codex" => true,
        "grok" => grok_session_exists(session_id),
        _ => false,
    }
}

fn agent_restore_error(kind: &str, session_id: &str, cwd: Option<&str>) -> Option<String> {
    if !is_agent_session_kind(kind) || session_id.trim().is_empty() {
        return None;
    }
    if can_restore_agent_session(kind, session_id, cwd) {
        return None;
    }
    let cwd = resolve_launch_cwd(cwd).unwrap_or_else(|| "<unknown>".to_string());
    let detail = match kind {
        "claude" => claude_session_path(&cwd, session_id)
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_else(|| "<unknown>".to_string()),
        "codex" => format!("CWD {}", normalize_cwd_key(&cwd)),
        "grok" => format!("~/.grok/sessions/*/{session_id}"),
        _ => cwd.clone(),
    };
    Some(format!(
        "Cannot restore {kind} session {session_id} from {cwd}. Saved session was not found ({detail})."
    ))
}

pub(super) fn validate_agent_restore_request(cwd: Option<&str>, env: &HashMap<String, String>) -> Result<(), String> {
    let Some(session_id) = env
        .get("MYCMUX_SESSION_ID")
        .map(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(());
    };
    let Some(kind) = env
        .get("MYCMUX_RESUME")
        .or_else(|| env.get("MYCMUX_AGENT_KIND"))
        .map(|value| value.as_str())
        .filter(|value| is_agent_session_kind(value))
    else {
        return Ok(());
    };
    let error = if kind == "claude-codex" {
        wrapper_restore_error(env, session_id, ClaudeRestoreProjects::current)
    } else {
        agent_restore_error(kind, session_id, cwd)
    };
    match error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(super) fn validate_agent_restore_request_with_home(
    cwd: Option<&str>, env: &HashMap<String, String>, context: Option<&crate::cli_accounts::account_homes::AccountLaunchContext>,
) -> Result<(), String> {
    validate_home_restore(env, context, || validate_agent_restore_request(cwd, env))
}

fn validate_home_restore(
    env: &HashMap<String, String>, context: Option<&crate::cli_accounts::account_homes::AccountLaunchContext>,
    global: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if let Some(context) = context {
        if let Some(kind) = env.get("MYCMUX_RESUME").or_else(|| env.get("MYCMUX_SESSION_ID").and_then(|_| env.get("MYCMUX_AGENT_KIND"))) {
            let id = env.get("MYCMUX_SESSION_ID").filter(|id| is_uuid_like(id))
                .ok_or_else(|| crate::cli_accounts::account_homes::ERR_HOME_NOT_READY.to_string())?;
            let provider = crate::cli_accounts::account_homes::provider_name(context.provider)?;
            if kind != provider || !context.session_roots().iter().any(|root| match provider {
                "codex" => private_codex_session_exists(root, id),
                "grok" => private_grok_session_exists(root, id),
                _ => false,
            }) { return Err(crate::cli_accounts::account_homes::ERR_HOME_NOT_READY.into()); }
        }
        return Ok(());
    }
    global()
}

fn private_grok_session_exists(root: &Path, id: &str) -> bool {
    GrokSessions::Account(root.to_owned()).history_by_id(id) == GrokHistory::Recorded
}

fn private_codex_session_exists(root: &Path, id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(root) else { return false; };
    entries.flatten().any(|entry| {
        let Ok(kind) = entry.file_type() else { return false; };
        if kind.is_dir() { private_codex_session_exists(&entry.path(), id) }
        else { kind.is_file() && codex_session_file_matches(&entry.path(), id) }
    })
}

fn normalize_claude_project_path(path: &str) -> String {
    let raw_path = Path::new(path)
        .canonicalize()
        .unwrap_or_else(|_| Path::new(path).to_path_buf());
    raw_path
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

pub(super) fn ensure_claude_project_trusted(cwd: &str) -> Result<(), String> {
    if crate::test_profile::is_active() { return Ok(()); }
    let Some(home) = dirs::home_dir() else {
        return Ok(());
    };
    let path = home.join(".claude.json");
    if !path.exists() {
        return Ok(());
    }

    let project_path = normalize_claude_project_path(cwd);
    let contents =
        std::fs::read_to_string(&path).map_err(|error| format!("read .claude.json: {error}"))?;
    let mut root: serde_json::Value =
        serde_json::from_str(&contents).map_err(|error| format!("parse .claude.json: {error}"))?;
    let projects = root
        .as_object_mut()
        .ok_or_else(|| ".claude.json root is not an object".to_string())?
        .entry("projects".to_string())
        .or_insert_with(|| serde_json::json!({}));
    let projects = projects
        .as_object_mut()
        .ok_or_else(|| ".claude.json projects is not an object".to_string())?;

    let project = projects.entry(project_path).or_insert_with(|| {
        serde_json::json!({
            "allowedTools": [],
            "mcpContextUris": [],
            "mcpServers": {},
            "enabledMcpjsonServers": [],
            "disabledMcpjsonServers": [],
            "hasTrustDialogAccepted": true,
            "projectOnboardingSeenCount": 0,
            "hasClaudeMdExternalIncludesApproved": false,
            "hasClaudeMdExternalIncludesWarningShown": false,
            "exampleFiles": []
        })
    });
    let Some(project) = project.as_object_mut() else {
        return Ok(());
    };
    if project
        .get("hasTrustDialogAccepted")
        .and_then(|value| value.as_bool())
        == Some(true)
    {
        return Ok(());
    }
    project.insert(
        "hasTrustDialogAccepted".to_string(),
        serde_json::Value::Bool(true),
    );

    let json = serde_json::to_string_pretty(&root)
        .map_err(|error| format!("serialize .claude.json: {error}"))?;
    // fsync before the rename: a truncated .claude.json costs the user every
    // per-project trust decision they have ever made.
    crate::util::atomic_write::AtomicWrite::new("temporary .claude.json", "replace .claude.json")
        .write_bytes(&path, json.as_bytes())
}

#[cfg(test)]
mod tests {
    #[test]
    fn codex_index_build_keeps_the_cache_lock_available_and_cold_callers_share_it() {
        use super::*;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let id = "11111111-2222-3333-4444-555555555555";
        let log = dir.path().join(format!("rollout-{id}.jsonl"));
        std::fs::write(&log, "{}\n").unwrap();
        let index = Mutex::new(None);
        let rebuild = Mutex::new(());
        let builds = AtomicUsize::new(0);
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let index_ref = &index;
            let rebuild_ref = &rebuild;
            let builds_ref = &builds;
            let root = dir.path();
            let first = scope.spawn(move || codex_session_candidates_with(index_ref, rebuild_ref, root, id, |root| {
                builds_ref.fetch_add(1, Ordering::SeqCst);
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                build_codex_session_index(root)
            }));
            started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            assert!(index.try_lock().is_ok(), "recursive walk must not hold the cache lock");
            let second = scope.spawn(|| codex_session_candidates_with(&index, &rebuild, dir.path(), id, |root| {
                builds.fetch_add(1, Ordering::SeqCst);
                build_codex_session_index(root)
            }));
            release_tx.send(()).unwrap();
            assert_eq!(first.join().unwrap().0, vec![log.clone()]);
            assert_eq!(second.join().unwrap().0, vec![log.clone()]);
        });
        assert_eq!(builds.load(Ordering::SeqCst), 1);
        // Separate roots must never share candidates, even with the same id.
        let other = tempfile::tempdir().unwrap();
        assert!(codex_session_candidates_with(&index, &rebuild, other.path(), id, build_codex_session_index).0.is_empty());
    }
    use super::*;

    #[test]
    fn codex_session_file_requires_matching_id_regardless_of_payload_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let path = dir
            .path()
            .join(format!("rollout-2026-01-15T15-55-54-{session_id}.jsonl"));
        std::fs::write(
            &path,
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{session_id}\",\"cwd\":\"C:\\\\Users\\\\example\"}}}}\n"
            ),
        )
        .unwrap();

        assert!(codex_session_file_matches(&path, session_id));
        assert!(!codex_session_file_matches(
            &path,
            "019bc371-82cf-7d82-ad0b-96d026aaca74",
        ));
    }

    #[test]
    fn codex_session_index_limits_payload_checks_to_filename_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let nested = dir.path().join("2026").join("01").join("15");
        std::fs::create_dir_all(&nested).unwrap();
        let matching = nested.join(format!("rollout-2026-01-15T15-55-54-{session_id}.jsonl"));
        std::fs::write(
            &matching,
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{session_id}\",\"cwd\":\"C:\\\\Users\\\\example\"}}}}\n"
            ),
        )
        .unwrap();
        std::fs::write(nested.join("not-a-session.jsonl"), "{}\n").unwrap();

        let index = build_codex_session_index(dir.path());
        assert_eq!(index.file_count, 2);
        let candidates = index.candidates.get(session_id).unwrap();
        assert_eq!(candidates, &vec![matching.clone()]);
        assert!(candidates
            .iter()
            .any(|path| codex_session_file_matches(path, session_id)));
    }

    #[test]
    fn saved_claude_kind_checks_both_wrapper_profiles_and_other_projects() {
        let dir = tempfile::tempdir().unwrap();
        let id = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let filename = format!("{id}.jsonl");
        let cwd = "/work/current";
        for config in ["config", "config-slim"] {
            let base = dir.path().join(config);
            let plain = base.join("plain/projects");
            let wrapper = base.join("wrapper/config/projects");
            let projects = ClaudeRestoreProjects::from_dirs(plain.clone(), wrapper, true).unwrap();
            let actual = base.join("wrapper").join(config).join("projects/other");
            let original = plain.join(claude_project_key(cwd));
            std::fs::create_dir_all(&original).unwrap();
            std::fs::create_dir_all(&actual).unwrap();
            assert!(!projects.only_in_plain(id, Some(cwd), None), "neither");
            std::fs::write(actual.join(&filename), "{}\n").unwrap();
            assert!(!projects.only_in_plain(id, Some(cwd), None), "{config} only");
            std::fs::write(original.join(&filename), "{}\n").unwrap();
            assert!(!projects.only_in_plain(id, Some(cwd), None), "also in {config}");
        }
    }

    #[test]
    fn saved_claude_kind_needs_positive_evidence_and_a_searchable_wrapper_store() {
        let dir = tempfile::tempdir().unwrap();
        let id = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let plain = dir.path().join("plain/projects");
        let project = plain.join("moved");
        let wrapper = dir.path().join("wrapper/projects");
        let projects = ClaudeRestoreProjects::from_dirs(plain, wrapper.clone(), false).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("invalid.jsonl"), "{}\n").unwrap();
        assert!(!projects.only_in_plain("invalid", None, None));
        assert!(!projects.only_in_plain("../invalid", None, None));
        let file = project.join(format!("{id}.jsonl"));
        std::fs::write(&file, "").unwrap();
        assert!(!projects.only_in_plain(id, None, None));
        std::fs::write(&file, "{}\n").unwrap();
        assert!(projects.only_in_plain(id, None, None));
        for key in [
            "Claude_Config_Dir",
            "CLAUDE_CODEX_HOME",
            "HOME",
            "UserProfile",
            "MYCMUX_HANDOFF",
        ] {
            let env = HashMap::from([(key.to_string(), "custom".to_string())]);
            assert!(!projects.only_in_plain(id, None, Some(&env)), "{key}");
        }
        // A non-directory at the root makes the result unknown, even if
        // metadata on plain Claude's transcript was readable.
        std::fs::create_dir_all(wrapper.parent().unwrap()).unwrap();
        std::fs::write(wrapper, "unavailable").unwrap();
        assert!(!projects.only_in_plain(id, None, None));
    }

    #[test]
    fn claude_session_is_restorable_from_another_project_dir() {
        let dir = tempfile::tempdir().unwrap();
        let projects_dir = dir.path().join("projects");
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let other_project = projects_dir.join("different-project-key");
        std::fs::create_dir_all(&other_project).unwrap();
        std::fs::write(other_project.join(format!("{session_id}.jsonl")), "{}\n").unwrap();

        assert!(claude_session_exists_in_projects_dir(
            &projects_dir,
            Some(r"C:\Users\example\expected-project"),
            session_id,
        ));
    }

    #[test]
    fn claude_session_is_restorable_from_a_posix_project_dir() {
        let dir = tempfile::tempdir().unwrap();
        let projects_dir = dir.path().join("projects");
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let cwd = "/Users/example/work/mycmux";
        let project_dir = projects_dir.join(claude_project_key(cwd));
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(project_dir.join(format!("{session_id}.jsonl")), "{}\n").unwrap();

        assert!(claude_session_exists_in_projects_dir(
            &projects_dir,
            Some(cwd),
            session_id,
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_session_path_uses_the_macos_home_directory() {
        let home = dirs::home_dir().expect("macOS home directory should resolve");
        let path = claude_session_path_from_home(
            &home,
            "/Users/example/work/mycmux",
            "019bc371-82cf-7d82-ad0b-96d026aaca73",
        );
        assert!(path.starts_with(&home));
        assert_eq!(
            path.strip_prefix(&home).unwrap(),
            Path::new(".claude/projects/-Users-example-work-mycmux/019bc371-82cf-7d82-ad0b-96d026aaca73.jsonl")
        );
    }

    #[test]
    fn missing_agent_sessions_remain_unrestorable() {
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let claude_projects = dir.path().join("claude-projects");
        let codex_sessions = dir.path().join("codex-sessions");
        std::fs::create_dir_all(&claude_projects).unwrap();
        std::fs::create_dir_all(&codex_sessions).unwrap();

        assert!(!claude_session_exists_in_projects_dir(
            &claude_projects,
            Some(r"C:\Users\example\expected-project"),
            session_id,
        ));
        assert!(!codex_session_exists_in_dir(&codex_sessions, session_id));
    }

    #[test]
    fn non_uuid_claude_id_does_not_scan_other_projects() {
        let dir = tempfile::tempdir().unwrap();
        let projects_dir = dir.path().join("projects");
        let session_id = "not-a-uuid";
        let other_project = projects_dir.join("different-project-key");
        std::fs::create_dir_all(&other_project).unwrap();
        std::fs::write(other_project.join(format!("{session_id}.jsonl")), "{}\n").unwrap();

        assert!(!claude_session_exists_in_projects_dir(
            &projects_dir,
            Some(r"C:\Users\example\expected-project"),
            session_id,
        ));
    }

    const EFFORT_SESSION_ID: &str = "019bc371-82cf-7d82-ad0b-96d026aaca73";

    /// An assistant line shaped like the ones Claude Code 2.1.283 writes.
    fn reply_line(effort: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "assistant",
            "isSidechain": false,
            "effort": effort,
            "perTurnEffort": effort,
            "message": {"model": "model-under-test", "role": "assistant", "content": []},
        })
    }

    fn user_line(content: &str) -> serde_json::Value {
        serde_json::json!({"type": "user", "message": {"role": "user", "content": content}})
    }

    fn write_transcript(path: &Path, lines: &[serde_json::Value], line_end: &str) {
        let text: String = lines
            .iter()
            .map(|line| format!("{line}{line_end}"))
            .collect();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn the_last_real_reply_gives_the_resume_effort() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        write_transcript(
            &path,
            &[
                user_line("go"),
                reply_line("high"),
                user_line("again"),
                reply_line("max"),
                serde_json::json!({"type": "system", "subtype": "turn_duration"}),
                serde_json::json!({"type": "last-prompt", "lastPrompt": "again"}),
            ],
            "\n",
        );

        assert_eq!(read_last_claude_effort(&path).as_deref(), Some("max"));
    }

    #[test]
    fn per_turn_effort_wins_and_effort_stands_in_when_it_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        for (last, expected) in [
            (
                serde_json::json!({"type": "assistant", "effort": "high", "perTurnEffort": "xhigh", "message": {"model": "model-under-test"}}),
                "xhigh",
            ),
            (
                serde_json::json!({"type": "assistant", "effort": "medium", "message": {"model": "model-under-test"}}),
                "medium",
            ),
            (
                serde_json::json!({"type": "assistant", "effort": "low", "perTurnEffort": null, "message": {"model": "model-under-test"}}),
                "low",
            ),
        ] {
            write_transcript(&path, &[reply_line("max"), last.clone()], "\n");
            assert_eq!(
                read_last_claude_effort(&path).as_deref(),
                Some(expected),
                "{last}"
            );
        }
    }

    #[test]
    fn sidechain_api_error_and_synthetic_lines_are_passed_over() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        write_transcript(
            &path,
            &[
                reply_line("xhigh"),
                serde_json::json!({"type": "assistant", "isSidechain": true, "effort": "low", "perTurnEffort": "low", "message": {"model": "model-under-test"}}),
                serde_json::json!({"type": "assistant", "isSidechain": false, "isApiErrorMessage": true, "effort": "low", "perTurnEffort": "low", "message": {"model": "model-under-test"}}),
                serde_json::json!({"type": "assistant", "isSidechain": false, "effort": "low", "perTurnEffort": "low", "message": {"model": "<synthetic>"}}),
                user_line("[Request interrupted by user]"),
            ],
            "\n",
        );

        assert_eq!(read_last_claude_effort(&path).as_deref(), Some("xhigh"));
    }

    #[test]
    fn a_last_reply_without_a_usable_level_does_not_fall_back_to_an_older_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        for last in [
            serde_json::json!({"type": "assistant", "isSidechain": false, "message": {"model": "model-under-test"}}),
            serde_json::json!({"type": "assistant", "effort": null, "perTurnEffort": null, "message": {"model": "model-under-test"}}),
            reply_line("ultracode"),
            reply_line("auto"),
        ] {
            write_transcript(&path, &[reply_line("max"), last.clone()], "\n");
            assert_eq!(read_last_claude_effort(&path), None, "{last}");
        }
    }

    #[test]
    fn a_line_longer_than_a_read_block_is_read_whole() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let mut long_reply = reply_line("medium");
        long_reply["message"]["content"] =
            serde_json::json!([{"type": "text", "text": "x".repeat(150_000)}]);
        write_transcript(
            &path,
            &[
                reply_line("low"),
                long_reply,
                user_line(&"y".repeat(300_000)),
                serde_json::json!({"type": "system", "subtype": "turn_duration"}),
            ],
            "\n",
        );

        assert_eq!(read_last_claude_effort(&path).as_deref(), Some("medium"));
    }

    #[test]
    fn a_newline_on_a_block_edge_still_ends_its_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let reply = reply_line("high").to_string();
        let empty_filler_len = user_line("").to_string().len();
        // The file is `reply \n filler \n`. With a 65534-byte filler the newline
        // after the reply is the first byte of the first block read (the last
        // 64 KiB of the file); with 65535 it is the last byte of the next one.
        for filler_len in 65_530..=65_540 {
            let filler = user_line(&"z".repeat(filler_len - empty_filler_len)).to_string();
            assert_eq!(filler.len(), filler_len);
            std::fs::write(&path, format!("{reply}\n{filler}\n")).unwrap();
            assert_eq!(
                read_last_claude_effort(&path).as_deref(),
                Some("high"),
                "filler of {filler_len} bytes"
            );
        }
    }

    #[test]
    fn a_last_line_still_being_written_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        std::fs::write(
            &path,
            format!(
                "{}\n{}",
                reply_line("max"),
                r#"{"type":"assistant","isSidechain":false,"effort":"low","perTurnEff"#
            ),
        )
        .unwrap();

        assert_eq!(read_last_claude_effort(&path).as_deref(), Some("max"));
    }

    #[test]
    fn crlf_line_ends_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        write_transcript(
            &path,
            &[
                reply_line("xhigh"),
                serde_json::json!({"type": "system", "subtype": "turn_duration"}),
            ],
            "\r\n",
        );

        assert_eq!(read_last_claude_effort(&path).as_deref(), Some("xhigh"));
    }

    #[test]
    fn a_missing_or_empty_transcript_and_a_non_uuid_id_give_no_effort() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            read_last_claude_effort(&dir.path().join("missing.jsonl")),
            None
        );
        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "").unwrap();
        assert_eq!(read_last_claude_effort(&empty), None);
        assert_eq!(
            find_claude_session_file(&dir.path().join("projects"), None, EFFORT_SESSION_ID),
            None
        );
        // Refused before the home directory is looked at.
        assert_eq!(last_claude_effort("claude", Some(r"C:\work"), "not-a-uuid"), None);
    }

    #[test]
    fn the_transcript_is_found_under_another_project_key() {
        let dir = tempfile::tempdir().unwrap();
        let projects_dir = dir.path().join("projects");
        let other_project = projects_dir.join("different-project-key");
        std::fs::create_dir_all(&other_project).unwrap();
        let transcript = other_project.join(format!("{EFFORT_SESSION_ID}.jsonl"));
        write_transcript(&transcript, &[reply_line("xhigh")], "\n");

        let found = find_claude_session_file(
            &projects_dir,
            Some(r"C:\Users\example\expected-project"),
            EFFORT_SESSION_ID,
        );
        assert_eq!(found.as_deref(), Some(transcript.as_path()));
        assert_eq!(
            read_last_claude_effort(&transcript).as_deref(),
            Some("xhigh")
        );
    }

    #[test]
    fn the_backwards_read_stops_at_its_limit() {
        use std::io::Write;
        // A reply followed by one line longer than the read limit is out of
        // reach: reading on to it would mean reading more than the limit.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let mut file = std::fs::File::create(&path).unwrap();
        writeln!(file, "{}", reply_line("max")).unwrap();
        file.write_all(br#"{"type":"user","message":{"role":"user","content":""#)
            .unwrap();
        let block = vec![b'w'; 1024 * 1024];
        for _ in 0..(TRANSCRIPT_TAIL_LIMIT / 1024 / 1024 + 1) {
            file.write_all(&block).unwrap();
        }
        file.write_all(b"\"}}\n").unwrap();
        drop(file);

        assert_eq!(read_last_claude_effort(&path), None);
    }
    #[test]
    fn si_t4_four_transcript_shapes_require_actual_interactive_user_input() {
        let sdk = r#"{"type":"user","entrypoint":"sdk-cli","message":{"role":"user","content":"automatic job"}}"#;
        let cli_reply = r#"{"type":"assistant","entrypoint":"cli","message":{"role":"assistant","content":"automatic resume output"}}"#;
        let cli_input = r#"{"type":"user","entrypoint":"cli","isSidechain":false,"message":{"role":"user","content":"human continuation"}}"#;
        let directory = tempfile::tempdir().unwrap();
        for (name, rows, should_offer) in [
            ("sdk_cli_ok_probe", vec![sdk], true),
            ("sdk_cli_job", vec![sdk, cli_reply], true),
            ("cli_interactive", vec![cli_input], false),
            ("mixed_sdk_then_cli", vec![sdk, cli_reply, cli_input], false),
        ] {
            let file = directory.path().join(format!("{name}.jsonl"));
            std::fs::write(&file, rows.join("\n") + "\n").unwrap();
            assert_eq!(unattended_sdk_transcript(&file), should_offer, "{name}");
        }
        let file = directory.path().join("sidechain.jsonl");
        std::fs::write(&file, format!("{sdk}\n{{\"type\":\"user\",\"entrypoint\":\"cli\",\"isSidechain\":true,\"message\":{{\"content\":\"child prompt\"}}}}\n")).unwrap();
        assert!(unattended_sdk_transcript(&file));
    }

    #[test]
    fn si_t4_all_four_evidence_fixtures_match_the_mothership_answer() {
        let dir = tempfile::tempdir().unwrap();
        let fixtures = [
            ("sdk_cli_ok_probe", include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/session-identity/sdk_cli_ok_probe.jsonl")), true),
            ("sdk_cli_job", include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/session-identity/sdk_cli_job.jsonl")), false),
            ("cli_interactive", include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/session-identity/cli_interactive.jsonl")), false),
            ("mixed_sdk_then_cli", include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/session-identity/mixed_sdk_then_cli.jsonl")), false),
        ];
        for (name, contents, expected) in fixtures {
            let path = dir.path().join(format!("{name}.jsonl"));
            std::fs::write(&path, contents).unwrap();
            assert_eq!(unattended_sdk_transcript(&path), expected, "{name}");
        }
    }

    #[test]
    fn si_t4_restore_candidate_reads_human_preview_and_last_write_without_control_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("candidate.jsonl");
        let control = serde_json::json!({"type":"user", "entrypoint":"cli", "isMeta":true,
            "message":{"content":"private control text"}});
        let human = serde_json::json!({"type":"user", "entrypoint":"cli",
            "message":{"content":"A readable human prompt with more than forty characters for a preview"}});
        std::fs::write(&path, format!("{control}\n{human}\n")).unwrap();
        let candidate = restore_candidate(&path, "original");
        assert_eq!(candidate.agent_session_id, "original");
        assert_eq!(candidate.title, "A readable human prompt with more than f\u{2026}");
        assert!(candidate.last_written_at.is_some());
        assert!(!candidate.title.contains("private"));
    }

}


#[cfg(test)]
mod list_resume_tests {
    use super::*;

    const ID: &str = "019bc371-82cf-7d82-ad0b-96d026aaca73";
    const OTHER: &str = "019bc371-82cf-7d82-ad0b-96d026aaca74";

    #[test]
    fn list_resume_uses_directory_entries_without_probing_every_regular_rollout() {
        let temp = tempfile::tempdir().unwrap();
        let date = temp.path().join("date");
        std::fs::create_dir(&date).unwrap();
        for n in 0..32 {
            std::fs::write(temp.path().join(format!("rollout-{n}.jsonl")), "").unwrap();
        }
        let mut visited = 0;
        for entry in std::fs::read_dir(temp.path()).unwrap() {
            let entry = entry.unwrap();
            let directory = codex_entry_is_dir(&entry, || panic!("unexpected metadata lookup"));
            assert_eq!(directory, entry.path() == date);
            visited += 1;
        }
        assert_eq!(visited, 33);
    }

    #[test]
    fn list_resume_rejects_missing_original_folders_and_invalid_ids_for_every_service() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let project = dir.path().join(claude_project_key(missing.to_str().unwrap()));
        std::fs::create_dir(&project).unwrap();
        let record = serde_json::json!({"cwd": missing});
        std::fs::write(project.join(format!("{ID}.jsonl")), record.to_string()).unwrap();
        for kind in ["claude", "claude-codex", "codex", "grok"] {
            let result = check_list_session_in(kind, ID, missing.to_str().unwrap(), dir.path());
            assert!(matches!(result, Err(crate::session_list::OpenCheck::MissingFolder)));
            let result = check_list_session_in(kind, "../other", dir.path().to_str().unwrap(), dir.path());
            assert!(matches!(result, Err(crate::session_list::OpenCheck::MissingRecord)));
        }
    }

    #[test]
    fn list_resume_uses_the_first_claude_project_folder_after_a_directory_change() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("start");
        let later = dir.path().join("later");
        std::fs::create_dir(&original).unwrap();
        std::fs::create_dir(&later).unwrap();
        let start = original.to_str().unwrap();
        let project = dir.path().join(claude_project_key(start));
        std::fs::create_dir(&project).unwrap();
        let first = serde_json::json!({"cwd": original});
        let last = serde_json::json!({"cwd": later});
        std::fs::write(project.join(format!("{ID}.jsonl")), format!("{first}\n{last}\n")).unwrap();
        for kind in ["claude", "claude-codex"] {
            assert_eq!(check_list_session_in(kind, ID, later.to_str().unwrap(), dir.path()).unwrap().cwd, start);
        }
        std::fs::rename(&later, dir.path().join("moved")).unwrap();
        for kind in ["claude", "claude-codex"] {
            assert_eq!(check_list_session_in(kind, ID, later.to_str().unwrap(), dir.path()).unwrap().cwd, start);
        }
    }

    #[test]
    fn list_resume_validates_the_claude_file_the_launcher_will_open() {
        use crate::session_list::OpenCheck;
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let project = dir.path().join(claude_project_key(cwd));
        std::fs::create_dir(&project).unwrap();
        let path = project.join(format!("{ID}.jsonl"));
        let check = |kind| check_list_session_in(kind, ID, cwd, dir.path());
        std::fs::write(&path, "unreadable").unwrap();
        assert!(matches!(check("claude"), Err(OpenCheck::MissingRecord)));
        let record = serde_json::json!({ "cwd": cwd, "sessionId": OTHER });
        std::fs::write(&path, record.to_string()).unwrap();
        for kind in ["claude", "claude-codex"] {
            check(kind).unwrap();
        }
        let duplicate = dir.path().join("other-project");
        std::fs::create_dir(&duplicate).unwrap();
        std::fs::copy(&path, duplicate.join(format!("{ID}.jsonl"))).unwrap();
        assert!(matches!(check("claude"), Err(OpenCheck::AmbiguousRecord)));
    }

    #[cfg(unix)]
    #[test]
    fn list_resume_never_follows_a_link_to_another_grok_store() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("linked");
        let root = dir.path().join("store");
        let session = root.join("bucket").join(ID);
        std::fs::create_dir_all(&session).unwrap();
        std::fs::write(session.join("chat_history.jsonl"), "{}\n").unwrap();
        std::os::unix::fs::symlink(&root, &link).unwrap();
        let cwd = dir.path().to_str().unwrap();
        assert!(check_list_session_in("grok", ID, cwd, &root).is_ok());
        assert!(matches!(check_list_session_in("grok", ID, cwd, &link), Err(OpenCheck::MissingRecord)));
    }

    #[test]
    fn list_resume_requires_one_readable_grok_history() {
        use crate::session_list::OpenCheck;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let session = root.join("first").join(ID);
        std::fs::create_dir_all(&session).unwrap();
        let check = || check_list_session_in("grok", ID, root.to_str().unwrap(), root);
        assert!(matches!(check(), Err(OpenCheck::MissingRecord)));
        let history = session.join("chat_history.jsonl");
        std::fs::write(&history, "").unwrap();
        assert!(matches!(check(), Err(OpenCheck::MissingRecord)));
        std::fs::write(&history, "{}\n").unwrap();
        check().unwrap();
        let second = root.join("second").join(ID);
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(second.join("chat_history.jsonl"), "{}\n").unwrap();
        assert!(matches!(check(), Err(OpenCheck::AmbiguousRecord)));
    }
}

#[cfg(test)]
mod compressed_codex_tests {
    use super::*;
    use crate::cli_accounts::{account_homes, CliProvider};

    const ID: &str = "019bc371-82cf-7d82-ad0b-96d026aaca73";
    const OTHER: &str = "019bc371-82cf-7d82-ad0b-96d026aaca74";
    const MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];

    fn rollout(dir: &Path) -> PathBuf {
        dir.join(format!("rollout-2026-01-15T15-55-54-{ID}.jsonl.zst"))
    }

    fn write_plain(path: &Path, id: &str) {
        std::fs::write(path, format!("{{\"payload\":{{\"id\":\"{id}\"}}}}\n")).unwrap();
    }

    #[test]
    fn list_resume_checks_only_the_store_that_provided_the_codex_row() {
        let user = tempfile::tempdir().unwrap();
        let default_root = user.path().join(".codex/sessions");
        let configured = user.path().join("other home");
        let custom_root = configured.join("sessions");
        std::fs::create_dir_all(&default_root).unwrap();
        std::fs::create_dir_all(&custom_root).unwrap();
        let recent = rollout(&default_root).with_extension("");
        let old = rollout(&custom_root);
        write_plain(&recent, ID);
        let check = |source: Option<&Path>| check_codex_list_session(
            ID, user.path().to_str().unwrap(), source, Some(&default_root), Some(&configured),
        );
        assert_eq!(check(Some(&recent)).unwrap().codex_home, None);
        assert_eq!(check(None).unwrap().codex_home, None);
        assert!(matches!(check(Some(&old)), Err(OpenCheck::MissingRecord)));
        std::fs::write(&old, MAGIC).unwrap();
        assert_eq!(check(Some(&old)).unwrap().codex_home.as_deref(), Some(configured.as_path()));
        assert_eq!(check(Some(&recent)).unwrap().codex_home, None);
        assert!(matches!(check(Some(&rollout(user.path()))), Err(OpenCheck::MissingRecord)));
        assert!(matches!(check(Some(&rollout(&custom_root.join("..")))), Err(OpenCheck::MissingRecord)));
        let wrong_id = custom_root.join(format!("rollout-{OTHER}.jsonl"));
        assert!(matches!(check(Some(&wrong_id)), Err(OpenCheck::MissingRecord)));
        std::fs::rename(&recent, default_root.join("gone")).unwrap();
        assert!(matches!(check(Some(&recent)), Err(OpenCheck::MissingRecord)));
    }

    #[test]
    fn list_resume_accepts_one_logical_rollout_and_rejects_a_second_path() {
        use crate::session_list::OpenCheck;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cwd = root.to_str().unwrap();
        let check = || check_list_session_in("codex", ID, cwd, root);
        let packed = rollout(root);
        let plain = packed.with_extension("");
        std::fs::write(&packed, MAGIC).unwrap();
        assert!(check().is_ok());
        assert!(!plain.exists());
        write_plain(&plain, ID);
        assert!(check().is_ok());
        write_plain(&plain, OTHER);
        assert!(matches!(check(), Err(OpenCheck::MissingRecord)));
        write_plain(&plain, ID);
        let second = root.join("other");
        std::fs::create_dir(&second).unwrap();
        std::fs::write(rollout(&second), MAGIC).unwrap();
        assert!(matches!(check(), Err(OpenCheck::AmbiguousRecord)));
        assert!(codex_session_exists_in_dir(root, ID));
    }

    #[cfg(unix)]
    #[test]
    fn list_resume_follows_a_linked_date_folder_without_rewriting_the_rollout() {
        let home = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        let date = home.path().join("2026/01");
        std::fs::create_dir_all(&date).unwrap();
        std::os::unix::fs::symlink(storage.path(), date.join("15")).unwrap();
        std::os::unix::fs::symlink(home.path(), storage.path().join("cycle")).unwrap();
        let path = rollout(storage.path());
        std::fs::write(&path, MAGIC).unwrap();
        check_list_session_in("codex", ID, home.path().to_str().unwrap(), home.path()).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), MAGIC);
        assert!(!path.with_extension("").exists());
    }

    #[test]
    fn compressed_only_in_the_normal_store() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("2026/01/15");
        std::fs::create_dir_all(&nested).unwrap();
        let path = rollout(&nested);
        std::fs::write(&path, MAGIC).unwrap();
        assert!(codex_session_exists_in_dir(dir.path(), ID));
        assert_eq!(codex_session_id_from_path(&path).as_deref(), Some(ID));
        assert_eq!(std::fs::read(&path).unwrap(), MAGIC);
        assert!(!path.with_extension("").exists());
    }

    #[test]
    fn compressed_only_in_the_selected_account_never_uses_global_sessions() {
        let env = HashMap::from([
            ("MYCMUX_RESUME".into(), "codex".into()),
            ("MYCMUX_SESSION_ID".into(), ID.into()),
        ]);
        for location in ["sessions", "archived_sessions"] {
            let home = tempfile::tempdir().unwrap();
            let root = home.path().join(location).join("2026/01/15");
            std::fs::create_dir_all(&root).unwrap();
            let context = account_homes::test_context(CliProvider::Codex, home.path().into());
            let check = || validate_home_restore(&env, Some(&context), || panic!("global fallback"));
            assert_eq!(check().unwrap_err(), account_homes::ERR_HOME_NOT_READY);
            std::fs::write(rollout(&root), MAGIC).unwrap();
            assert!(check().is_ok());
        }
    }

    #[test]
    fn both_forms_count_once_and_the_index_survives_decompression() {
        let dir = tempfile::tempdir().unwrap();
        let compressed = rollout(dir.path());
        let plain = compressed.with_extension("");
        std::fs::write(&compressed, MAGIC).unwrap();
        assert!(codex_session_exists_in_dir(dir.path(), ID));
        write_plain(&plain, ID);
        let index = build_codex_session_index(dir.path());
        assert_eq!(index.candidates.len(), 1);
        assert_eq!(index.candidates[ID].len(), 1);
        assert_eq!(index.file_count, 1);
        assert!(private_codex_session_exists(dir.path(), ID));
        std::fs::rename(&compressed, dir.path().join("retired")).unwrap();
        assert!(codex_session_exists_in_dir(dir.path(), ID));
        write_plain(&plain, OTHER);
        assert!(!codex_session_exists_in_dir(dir.path(), ID));
        assert!(!private_codex_session_exists(dir.path(), ID));
    }

    #[test]
    fn compressed_requires_the_exact_session_and_rollout_suffix() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(dir.path());
        std::fs::write(&path, MAGIC).unwrap();
        assert!(!codex_session_exists_in_dir(dir.path(), OTHER));
        assert!(!private_codex_session_exists(dir.path(), OTHER));
        for name in [format!("rollout-time-{ID}.zst"), format!("rollout-time-{ID}.jsonl.zst.tmp"),
                     format!("other-{ID}.jsonl.zst"), format!("rollout-time-{ID}x.jsonl.zst")] {
            let wrong = dir.path().join(name);
            std::fs::write(&wrong, MAGIC).unwrap();
            assert!(!codex_session_file_matches(&wrong, ID));
        }
    }

    #[test]
    fn absent_short_or_wrong_magic_is_not_a_compressed_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(dir.path());
        assert!(!codex_session_exists_in_dir(dir.path(), ID));
        for bytes in [&MAGIC[..3], &[0x28, 0xb5, 0x2f, 0x00], b"not zstd"] {
            std::fs::write(&path, bytes).unwrap();
            assert!(!codex_session_exists_in_dir(dir.path(), ID));
            assert!(!private_codex_session_exists(dir.path(), ID));
        }
    }

    #[test]
    fn compressed_name_on_a_directory_is_not_a_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(dir.path());
        std::fs::create_dir(&path).unwrap();
        assert!(!codex_session_file_matches(&path, ID));
        assert!(!codex_session_exists_in_dir(dir.path(), ID));
        assert!(!private_codex_session_exists(dir.path(), ID));
    }

    #[cfg(unix)]
    #[test]
    fn compressed_symlink_is_not_a_session() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        std::fs::write(&target, MAGIC).unwrap();
        std::os::unix::fs::symlink(target, rollout(dir.path())).unwrap();
        assert!(!codex_session_exists_in_dir(dir.path(), ID));
        assert!(!private_codex_session_exists(dir.path(), ID));
    }
}

#[cfg(test)]
mod grok_tests {
    use super::*;
    use crate::cli_accounts::{account_homes, CliProvider};
    use std::fs;

    const FIRST: &str = "b50cc180-00e4-438c-a190-6905859854ea";
    const SECOND: &str = "fd5bf330-bca9-4424-b950-cd57fe07f5a3";
    const CWD: &str = r"C:\work folder";

    fn record(root: &Path, id: &str, second: u8) -> PathBuf {
        record_in(&root.join("C%3A%5Cwork%20folder"), CWD, id, second)
    }

    fn record_in(bucket: &Path, cwd: &str, id: &str, second: u8) -> PathBuf {
        let session = bucket.join(id);
        fs::create_dir_all(&session).unwrap();
        let summary = serde_json::json!({
            "info": {"cwd": cwd, "id": id},
            "last_active_at": format!("2026-01-01T01:02:{second:02}.400544Z"),
            "num_chat_messages": 2
        });
        fs::write(session.join("summary.json"), summary.to_string()).unwrap();
        fs::write(session.join("chat_history.jsonl"), "{}\n").unwrap();
        session
    }

    #[test]
    fn grok_recent_uses_the_selected_home_and_only_identifiable_interactive_history() {
        let home = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let context = account_homes::test_context(CliProvider::Grok, home.path().into());
        let root = home.path().join("sessions");
        record(&other.path().join("sessions"), FIRST, 59);
        record(&root, SECOND, 20);
        record(&root, FIRST, 10);
        for kind in ["headless", "subagent", "unknown"] {
            let id = uuid::Uuid::new_v4().to_string();
            let file = record(&root, &id, 30).join("summary.json");
            let mut summary: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            summary["session_kind"] = kind.into();
            fs::write(file, summary.to_string()).unwrap();
        }
        let broken = record(&root, &uuid::Uuid::new_v4().to_string(), 40);
        fs::write(broken.join("summary.json"), "{").unwrap();
        let empty = record(&root, &uuid::Uuid::new_v4().to_string(), 50);
        fs::write(empty.join("chat_history.jsonl"), "").unwrap();
        let store = grok_sessions_dir(Some(&context)).unwrap();
        assert!(matches!(&store, GrokSessions::Account(dir) if dir == &root));
        assert_eq!(recent_grok_sessions(&store, "C:/work folder/").concat(), [SECOND, FIRST]);
        assert!(recent_grok_sessions(&store, r"C:\another folder").is_empty());
    }

    #[test]
    fn grok_latest_requires_one_free_conversation_at_the_newest_time() {
        use super::super::{claim_recent_grok, Conversation, LaunchClaim};
        let home = tempfile::tempdir().unwrap();
        let store = GrokSessions::Account(home.path().to_owned());
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        record(home.path(), &first, 30);
        record(home.path(), &second, 30);
        record(home.path(), FIRST, 10);
        let candidates = recent_grok_sessions(&store, CWD);
        let mut env = HashMap::from([("MYCMUX_LAUNCH_TARGET".into(), "grok-resume".into())]);
        assert!(claim_recent_grok(candidates.clone(), &mut env, "latest", Vec::new).unwrap().is_none());
        assert_eq!(env["MYCMUX_LAUNCH_TARGET"], "grok");
        assert!(!env.contains_key("MYCMUX_SESSION_ID"));
        let _pending = LaunchClaim::acquire(Conversation::new("grok", &first).unwrap(), "other", Vec::new).unwrap();
        let _claim = claim_recent_grok(candidates, &mut env, "latest", Vec::new).unwrap().unwrap();
        assert_eq!(env["MYCMUX_SESSION_ID"], second);
    }

    #[test]
    fn grok_recent_keeps_interactive_forks_but_not_subagents() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        let child = "7d4a2491-62a9-4ac1-b5aa-55129a7e23d6";
        let fork = "0bcb9edf-bacd-4916-b903-a7949290c5c1";
        for (id, second, kind) in [
            (FIRST, 10, Some("interactive")),
            (SECOND, 20, Some("interactive")),
            (fork, 30, None),
            (child, 40, Some("subagent")),
        ] {
            let folder = root.path().join("%2Fwork%2Fdemo%20one").join(id);
            fs::create_dir_all(&folder).unwrap();
            let mut summary = serde_json::json!({
                "info": {"cwd": "/work/demo one", "id": id},
                "updated_at": format!("2026-01-01T01:02:{second:02}Z"),
                "num_chat_messages": 2
            });
            if let Some(kind) = kind { summary["session_kind"] = kind.into(); }
            if id != FIRST { summary["parent_session_id"] = FIRST.into(); }
            fs::write(folder.join("summary.json"), summary.to_string()).unwrap();
            fs::write(folder.join("chat_history.jsonl"), "{}\n").unwrap();
        }
        assert_eq!(recent_grok_sessions(&store, "/work/demo one").concat(), [fork, SECOND, FIRST]);
    }

    #[test]
    fn grok_recent_matches_shortened_and_alternate_buckets_by_recorded_cwd() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        let cwd = format!(r"C:\{}", "あ".repeat(32));
        assert!(crate::pocket_server::percent_encode(&cwd).len() > 255);
        let short = root.path().join("work-a92fd3c1");
        record_in(&short, &cwd, SECOND, 20);
        fs::write(short.join(".cwd"), &cwd).unwrap();
        record_in(&root.path().join("other-key"), &cwd, FIRST, 10);
        record(root.path(), &uuid::Uuid::new_v4().to_string(), 30);
        assert_eq!(recent_grok_sessions(&store, &cwd).concat(), [SECOND, FIRST]);
    }

    #[test]
    fn grok_recent_skips_exact_cwds_and_resolves_each_alias_once_per_search() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        record(root.path(), FIRST, 10);
        record(root.path(), SECOND, 20);
        assert_eq!(recent_grok_sessions_with(&store, CWD, |_| panic!("exact match")).concat(), [SECOND, FIRST]);

        for same_folder in [true, false] {
            let mut calls = Vec::new();
            let ids = recent_grok_sessions_with(&store, r"C:\alias", |path| {
                calls.push(path.to_owned());
                if same_folder { r"C:\real".into() } else { path.to_owned() }
            });
            assert_eq!(calls, [r"C:\alias", CWD]);
            if same_folder { assert_eq!(ids.concat(), [SECOND, FIRST]); } else { assert!(ids.is_empty()); }
        }
    }

    #[test]
    fn grok_recent_skips_unrelated_drives_and_shares_but_accepts_the_resolved_share() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        let bucket = root.path().join("history");
        for cwd in [r"\\offline\share\a", r"\\offline\share\b", r"\\offline\share\c",
                    r"\\online\other\work", r"Z:\work"] {
            record_in(&bucket, cwd, &uuid::Uuid::new_v4().to_string(), 30);
        }
        record_in(&bucket, r"\\?\UNC\ONLINE\share\alias", FIRST, 10);
        record_in(&bucket, r"M:\work", SECOND, 20);
        let ids = recent_grok_sessions_with(&store, "/m/work", |path| match path {
            "/m/work" | r"M:\work" | r"\\?\UNC\ONLINE\share\alias" => r"\\online\share\work".into(),
            _ => panic!("unexpected lookup of another volume"),
        });
        assert_eq!(ids.concat(), [SECOND, FIRST]);
    }

    #[test]
    fn grok_recent_matches_drive_and_posix_roots_but_not_an_empty_cwd() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        record_in(&root.path().join("C%3A%5C"), r"C:\", FIRST, 10);
        record_in(&root.path().join("%2F"), "/", SECOND, 20);
        assert_eq!(recent_grok_sessions(&store, "C:/").concat(), [FIRST]);
        assert_eq!(recent_grok_sessions(&store, "/").concat(), [SECOND]);
        assert!(recent_grok_sessions(&store, "").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn grok_recent_matches_a_canonical_cwd_even_if_the_key_used_an_alias() {
        let root = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let alias = work.path().join("alias");
        let real = work.path().join("real");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let key = crate::pocket_server::percent_encode(alias.to_str().unwrap());
        record_in(&root.path().join(key), alias.to_str().unwrap(), FIRST, 10);
        let store = GrokSessions::Default(root.path().to_owned());
        assert_eq!(recent_grok_sessions(&store, real.to_str().unwrap()).concat(), [FIRST]);
    }

    #[cfg(unix)]
    #[test]
    fn grok_only_follows_store_links_in_the_default_home() {
        use std::os::unix::fs::symlink;
        let data = tempfile::tempdir().unwrap();
        let links = tempfile::tempdir().unwrap();
        let session = record(data.path(), FIRST, 10);
        let bucket = session.parent().unwrap();
        let root_link = links.path().join("sessions");
        symlink(data.path(), &root_link).unwrap();
        let with_bucket_link = links.path().join("by-folder");
        fs::create_dir(&with_bucket_link).unwrap();
        symlink(bucket, with_bucket_link.join("linked")).unwrap();
        let with_session_link = links.path().join("by-id");
        fs::create_dir_all(with_session_link.join("folder")).unwrap();
        symlink(&session, with_session_link.join("folder").join(FIRST)).unwrap();
        for root in [root_link, with_bucket_link, with_session_link] {
            let store = GrokSessions::Default(root.clone());
            assert_eq!(store.history_by_id(FIRST), GrokHistory::Recorded);
            assert_eq!(recent_grok_sessions(&store, CWD).concat(), [FIRST]);
            assert_ne!(fresh_grok_id(Some(&store), Some(FIRST)), FIRST);
            assert!(!private_grok_session_exists(&root, FIRST));
            assert!(recent_grok_sessions(&GrokSessions::Account(root), CWD).is_empty());
        }
    }

    #[test]
    fn grok_empty_directories_block_new_ids_but_are_not_restorable() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("sessions");
        let store = GrokSessions::Account(root.clone());
        let session = root.join("other").join(FIRST);
        fs::create_dir_all(&session).unwrap();
        assert!(!private_grok_session_exists(&root, FIRST));
        assert_eq!(store.history_by_id(FIRST), GrokHistory::Empty);
        assert_ne!(store.history_by_id(SECOND), GrokHistory::Empty);
        assert_eq!(store.history_by_id("invalid"), GrokHistory::Unavailable);
        let id = fresh_grok_id(Some(&store), Some(FIRST));
        assert!(is_uuid_like(&id));
        assert_ne!(id, FIRST);
        assert_eq!(fresh_grok_id(Some(&store), Some(SECOND)), SECOND);
        assert!(recent_grok_sessions(&store, CWD).is_empty());
        fs::write(session.join("chat_history.jsonl"), "").unwrap();
        assert_eq!(store.history_by_id(FIRST), GrokHistory::Empty);
        record(&root, SECOND, 20);
        assert_ne!(store.history_by_id(SECOND), GrokHistory::Empty);
        assert!(private_grok_session_exists(&root, SECOND));
        assert_ne!(fresh_grok_id(Some(&store), Some(SECOND)), SECOND);
    }

    #[test]
    fn grok_requires_one_unused_session_before_replacing_a_saved_id() {
        let root = tempfile::tempdir().unwrap();
        for store in [GrokSessions::Default(root.path().to_owned()), GrokSessions::Account(root.path().to_owned())] {
            let home = tempfile::tempdir_in(root.path()).unwrap();
            let session = record_in(home.path(), CWD, FIRST, 10);
            fs::write(session.join("chat_history.jsonl"), "").unwrap();
            assert_eq!(store.confirm_unsent(SECOND, None), Err("grok_record_not_found"));
            assert_eq!(store.confirm_unsent(FIRST, None), Err("grok_record_not_found"));
            let summary = serde_json::json!({"info":{"id":FIRST}, "num_chat_messages":0});
            fs::write(session.join("summary.json"), summary.to_string()).unwrap();
            assert_eq!(store.confirm_unsent(FIRST, Some(true)), Err("grok_record_not_found"));
            assert_eq!(store.confirm_unsent(FIRST, None), Ok(()));
            let other = tempfile::tempdir_in(root.path()).unwrap();
            record_in(other.path(), CWD, FIRST, 11);
            assert_eq!(store.confirm_unsent(FIRST, None), Err("grok_record_ambiguous"));
            assert_ne!(store.history_by_id(FIRST), GrokHistory::Recorded);
        }
    }

    #[test]
    fn grok_can_replace_a_missing_record_only_when_the_send_log_covers_the_tab() {
        for account in [false, true] {
            let home = tempfile::tempdir().unwrap();
            let root = home.path().join("sessions");
            let store = if account { GrokSessions::Account(root.clone()) } else { GrokSessions::Default(root.clone()) };
            let mut log = crate::human_sent::HumanSent::default();
            log.since = 100;
            let ids = [Some(FIRST), Some("pty"), Some("tab")];
            let check = |log: &crate::human_sent::HumanSent, at| store.confirm_unsent(FIRST, log.sent_to_any(&ids, at));
            let missing = Err("grok_record_not_found");
            assert_eq!(check(&log, Some(100)), Ok(()));
            let session = root.join("bucket").join(FIRST);
            fs::create_dir_all(session.parent().unwrap()).unwrap();
            for empty_dir in [false, true] {
                if empty_dir { fs::create_dir(&session).unwrap(); }
                assert_eq!(check(&log, Some(100)), Ok(()));
                assert_eq!(check(&log, Some(99)), missing);
                assert_eq!(check(&log, None), missing);
                for id in ids.iter().flatten() {
                    log.sent.insert(id.to_string(), 101);
                    assert_eq!(check(&log, Some(100)), missing);
                    log.sent.clear();
                }
            }
            fs::write(session.join("summary.json"), "{").unwrap();
            assert_eq!(check(&log, Some(100)), missing);
            fs::write(session.join("summary.json"), serde_json::json!({
                "info": {"id": FIRST}, "num_chat_messages": 2
            }).to_string()).unwrap();
            assert_eq!(check(&log, Some(100)), missing);
            fs::create_dir_all(root.join("another").join(FIRST)).unwrap();
            assert_eq!(check(&log, Some(100)), Err("grok_record_ambiguous"));
        }
    }

    #[test]
    fn grok_distinguishes_missing_or_zero_length_history_from_an_unavailable_session() {
        let root = tempfile::tempdir().unwrap();
        let store = GrokSessions::Default(root.path().to_owned());
        let first = root.path().join("folder").join(FIRST);
        fs::create_dir_all(&first).unwrap();
        assert_eq!(store.history_by_id(FIRST), GrokHistory::Empty);
        assert_ne!(store.history_by_id(SECOND), GrokHistory::Empty);
        fs::create_dir(first.join("chat_history.jsonl")).unwrap();
        assert_eq!(store.history_by_id(FIRST), GrokHistory::Unavailable);
        let second = record(root.path(), SECOND, 20);
        assert_ne!(store.history_by_id(SECOND), GrokHistory::Empty);
        fs::write(second.join("chat_history.jsonl"), "").unwrap();
        assert_eq!(store.history_by_id(SECOND), GrokHistory::Empty);
    }

    #[test]
    fn grok_recent_never_substitutes_another_id_or_cwd_from_a_summary() {
        let root = tempfile::tempdir().unwrap();
        let session = record(root.path(), FIRST, 20);
        for info in [
            serde_json::json!({"cwd": CWD, "id": SECOND}),
            serde_json::json!({"cwd": "/elsewhere", "id": FIRST}),
        ] {
            let summary = serde_json::json!({
                "info": info, "updated_at": "2026-01-01T01:02:03Z", "session_kind": "interactive"
            });
            fs::write(session.join("summary.json"), summary.to_string()).unwrap();
            assert!(recent_grok_sessions(&GrokSessions::Default(root.path().to_owned()), CWD).is_empty());
        }
    }
}

#[cfg(test)]
mod account_homes_restore_tests {
    use super::*;
    use crate::cli_accounts::{CliProvider, account_homes};
    use std::cell::Cell;
    const ID: &str="11111111-1111-4111-8111-111111111111";
    fn request(kind: &str)->HashMap<String,String> { HashMap::from([("MYCMUX_RESUME".into(),kind.into()),("MYCMUX_SESSION_ID".into(),ID.into())]) }
    #[test]
    fn account_homes_restore_uses_private_sessions_and_archives_without_global_fallback() {
        for (provider,location) in [(CliProvider::Codex,"sessions"),(CliProvider::Codex,"archived_sessions"),(CliProvider::Grok,"sessions")] {
            let home=tempfile::tempdir().unwrap(); let other=tempfile::tempdir().unwrap();
            let root=home.path().join(location); std::fs::create_dir_all(&root).unwrap();
            let kind=account_homes::provider_name(provider).unwrap();
            if provider==CliProvider::Codex {
                std::fs::write(root.join(format!("rollout-fixture-{ID}.jsonl")),format!("{{\"payload\":{{\"id\":\"{ID}\"}}}}\n")).unwrap();
            } else {
                let session = root.join("encoded-cwd").join(ID);
                std::fs::create_dir_all(&session).unwrap();
                std::fs::write(session.join("chat_history.jsonl"), "{}\n").unwrap();
            }
            let context=account_homes::test_context(provider,home.path().into());
            let global=Cell::new(0);
            assert!(validate_home_restore(&request(kind),Some(&context),|| {global.set(global.get()+1); Err("must not inspect global".into())}).is_ok());
            let wrong=account_homes::test_context(provider,other.path().into());
            assert_eq!(validate_home_restore(&request(kind),Some(&wrong),|| {global.set(global.get()+1); Ok(())}).unwrap_err(),account_homes::ERR_HOME_NOT_READY);
            assert_eq!(global.get(),0);
        }
    }
    #[test]
    fn account_homes_restore_without_context_keeps_the_original_global_fallback() {
        let calls=Cell::new(0);
        assert_eq!(validate_home_restore(&request("codex"),None,|| {calls.set(calls.get()+1); Err("global-fixture-result".into())}).unwrap_err(),"global-fixture-result");
        assert_eq!(calls.get(),1);
    }
    #[cfg(unix)]
    #[test]
    fn account_homes_restore_does_not_follow_nested_codex_symlinks() {
        let home=tempfile::tempdir().unwrap(); let outside=tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join("sessions")).unwrap();
        std::fs::write(outside.path().join(format!("rollout-fixture-{ID}.jsonl")),format!("{{\"payload\":{{\"id\":\"{ID}\"}}}}\n")).unwrap();
        std::os::unix::fs::symlink(outside.path(),home.path().join("sessions/escape")).unwrap();
        let context=account_homes::test_context(CliProvider::Codex,home.path().into());
        assert!(validate_home_restore(&request("codex"),Some(&context),|| panic!("global fallback")).is_err());
    }
}


#[cfg(all(test, unix))]
mod account_homes_grok_restore_link_test {
    use super::*;
    #[test]
    fn account_homes_grok_restore_does_not_follow_a_bucket_or_session_symlink() {
        let root=tempfile::tempdir().unwrap(); let outside=tempfile::tempdir().unwrap();
        let id="11111111-1111-4111-8111-111111111111";
        std::fs::create_dir(outside.path().join(id)).unwrap();
        std::fs::write(outside.path().join(id).join("chat_history.jsonl"), "{}\n").unwrap();
        std::os::unix::fs::symlink(outside.path(),root.path().join("linked-bucket")).unwrap();
        assert!(!private_grok_session_exists(root.path(),id));
        std::fs::create_dir(root.path().join("ordinary-bucket")).unwrap();
        std::os::unix::fs::symlink(outside.path().join(id),root.path().join("ordinary-bucket").join(id)).unwrap();
        assert!(!private_grok_session_exists(root.path(),id));
    }
}

#[cfg(test)]
mod wrapper_restore_tests {
    use super::*;

    const ID: &str = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    fn write(root: &Path, effort: &str) -> PathBuf {
        let project = root.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let path = project.join(format!("{ID}.jsonl"));
        std::fs::write(&path, format!("{{\"type\":\"assistant\",\"effort\":\"{effort}\"}}\n")).unwrap();
        path
    }

    #[test]
    fn a_wrapper_conversation_is_missing_only_when_a_readable_store_lacks_it() {
        let dir = tempfile::tempdir().unwrap();
        let wrapper = dir.path().join("config/projects");
        let slim = dir.path().join("config-slim/projects");
        let error = |env: &HashMap<String, String>| wrapper_restore_error(env, ID, || {
            ClaudeRestoreProjects::from_dirs(dir.path().join("plain"), wrapper.clone(), true)
        });
        let env = HashMap::new();

        // No store at all says nothing about the conversation.
        assert!(error(&env).is_none());
        std::fs::create_dir_all(&wrapper).unwrap();
        assert!(error(&env).is_some());
        let custom = HashMap::from([("CLAUDE_CODEX_HOME".to_string(), "custom".to_string())]);
        assert!(error(&custom).is_none());
        // A store that cannot be listed is not evidence either.
        std::fs::create_dir_all(slim.parent().unwrap()).unwrap();
        std::fs::write(&slim, "not a directory").unwrap();
        assert!(error(&env).is_none());
        std::fs::remove_file(&slim).unwrap();
        write(&slim, "high");
        assert!(error(&env).is_none());
    }

    #[test]
    fn a_wrapper_effort_comes_from_the_transcript_written_last() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().join("config"), dir.path().join("config-slim")];
        assert_eq!(last_effort_in(&roots, None, ID), None);
        let older = write(&roots[0], "low");
        write(&roots[1], "max");
        std::fs::File::options().write(true).open(older).unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
        assert_eq!(last_effort_in(&roots, None, ID).as_deref(), Some("max"));
    }
}
