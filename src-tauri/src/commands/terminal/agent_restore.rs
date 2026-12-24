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

fn index_codex_sessions_dir(
    dir: &Path,
    candidates: &mut HashMap<String, Vec<PathBuf>>,
    file_count: &mut usize,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            index_codex_sessions_dir(&path, candidates, file_count);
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
    index_codex_sessions_dir(sessions_dir, &mut candidates, &mut file_count);
    CodexSessionIndex {
        sessions_dir: sessions_dir.to_path_buf(),
        built_at: Instant::now(),
        candidates,
        file_count,
    }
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
        let production = !crate::test_profile::is_active();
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

/// Grok stores one directory per session under a percent-encoded cwd key:
/// `~/.grok/sessions/C%3A%5CUsers%5C.../<session-id>/chat_history.jsonl`.
/// The cwd key is not worth reproducing byte for byte (encoding of drive letters
/// and separators is Grok's business), so this scans the cwd buckets instead and
/// accepts the session as soon as one of them holds a directory with that id.
fn grok_session_exists(session_id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    let sessions_dir = home.join(".grok").join("sessions");
    grok_session_exists_in_dir(&sessions_dir, session_id)
}

fn grok_session_exists_in_dir(sessions_dir: &Path, session_id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(sessions_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let bucket = entry.path();
        bucket.is_dir() && bucket.join(session_id).is_dir()
    })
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
    let Ok(entries) = std::fs::read_dir(root) else { return false; };
    entries.flatten().any(|entry| {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink()) { return false; }
        std::fs::symlink_metadata(entry.path().join(id)).is_ok_and(|meta| {
            #[cfg(windows)] {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 { return false; }
            }
            meta.is_dir() && !meta.file_type().is_symlink()
        })
    })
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
            } else { std::fs::create_dir_all(root.join("encoded-cwd").join(ID)).unwrap(); }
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
