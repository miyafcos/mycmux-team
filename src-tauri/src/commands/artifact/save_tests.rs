use super::*;
use std::sync::Barrier;
use std::thread;

fn save_html(
    path: &Path,
    text: &str,
    options: SaveOptions,
) -> Result<SaveEditableArtifactResult, String> {
    save_editable_artifact_inner(
        path.to_string_lossy().into_owned(),
        "html".into(),
        text.into(),
        options,
    )
}

fn backups(dir: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<_> = dir
        .read_dir()
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .contains(".bak-")
        })
        .collect();
    paths.sort();
    paths
}

#[test]
fn simultaneous_drafts_require_confirmation_and_keep_the_first_save() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    let via = dir.path().join("via");
    std::fs::create_dir(&via).unwrap();
    let alias = via.join("../report.html");
    std::fs::write(&path, "before").unwrap();
    let source = read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
    let start = Barrier::new(2);
    let save = |target: &Path, content: &str| {
        start.wait();
        save_html(
            target,
            content,
            SaveOptions {
                expected_source_revision: Some(source.source_revision),
                expected_mtime_ms: source.source_mtime_ms,
                ..Default::default()
            },
        )
    };
    let (a, b) = thread::scope(|scope| {
        let a = scope.spawn(|| save(&path, "A"));
        let b = save(&alias, "B");
        (a.join().unwrap(), b)
    });
    let (first, saved, second, error) = match (a, b) {
        (Ok(saved), Err(error)) => ("A", saved, "B", error),
        (Err(error), Ok(saved)) => ("B", saved, "A", error),
        (Ok(_), Ok(_)) => panic!("both drafts overwrote the same version"),
        (Err(a), Err(b)) => panic!("neither draft saved: {a}, {b}"),
    };
    assert_eq!(error, "原本が変わった");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), first);
    assert_eq!(backups(dir.path()).len(), 1);
    assert_eq!(
        std::fs::read_to_string(&saved.backup_path).unwrap(),
        "before"
    );

    // Only an explicit overwrite drops both expectations.
    let confirmed = save_html(&alias, second, SaveOptions::default()).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), second);
    assert_eq!(
        std::fs::read_to_string(&confirmed.backup_path).unwrap(),
        first
    );
    assert_eq!(
        std::fs::read_to_string(&saved.backup_path).unwrap(),
        "before"
    );
    assert_eq!(backups(dir.path()).len(), 2);
}

#[test]
fn stale_drafts_conflict_even_with_an_identical_or_missing_mtime() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    std::fs::write(&path, "before").unwrap();
    let read = || read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
    let initial = read();
    let mtime = path.metadata().unwrap().modified().unwrap();
    let draft = |revision, time| SaveOptions {
        expected_source_revision: Some(revision),
        expected_mtime_ms: time,
        ..Default::default()
    };
    let first = save_html(&path, "first", draft(initial.source_revision, None)).unwrap();

    // Model a coarse clock without sleeping or relying on the speed of a save.
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    assert_eq!(file_mtime_ms(&path), initial.source_mtime_ms);
    for time in [initial.source_mtime_ms, None] {
        let attempt = save_html(&path, "stale", draft(initial.source_revision, time));
        assert_eq!(attempt.err().as_deref(), Some("原本が変わった"));
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "first");
    assert_eq!(backups(dir.path()).len(), 1);
    assert_eq!(read().source_revision, first.source_revision);
    let next = save_html(&path, "next", draft(first.source_revision, None)).unwrap();
    assert_eq!(std::fs::read_to_string(next.backup_path).unwrap(), "first");
}

#[test]
fn an_external_change_is_still_detected_with_the_current_revision() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    std::fs::write(&path, "before").unwrap();
    let source = read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
    std::fs::write(&path, "external").unwrap();
    let changed = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(changed)
        .unwrap();
    let result = save_html(
        &path,
        "mine",
        SaveOptions {
            expected_mtime_ms: source.source_mtime_ms,
            expected_source_revision: Some(source.source_revision),
            ..Default::default()
        },
    );
    assert_eq!(result.err().as_deref(), Some("原本が変わった"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "external");
    assert!(backups(dir.path()).is_empty());
}

