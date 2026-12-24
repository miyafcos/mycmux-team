//! Keep a native Claude session out of the terminal launchers' unclaimed-log
//! search. A tracker can still be polling when the child exits, so there is no
//! release on stop. Resume refreshes the same claim, or recreates it after
//! startup retention has moved an old one.
use super::trial::{check_runtime, is_link, no_follow, open_record};
use crate::util::atomic_write::DiskStamp;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::time::SystemTime;
use uuid::Uuid;

const CONFLICT: &str = "trial_claude_claim_conflict";
const UNAVAILABLE: &str = "trial_claude_claim_unavailable";

#[cfg(test)]
pub(super) fn publish(runtime: &Path, tab: Uuid, session: Uuid) -> Result<(), &'static str> {
    publish_as(runtime, "claude", tab, session)
}

/// Called before spawning either a fresh child or its replacement. A mismatch
/// belongs to another session and must not be overwritten, even on a race.
/// `kind` names whose terminal logs hold the session (`claude` or `claude-codex`).
pub(super) fn publish_as(runtime: &Path, kind: &str, tab: Uuid, session: Uuid) -> Result<(), &'static str> {
    check_runtime(runtime).map_err(|_| UNAVAILABLE)?;
    let dir = runtime.join("pane-sessions");
    if let Err(e) = fs::create_dir(&dir) {
        if e.kind() != ErrorKind::AlreadyExists {
            return Err(UNAVAILABLE);
        }
    }
    let folders = || check_runtime(runtime).and_then(|()| check_runtime(&dir)).map_err(|_| UNAVAILABLE);
    folders()?;
    let path = dir.join(format!("wire-{tab}.txt"));
    let text = format!("{kind}:{session}\n");
    let expected = text.as_bytes();
    let file = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => {
            let file = no_follow(OpenOptions::new().read(true).write(true)).open(&path).map_err(|_| UNAVAILABLE)?;
            let stamp = owner(&file, expected)?;
            folders()?;
            verify(&path, expected, stamp)?;
            // Change only the checked file's mtime. Do not truncate or replace
            // it and leave a gap for an already running terminal tracker.
            file.set_modified(SystemTime::now()).map_err(|_| UNAVAILABLE)?;
            file
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| UNAVAILABLE)?;
            temp.write_all(expected).map_err(|_| UNAVAILABLE)?;
            temp.as_file().sync_all().map_err(|_| UNAVAILABLE)?;
            folders()?;
            let file = temp.persist_noclobber(&path).map_err(|_| UNAVAILABLE)?;
            #[cfg(unix)]
            File::open(&dir).and_then(|d| d.sync_all()).map_err(|_| UNAVAILABLE)?;
            file
        }
        _ => return Err(UNAVAILABLE),
    };
    file.sync_all().map_err(|_| UNAVAILABLE)?;
    let stamp = DiskStamp::read(&file).map_err(|_| UNAVAILABLE)?;
    folders()?;
    verify(&path, expected, stamp)
}

/// DiskStamp checks the open handle's link count and physical identity. Limit
/// reads even if the name is replaced by an unexpectedly large file.
fn owner(file: &File, expected: &[u8]) -> Result<DiskStamp, &'static str> {
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_file() || is_link(&meta) {
        return Err(UNAVAILABLE);
    }
    let stamp = DiskStamp::read(file).map_err(|_| UNAVAILABLE)?;
    let mut bytes = Vec::new();
    file.take(expected.len() as u64 + 1).read_to_end(&mut bytes).map_err(|_| UNAVAILABLE)?;
    if bytes != expected {
        return Err(CONFLICT);
    }
    Ok(stamp)
}

