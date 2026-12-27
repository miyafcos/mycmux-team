//! Where one saved conversation's record is, found by its service, its
//! registered account and its id. Nothing here depends on a running terminal, so
//! the answer is the same before the CLI is started.

use std::path::{Path, PathBuf};

use crate::cli_accounts::CliProvider;

/// Why there is no record to use. The saved id is kept either way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordMiss {
    NotFound,
    /// Two different records carry this id; neither may be taken for it.
    Ambiguous,
    /// The account the conversation was saved with is no longer registered.
    AccountMissing,
}

/// `kind` is how a tab names its CLI: `claude`, `claude-codex`, `codex` or
/// `grok`. A compressed Codex record is returned with its `.zst` name; the
/// caller must not read such a file as text. This walks folders, so it is for
/// the moment a conversation is needed, not for every second.
pub fn find_record(kind: &str, account_id: Option<&str>, conversation_id: &str) -> Result<PathBuf, RecordMiss> {
    find_at(crate::agent_home_roots::base(), kind, account_id, conversation_id)
}

/// `base` is where the registered accounts and their homes are listed.
fn find_at(base: Option<&Path>, kind: &str, account_id: Option<&str>, conversation_id: &str) -> Result<PathBuf, RecordMiss> {
    search(&checked_dirs(base, kind, account_id)?, kind, conversation_id)
}

/// Grok can resume from the conversation directory without an updates stream.
/// Only a confirmed absence (Ok(None)) can justify starting with a new id.
pub(crate) fn find_layout_record(
    base: Option<&Path>, kind: &str, account_id: Option<&str>, id: &str,
) -> Result<Option<PathBuf>, RecordMiss> {
    use crate::agent_home_roots::{account_record_path, record_path_allowed};
    use RecordMiss::NotFound;

    if kind != "grok" {
        return find_at(base, kind, account_id, id).map(Some);
    }
    let dirs = checked_dirs(base, kind, account_id)?;
    let [root] = dirs.as_slice() else { return Err(NotFound) };
    // A launch with an account uses its own home, never the global fallback.
    if account_id.is_some() && !crate::test_profile::has_own_records() && !account_record_path(root) {
        return Err(NotFound);
    }
    if !crate::util::ids::is_uuid_like(id) || !record_path_allowed(root) { return Err(NotFound); }
    let buckets = match root.read_dir() {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(NotFound),
    };
    let mut found = None;
    for entry in buckets {
        let bucket = entry.map_err(|_| NotFound)?;
        if bucket.file_type().map_err(|_| NotFound)?.is_file() { continue; }
        let session = bucket.path().join(id);
        if !record_path_allowed(&session) { return Err(NotFound); }
        match session.metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_dir() => {}
            _ => return Err(NotFound),
        }
        if found.replace(session).is_some() { return Err(RecordMiss::Ambiguous); }
    }
    Ok(found)
}

fn checked_dirs(base: Option<&Path>, kind: &str, account_id: Option<&str>) -> Result<Vec<PathBuf>, RecordMiss> {
    let provider = match kind {
        "claude" | "claude-codex" => CliProvider::Claude,
        "codex" => CliProvider::Codex,
        "grok" => CliProvider::Grok,
        _ => return Err(RecordMiss::NotFound),
    };
    if let (Some(account), Some(base)) = (account_id, base) {
        if crate::cli_accounts::registered_profile_provider(base, account).ok() != Some(provider) {
            return Err(RecordMiss::AccountMissing);
        }
    }
    Ok(record_dirs(base, kind, account_id))
}

/// Codex and Grok keep the records of an account with a home of its own inside
/// that home. Claude Code writes all accounts to one place.
fn record_dirs(base: Option<&Path>, kind: &str, account_id: Option<&str>) -> Vec<PathBuf> {
    use crate::agent_home_roots::{catalog_at, globals, Origin};
    if crate::test_profile::has_own_records() {
        return crate::test_profile::agent_projects_dir(kind).into_iter().collect();
    }
    let Some(provider) = crate::agent_home_roots::provider(kind) else {
        let root = if kind == "claude" { crate::ailog::claude_root() } else { crate::ailog::claude_codex_root() };
        return root.into_iter().collect();
    };
    let mut roots = catalog_at(base, provider, Vec::new());
    roots.retain(|root| matches!(&root.origin, Origin::AccountHome { profile_id, .. } if Some(profile_id.as_str()) == account_id));
    if roots.is_empty() {
        roots = globals(provider);
    }
    roots.into_iter().map(|root| root.path).collect()
}

fn search(dirs: &[PathBuf], kind: &str, id: &str) -> Result<PathBuf, RecordMiss> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
        return Err(RecordMiss::NotFound);
    }
    let mut found: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        // An account home arrives canonicalized. On Windows that starts with `\\?\`, and the
        // escaped `?` would make glob look for a network server of that name.
        let dir = glob::Pattern::escape(&dunce::simplified(dir).to_string_lossy());
        let pattern = match kind {
            "codex" => format!("{dir}/**/*{id}.jsonl*"),
            "grok" => format!("{dir}/*/{id}/updates.jsonl"),
            _ => format!("{dir}/*/{id}.jsonl"),
        };
        found.extend(glob::glob(&pattern).into_iter().flatten().filter_map(Result::ok).filter(|path| {
            path.is_file() && crate::agent_home_roots::record_path_allowed(path) && (kind != "codex" || names_rollout(path, id))
        }));
    }
    // One Codex rollout can be there twice: plain and compressed, or also in the archive.
    let one = |path: &PathBuf| if kind == "codex" { plain_name(path).map(str::to_owned) } else { Some(path.to_string_lossy().into_owned()) };
    let first = found.first().ok_or(RecordMiss::NotFound)?;
    if found.iter().any(|path| one(path) != one(first)) {
        return Err(RecordMiss::Ambiguous);
    }
    // A plain copy can be read; among equals the newest is the one in use.
    found.sort_by_key(|path| {
        (path.extension().is_some_and(|ext| ext == "jsonl"), std::fs::metadata(path).and_then(|meta| meta.modified()).ok())
    });
    found.pop().ok_or(RecordMiss::NotFound)
}