#[test]
fn simultaneous_confirmed_saves_keep_every_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    std::fs::write(&path, "before").unwrap();
    let start = Barrier::new(2);
    let save = |text| {
        start.wait();
        save_html(&path, text, SaveOptions::default()).unwrap()
    };
    let (a, b) = thread::scope(|scope| {
        let a = scope.spawn(|| save("A"));
        let b = save("B");
        (a.join().unwrap(), b)
    });
    assert_ne!(a.backup_path, b.backup_path);
    let mut versions = [path, a.backup_path.into(), b.backup_path.into()]
        .map(|p| std::fs::read_to_string(p).unwrap());
    versions.sort();
    assert_eq!(versions, ["A", "B", "before"]);
}

#[test]
fn same_second_backups_claim_new_names_without_touching_existing_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    let base = "report.html.bak-20261215-120000";
    let existing = dir.path().join(base);
    std::fs::write(&existing, "keep").unwrap();
    // Exercise exclusive creation independently of the in-process save lock.
    let start = Barrier::new(2);
    let write = |bytes: &[u8]| {
        start.wait();
        write_backup(&path, bytes, "20261215-120000").unwrap()
    };
    let (a, b) = thread::scope(|scope| {
        let a = scope.spawn(|| write(b"original A"));
        let b = write(b"original B");
        (a.join().unwrap(), b)
    });
    assert_ne!(a, b);
    assert_eq!(std::fs::read_to_string(&existing).unwrap(), "keep");
    assert_eq!(std::fs::read_to_string(a).unwrap(), "original A");
    assert_eq!(std::fs::read_to_string(b).unwrap(), "original B");
    assert_eq!(
        backups(dir.path()),
        [
            existing,
            dir.path().join(format!("{base}-2")),
            dir.path().join(format!("{base}-3"))
        ]
    );
}

#[cfg(windows)]
#[test]
fn saving_on_one_unc_server_does_not_advance_another_servers_revision() {
    let a = save_identity(PathBuf::from(r"\\server-a\docs\report.html"));
    let b = save_identity(PathBuf::from(r"\\server-b\docs\report.html"));

    // Model two open drafts and a save on A without touching either server.
    let revision_a = observed_revision(&a);
    let revision_b = observed_revision(&b);
    *save_gate(a.clone()).lock().unwrap() += 1;
    assert_eq!(observed_revision(&a), revision_a + 1);
    assert_eq!(observed_revision(&b), revision_b);
}

#[cfg(windows)]
#[test]
fn unc_save_identity_normalizes_the_prefix_but_keeps_the_server_and_share() {
    let path = save_identity(PathBuf::from(r"\\server-a\docs\report.html"));
    let same = save_identity(PathBuf::from(r"\\?\UNC\SERVER-A\Docs\report.html"));
    let other_server = save_identity(PathBuf::from(r"\\?\UNC\server-b\docs\report.html"));
    let other_share = save_identity(PathBuf::from(r"\\server-a\archive\report.html"));
    assert_eq!(path, same);
    assert_ne!(path, other_server);
    assert_ne!(path, other_share);
}

#[cfg(windows)]
#[test]
fn wsl_host_aliases_share_an_identity_but_linux_file_names_keep_their_case() {
    let a = save_identity(PathBuf::from(r"\\?\UNC\wsl$\Ubuntu\home\report.html"));
    let b = save_identity(PathBuf::from(r"\\WSL.Localhost\Ubuntu\home\report.html"));
    let other = save_identity(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\Report.html"));
    let remote = save_identity(PathBuf::from(
        r"\\wsl.localhost.example\Ubuntu\home\report.html",
    ));
    assert_eq!(a, b);
    assert_ne!(a, other);
    assert_ne!(a, remote);
}

#[cfg(windows)]
#[test]
fn the_source_lock_still_covers_replacement_but_not_a_different_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    let other = dir.path().join("other.html");
    std::fs::write(&path, "before").unwrap();
    std::fs::write(&other, "unrelated").unwrap();
    let canonical = dunce::canonicalize(&path).unwrap();
    let same = save_gate(canonical.clone());
    let different = save_gate(dunce::canonicalize(&other).unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    crate::util::atomic_write::fixture_io::watch_temp(&canonical, move |_| {
        assert!(matches!(
            same.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        ));
        assert!(different.try_lock().is_ok());
        tx.send(()).unwrap();
    });
    save_html(&path, "after", SaveOptions::default()).unwrap();
    rx.try_recv().expect("replacement hook was not reached");
}