fn verify(path: &Path, expected: &[u8], stamp: DiskStamp) -> Result<(), &'static str> {
    let file = open_record(path).map_err(|_| UNAVAILABLE)?;
    if owner(&file, expected)? != stamp {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn claim(runtime: &Path, tab: Uuid) -> std::path::PathBuf {
        runtime.join("pane-sessions").join(format!("wire-{tab}.txt"))
    }

    fn age(path: &Path) -> SystemTime {
        let old = SystemTime::now() - Duration::from_secs(31 * 86_400);
        File::options().write(true).open(path).unwrap().set_modified(old).unwrap();
        fs::metadata(path).unwrap().modified().unwrap()
    }

    #[test]
    fn a_stopped_child_leaves_its_id_claimed_but_not_attached_to_a_terminal_tab() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        publish(dir.path(), tab, session).unwrap();
        let path = claim(dir.path(), tab);
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("claude:{session}\n"));
        // A terminal using even the same tab UUID must not import a wire claim
        // through the legacy pty-...-<tab> migration.
        let mappings = crate::commands::session_mapping::read_session_mapping_files_for_ids(
            path.parent().unwrap(),
            [tab.to_string()],
        );
        assert!(mappings.is_empty());
        assert!(path.is_file());
    }

    #[test]
    fn an_explicit_terminal_resume_can_still_map_the_claimed_id_from_argv() {
        use crate::commands::session_mapping::{read_session_mapping_files_for_ids, write_session_mapping_file_to_dir};
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        publish(dir.path(), tab, session).unwrap();
        let path = claim(dir.path(), tab);
        let mappings = path.parent().unwrap();
        let pane = Uuid::new_v4().to_string();
        let args = ["claude".to_string(), "--resume".to_string(), session.to_string()];
        let exact = crate::pty::monitor::session_id_from_args(&args, false).unwrap();
        assert_eq!(exact, session.to_string());
        write_session_mapping_file_to_dir(mappings, &pane, "claude", &exact).unwrap();
        let found = read_session_mapping_files_for_ids(mappings, [&pane]);
        assert_eq!(found[&pane].session_id, exact);
        assert_eq!(fs::read_to_string(path).unwrap(), format!("claude:{session}\n"));
    }

    #[test]
    fn resume_refreshes_the_retained_claim_and_republishes_after_retention() {
        let runtime = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        let path = claim(runtime.path(), tab);
        publish(runtime.path(), tab, session).unwrap();
        let old = age(&path);
        // The claim also survives loss of all process state.
        publish(runtime.path(), tab, session).unwrap();
        assert!(fs::metadata(&path).unwrap().modified().unwrap() > old);
        let saved = runtime.path().join("retired");
        age(&path);
        fs::rename(&path, &saved).unwrap();
        publish(runtime.path(), tab, session).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("claude:{session}\n"));
        assert_eq!(fs::read(saved).unwrap(), fs::read(path).unwrap());
    }

    #[test]
    fn a_foreign_or_malformed_claim_is_never_replaced_or_refreshed() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        let path = claim(dir.path(), tab);
        fs::create_dir(path.parent().unwrap()).unwrap();
        for text in [
            format!("claude:{}\n", Uuid::new_v4()),
            format!("codex:{session}\n"),
            format!("claude:{session}\nclaude:{session}\n"),
            "x".repeat(4096),
        ] {
            fs::write(&path, &text).unwrap();
            let old = age(&path);
            assert_eq!(publish(dir.path(), tab, session), Err(CONFLICT));
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
            assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), old);
        }
    }

    #[test]
    fn a_hard_link_even_with_matching_text_is_not_our_claim() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        let path = claim(dir.path(), tab);
        let other = dir.path().join("other");
        fs::create_dir(path.parent().unwrap()).unwrap();
        fs::write(&other, format!("claude:{session}\n")).unwrap();
        fs::hard_link(&other, path).unwrap();
        let old = age(&other);
        assert_eq!(publish(dir.path(), tab, session), Err(UNAVAILABLE));
        assert_eq!(fs::metadata(other).unwrap().modified().unwrap(), old);
    }

    #[test]
    fn a_linked_mapping_directory_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let other = dir.path().join("other");
        fs::create_dir(&other).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, dir.path().join("pane-sessions")).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J", "pane-sessions", "other"])
            .current_dir(dir.path())
            .output()
            .unwrap()
            .status
            .success());
        assert_eq!(publish(dir.path(), Uuid::new_v4(), Uuid::new_v4()), Err(UNAVAILABLE));
        assert_eq!(fs::read_dir(other).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_in_place_of_the_claim_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        let path = claim(dir.path(), tab);
        fs::create_dir(path.parent().unwrap()).unwrap();
        let other = dir.path().join("other");
        fs::write(&other, format!("claude:{session}\n")).unwrap();
        let old = age(&other);
        std::os::unix::fs::symlink(&other, path).unwrap();
        assert_eq!(publish(dir.path(), tab, session), Err(UNAVAILABLE));
        assert_eq!(fs::metadata(other).unwrap().modified().unwrap(), old);
    }

    #[test]
    fn readback_refuses_a_substitute_with_the_same_contents_and_timestamp() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, session) = (Uuid::new_v4(), Uuid::new_v4());
        let path = claim(dir.path(), tab);
        publish(dir.path(), tab, session).unwrap();
        let file = File::open(&path).unwrap();
        let stamp = DiskStamp::read(&file).unwrap();
        let time = file.metadata().unwrap().modified().unwrap();
        drop(file);
        fs::rename(&path, dir.path().join("previous")).unwrap();
        let expected = format!("claude:{session}\n");
        fs::write(&path, &expected).unwrap();
        File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
        assert_eq!(verify(&path, expected.as_bytes(), stamp), Err(UNAVAILABLE));
    }

    #[test]
    fn concurrent_claimants_cannot_both_install_different_ids() {
        let dir = tempfile::tempdir().unwrap();
        let (tab, a, b) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(|| publish(dir.path(), tab, a));
            let second = publish(dir.path(), tab, b);
            (first.join().unwrap(), second)
        });
        assert_ne!(first.is_ok(), second.is_ok());
        let winner = if first.is_ok() { a } else { b };
        assert_eq!(fs::read_to_string(claim(dir.path(), tab)).unwrap(), format!("claude:{winner}\n"));
    }
}
