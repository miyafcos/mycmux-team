//! Read-only access for profile previews. A profile never detects a session here.
mod lookup;
mod policy;

use super::{archive, AgentSessionMapping, SessionManager};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

static ENABLED: OnceLock<bool> = OnceLock::new();

pub(crate) fn init_display_records() {
    let _ = ENABLED.set(policy::enabled_for(
        crate::test_profile::is_active(),
        std::env::var_os("MYCMUX_TEST_LIVE_RECORDS").as_deref(),
    ));
}

// Like the profile itself, kept to the thread of the test that asks for it.
#[cfg(test)]
thread_local! {
    pub(crate) static LIVE_FOR_TEST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(crate) fn enabled() -> bool {
    #[cfg(test)]
    if LIVE_FOR_TEST.get() {
        return true;
    }
    ENABLED.get().copied().unwrap_or(false)
}

pub(super) fn authorize(
    manager: &SessionManager,
    pty: &str,
    kind: &str,
    id: &str,
    mapping: Option<&AgentSessionMapping>,
) -> Result<(), String> {
    // SessionManager rejects exited PTYs and identities from an earlier generation.
    let identity = manager.trusted_agent_identity(pty);
    let trusted = identity
        .as_ref()
        .map(|v| (v.kind.as_str(), v.session_id.as_str()));
    let mapped = mapping.and_then(|v| Some((v.agent_kind.as_deref()?, v.session_id.as_str())));
    if enabled() && archive::safe_id(kind, id) && policy::matches_binding(kind, id, trusted, mapped)
    {
        Ok(())
    } else {
        Err("unlinked".into())
    }
}

fn linked(path: &Path) -> bool {
    path.symlink_metadata().map_or(true, |meta| is_link(&meta))
}

fn is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.file_type().is_symlink()
}

fn unlinked_path(path: &Path) -> bool {
    crate::agent_home_roots::record_path_allowed(path)
        && path
            .ancestors()
            .filter(|p| !p.as_os_str().is_empty())
            .all(|p| !linked(p))
}

fn linked_codex_path(root: &Path, path: &Path) -> bool {
    if !path.starts_with(root) || !unlinked_path(root) {
        return false;
    }
    if archive::codex_day_target(root, path).is_some() {
        return true;
    }
    path.file_name().and_then(|s| s.to_str()).is_some_and(|name| {
        name.starts_with("rollout-") && name.ends_with(".jsonl")
    }) && archive::allowed_record(root, path, "codex")
}

// Previously opened cursors carry only the path. Recheck the global store
// instead of treating any parent with a calendar name as a trusted root.
pub(super) fn allowed_path(path: &Path) -> bool {
    unlinked_path(path)
        || crate::agent_home_roots::globals(crate::cli_accounts::CliProvider::Codex)
            .iter()
            .any(|root| linked_codex_path(&root.path, path))
}

pub(super) fn display_archive_root(kind: &str, path: &Path) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or("recordMissing")?;
    if kind == "codex" && linked(parent) {
        // Keep the logical day in the path so the reader rechecks it on every use.
        let root = parent.ancestors().nth(3).ok_or("recordMissing")?;
        if !linked_codex_path(root, path) {
            return Err("recordMissing".into());
        }
        return Ok(root.to_owned());
    }
    Ok(parent.to_owned())
}

// Called only after authorize, including on rediscovery. Do not share the
// production miss cache or widen a lookup to other account homes.
pub(super) fn locate(
    kind: &str,
    id: &str,
    pty: &str,
    working_dir: Option<&str>,
) -> Result<PathBuf, String> {
    if !enabled() || !archive::safe_id(kind, id) {
        return Err("identityMismatch".into());
    }
    let roots: Vec<PathBuf> = match kind {
        "claude" => crate::ailog::claude_root().into_iter().collect(),
        "claude-codex" => crate::ailog::claude_codex_root().into_iter().collect(),
        "codex" => {
            crate::agent_home_roots::for_session(crate::cli_accounts::CliProvider::Codex, pty)?
                .into_iter()
                .map(|root| root.path)
                .collect()
        }
        _ => return Err("unsupportedAgent".into()),
    };
    // Only the order of path probes depends on the working directory.
    let preferred = working_dir
        .filter(|s| !s.is_empty() && kind != "codex")
        .and_then(|dir| {
            roots.first().map(|root| {
                root.join(crate::pty::path_norm::claude_project_key(dir))
                    .join(format!("{id}.jsonl"))
            })
        });
    type Key = (Vec<PathBuf>, String, String);
    type Index = Arc<Mutex<lookup::Lookup>>;
    static SEARCHES: OnceLock<Mutex<HashMap<Key, Index>>> = OnceLock::new();
    let search = {
        let mut searches = SEARCHES
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "recordMissing")?;
        let now = Instant::now();
        searches.retain(|_, entry| {
            Arc::strong_count(entry) > 1 || entry.try_lock().map_or(true, |v| v.recent(now))
        });
        searches
            .entry((roots.clone(), kind.into(), id.into()))
            .or_default()
            .clone()
    };
    let mut index = search.lock().map_err(|_| "recordMissing")?;
    find_record(&mut index, &roots, preferred.as_deref(), kind, id)
}