/// The file name without the `.zst` of a compressed record.
fn plain_name(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    Some(name.strip_suffix(".zst").unwrap_or(name))
}

fn names_rollout(path: &Path, id: &str) -> bool {
    plain_name(path).is_some_and(|name| name.ends_with(&format!("-{id}.jsonl")) || name == format!("{id}.jsonl"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const ID: &str = "0f0e0d0c-1111-2222-3333-444455556666";

    fn file(root: &Path, relative: &str) -> PathBuf {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{}\n").unwrap();
        path
    }

    #[test]
    fn each_service_is_found_by_its_own_layout() {
        for (kind, relative) in [
            ("claude", format!("project/{ID}.jsonl")),
            ("claude-codex", format!("project/{ID}.jsonl")),
            ("codex", format!("2026/01/02/rollout-2026-01-02T03-04-05-{ID}.jsonl")),
            ("grok", format!("group/{ID}/updates.jsonl")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let expected = file(dir.path(), &relative);
            let dirs = [dir.path().to_path_buf()];
            assert_eq!(search(&dirs, kind, ID), Ok(expected), "{kind}");
            assert_eq!(search(&dirs, kind, "another"), Err(RecordMiss::NotFound), "{kind}");
        }
    }

    #[test]
    fn a_compressed_rollout_counts_under_its_plain_name() {
        let dir = tempfile::tempdir().unwrap();
        let name = format!("rollout-2026-01-02T03-04-05-{ID}.jsonl");
        let compressed = file(dir.path(), &format!("sessions/2026/01/02/{name}.zst"));
        let dirs = [dir.path().join("sessions"), dir.path().join("archived_sessions")];
        assert_eq!(search(&dirs, "codex", ID), Ok(compressed));
        let plain = file(dir.path(), &format!("archived_sessions/{name}"));
        assert_eq!(search(&dirs, "codex", ID), Ok(plain));
        file(dir.path(), &format!("sessions/2026/01/02/rollout-time-{ID}.jsonl.zst.tmp"));
        assert!(search(&dirs, "codex", ID).is_ok());
    }

    #[test]
    fn two_records_of_one_id_are_not_guessed_between() {
        for (kind, one, two) in [
            ("claude", format!("a/{ID}.jsonl"), format!("b/{ID}.jsonl")),
            ("codex", format!("2026/01/02/rollout-first-{ID}.jsonl"), format!("2026/01/03/rollout-second-{ID}.jsonl")),
            ("grok", format!("a/{ID}/updates.jsonl"), format!("b/{ID}/updates.jsonl")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            file(dir.path(), &one);
            file(dir.path(), &two);
            assert_eq!(search(&[dir.path().to_path_buf()], kind, ID), Err(RecordMiss::Ambiguous), "{kind}");
        }
    }

    #[test]
    fn a_canonicalized_folder_is_searched() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let expected = file(&root, &format!("2026/01/02/rollout-2026-01-02T03-04-05-{ID}.jsonl"));
        assert_eq!(search(&[root], "codex", ID), Ok(dunce::simplified(&expected).to_path_buf()));
    }

    #[test]
    fn an_account_with_its_own_home_is_searched_there_until_it_is_removed() {
        for (kind, account, relative) in [
            ("codex", "codex-A", format!("2026/01/02/rollout-2026-01-02T03-04-05-{ID}.jsonl")),
            ("grok", "grok-A", format!("group/{ID}/updates.jsonl")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path();
            let sessions = base.join("cli_account_homes").join(kind).join(account).join("sessions");
            fs::create_dir_all(&sessions).unwrap();
            let expected = file(&sessions.canonicalize().unwrap(), &relative);
            let registry = serde_json::json!({"profiles": [
                {"id": account, "provider": kind, "label": "test", "identity_key": "test", "captured_at": "x"}
            ]});
            fs::write(base.join("cli_accounts.json"), registry.to_string()).unwrap();
            let found = find_at(Some(base), kind, Some(account), ID);
            assert_eq!(found, Ok(dunce::simplified(&expected).to_path_buf()), "{kind}");
            fs::write(base.join("cli_accounts.json"), "{}").unwrap();
            assert_eq!(find_at(Some(base), kind, Some(account), ID), Err(RecordMiss::AccountMissing), "{kind}");
        }
    }

    #[test]
    fn an_id_is_never_read_as_a_path_or_a_pattern() {
        let dir = tempfile::tempdir().unwrap();
        file(dir.path(), "project/talk.jsonl");
        let dirs = [dir.path().to_path_buf()];
        for id in ["", "*", "../project/talk", "ta?k"] {
            assert_eq!(search(&dirs, "claude", id), Err(RecordMiss::NotFound), "{id}");
        }
        assert_eq!(find_record("gemini", None, "talk"), Err(RecordMiss::NotFound));
    }
}