fn find_record(
    index: &mut lookup::Lookup,
    roots: &[PathBuf],
    preferred: Option<&Path>,
    kind: &str,
    id: &str,
) -> Result<PathBuf, String> {
    if matches!(kind, "claude" | "claude-codex") {
        return index.search_projects(
            roots,
            preferred,
            Instant::now(),
            &format!("{id}.jsonl"),
            unlinked_path,
        );
    }
    let allowed = |path: &Path| {
        unlinked_path(path)
            || kind == "codex" && roots.iter().any(|root| linked_codex_path(root, path))
    };
    let path = index.search(roots, preferred, Instant::now(), allowed, |name| {
        policy::matches_name(kind, id, name)
    })?;
    if kind == "codex" {
        // Match the archive reader's first-record identity check for livebrief.
        use std::io::{BufRead, BufReader, Read};
        let file = std::fs::File::open(&path).map_err(|_| "recordMissing")?;
        let mut line = Vec::new();
        BufReader::new(file.take(1024 * 1024))
            .read_until(b'\n', &mut line)
            .map_err(|_| "recordMissing")?;
        if !line.ends_with(b"\n") {
            return Err("recordMissing".into());
        }
        let meta: serde_json::Value =
            serde_json::from_slice(&line).map_err(|_| "identityMismatch")?;
        if meta["type"] != "session_meta" || meta["payload"]["id"].as_str() != Some(id) {
            return Err("identityMismatch".into());
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    // macOS keeps its temp folder behind the /var symlink, which allowed_path
    // refuses. dunce leaves ordinary Windows paths without the \\?\ prefix.
    fn real_path(dir: &tempfile::TempDir) -> PathBuf {
        dunce::canonicalize(dir.path()).unwrap()
    }

    #[test]
    fn display_search_rejects_ambiguous_and_foreign_records() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(&dir);
        let search = || {
            find_record(
                &mut lookup::Lookup::default(),
                &[root.to_owned()],
                None,
                "claude-codex",
                "example",
            )
        };
        std::fs::write(root.join("other-example.jsonl"), "{}\n").unwrap();
        assert_eq!(search().unwrap_err(), "recordMissing");
        let exact = root.join("example.jsonl");
        std::fs::write(&exact, "{}\n").unwrap();
        assert_eq!(search().unwrap(), exact);
        std::fs::create_dir(root.join("copy")).unwrap();
        std::fs::write(root.join("copy/example.jsonl"), "{}\n").unwrap();
        assert_eq!(search().unwrap_err(), "ambiguousSource");
    }

    #[test]
    fn missing_claude_records_do_not_walk_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(&dir);
        const PROJECTS: usize = 203;
        for n in 0..PROJECTS {
            std::fs::create_dir_all(root.join(format!("p{n}/session/subagents"))).unwrap();
        }
        let roots = [root.to_owned()];
        let mut indexes = [
            lookup::Lookup::default(),
            lookup::Lookup::default(),
            lookup::Lookup::default(),
        ];
        let start = Instant::now();
        for (n, index) in indexes.iter_mut().enumerate() {
            let id = format!("pending-{n}");
            let preferred = root.join(format!("p0/{id}.jsonl"));
            assert_eq!(
                find_record(index, &roots, Some(&preferred), "claude", &id).unwrap_err(),
                "recordMissing"
            );
            // One root listing, then at most one per immediate project.
            assert!(index.opened <= PROJECTS + 1, "opened {}", index.opened);
        }
        let elapsed = start.elapsed();
        eprintln!("three missing IDs in {PROJECTS} projects: {elapsed:?}");
        assert!(
            elapsed < std::time::Duration::from_millis(200),
            "{elapsed:?}"
        );
        let direct = root.join("p0/pending-0.jsonl");
        std::fs::write(&direct, "{}\n").unwrap();
        assert_eq!(
            find_record(
                &mut indexes[0],
                &roots,
                Some(&direct),
                "claude",
                "pending-0"
            )
            .unwrap(),
            direct
        );
    }

    #[test]
    fn alternate_project_is_found_after_a_cached_miss() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(&dir);
        let roots = [root.clone()];
        let project = root.join("other");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(root.join("Example.jsonl"), "{}").unwrap();
        let mut index = lookup::Lookup::default();
        let start = Instant::now();
        let mut search = |seconds| {
            index.search_projects(
                &roots,
                None,
                start + std::time::Duration::from_secs(seconds),
                "example.jsonl",
                allowed_path,
            )
        };
        assert_eq!(search(0).unwrap_err(), "recordMissing");
        let exact = project.join("example.jsonl");
        std::fs::write(&exact, "{}").unwrap();
        assert_eq!(search(1).unwrap_err(), "recordMissing");
        assert_eq!(search(10).unwrap(), exact);
    }

    #[test]
    fn display_claude_ignores_nested_names_and_checks_all_projects() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(&dir);
        let direct = root.join("project/example.jsonl");
        let alternate = root.join("other/example.jsonl");
        std::fs::create_dir_all(root.join("project/session/subagents")).unwrap();
        std::fs::create_dir(root.join("other")).unwrap();
        std::fs::write(root.join("project/session/subagents/example.jsonl"), "{}").unwrap();
        std::fs::write(root.join("project/other-example.jsonl"), "{}").unwrap();
        std::fs::write(&alternate, "{}").unwrap();
        let mut index = lookup::Lookup::default();
        let mut search = || {
            find_record(
                &mut index,
                &[root.to_owned()],
                Some(&direct),
                "claude-codex",
                "example",
            )
        };
        assert_eq!(search().unwrap(), alternate);
        std::fs::write(&direct, "{}").unwrap();
        assert_eq!(search().unwrap_err(), "ambiguousSource");
    }

    #[cfg(unix)]
    #[test]
    fn display_codex_checks_identity_and_duplicates_across_linked_days() {
        use std::{fs, os::unix::fs::symlink};
        let home = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        let root = real_path(&home).join("sessions");
        let month = root.join("2026/09");
        fs::create_dir_all(&month).unwrap();
        let day = month.join("12");
        let name = "rollout-time-example.jsonl";
        let search = || find_record(&mut lookup::Lookup::default(), std::slice::from_ref(&root), None, "codex", "example");
        let file = storage.path().join(name);
        fs::write(&file, "{\"type\":\"session_meta\",\"payload\":{\"id\":\"other\"}}\n").unwrap();
        symlink(storage.path(), month.join("31")).unwrap();
        symlink(storage.path(), root.join("2026/10")).unwrap();
        assert_eq!(search().unwrap_err(), "recordMissing");
        symlink(storage.path(), &day).unwrap();
        assert_eq!(search().unwrap_err(), "identityMismatch");
        fs::write(&file, "{\"type\":\"session_meta\",\"payload\":{\"id\":\"example\"}}\n").unwrap();
        fs::create_dir(day.join("nested")).unwrap();
        fs::copy(&file, day.join("nested").join(name)).unwrap();
        symlink(&file, day.join("rollout-link-example.jsonl")).unwrap();
        symlink(&root, day.join("cycle")).unwrap();
        assert_eq!(search().unwrap(), day.join(name));
        assert_eq!(display_archive_root("codex", &day.join(name)).unwrap(), root);
        fs::copy(&file, root.join(name)).unwrap();
        assert_eq!(search().unwrap_err(), "ambiguousSource");
    }

    #[test]
    fn display_codex_checks_own_id_not_parent() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(&dir);
        let path = root.join("rollout-2026-01-02T03-04-05-example.jsonl");
        let search = || {
            find_record(
                &mut lookup::Lookup::default(),
                &[root.to_owned()],
                None,
                "codex",
                "example",
            )
        };
        std::fs::write(
            &path,
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"other\",\"parent\":\"example\"}}\n",
        )
        .unwrap();
        assert_eq!(search().unwrap_err(), "identityMismatch");
        std::fs::write(
            &path,
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"example\"}}\n",
        )
        .unwrap();
        assert_eq!(search().unwrap(), path);
    }
}
