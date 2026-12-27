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
    let folder = Path::new(&saved.backup_path).parent().unwrap();
    assert!(folder.starts_with(crate::test_profile::runtime_dir().unwrap()));
    assert_eq!(backups(folder).len(), 1);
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
    assert_eq!(backups(folder).len(), 2);
    assert!(backups(dir.path()).is_empty());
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
    let folder = Path::new(&first.backup_path).parent().unwrap();
    assert_eq!(backups(folder).len(), 1);
    assert!(backups(dir.path()).is_empty());
    assert_eq!(read().source_revision, first.source_revision);
    let next = save_html(&path, "next", draft(first.source_revision, None)).unwrap();
    assert_eq!(std::fs::read_to_string(next.backup_path).unwrap(), "first");
}

#[cfg(windows)]
#[test]
fn a_draft_from_another_share_is_not_written_even_after_a_confirmed_overwrite() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("report.html");
    std::fs::write(&path, "theirs").unwrap();
    let source = read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    assert_eq!(source.source_identity, identity.to_string_lossy());
    // What a confirmed overwrite sends: neither the time nor the revision.
    let overwrite = |opened: &str| SaveOptions {
        expected_source_identity: Some(opened.to_owned()),
        ..Default::default()
    };
    let refused = save_html(&path, "mine", overwrite(r"\\server\docs\report.html"));
    assert!(refused.err().unwrap().contains("割り当て先"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");
    assert!(!backup_dir(&identity).unwrap().exists());

    save_html(&path, "mine", overwrite(&source.source_identity)).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine");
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
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    assert!(!backup_dir(&identity).unwrap().exists());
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
    let folder = backup_dir(&path).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let existing = folder.join(format!("{base}-1"));
    std::fs::write(&existing, "keep").unwrap();
    // Exercise exclusive creation independently of the in-process save lock.
    let start = Barrier::new(2);
    let write = |bytes: &[u8]| {
        start.wait();
        write_backup(&path, bytes, "20261215-120000").unwrap().0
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
        backups(&folder),
        [
            existing,
            folder.join(format!("{base}-2")),
            folder.join(format!("{base}-3"))
        ]
    );
    assert!(backups(dir.path()).is_empty());
}

#[test]
fn only_the_latest_twenty_backups_are_kept_per_document() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::unit_test_dirs::fixture_home(&dir);
    let path = dir.path().join("report.html");
    let other = dir.path().join("elsewhere").join("report.html");
    std::fs::create_dir(other.parent().unwrap()).unwrap();
    std::fs::write(&path, "first").unwrap();
    std::fs::write(&other, "unrelated").unwrap();
    let unrelated = save_html(&other, "changed", SaveOptions::default()).unwrap();
    let first = save_html(&path, "second", SaveOptions::default()).unwrap();
    let folder = Path::new(&first.backup_path).parent().unwrap();
    let root = crate::test_profile::runtime_dir().unwrap().join("artifact-backups");
    assert!(root.starts_with(dir.path()));
    assert!(folder.starts_with(&root));
    assert!(!Path::new(&unrelated.backup_path).starts_with(folder));
    let keep = folder.join("report.html.bak-manual");
    std::fs::write(&keep, "keep").unwrap();

    // Cross the 9/10 boundary and reuse the same clock value after pruning.
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    let mut versions = Vec::new();
    for n in 0..25u8 {
        let (version, outdated) = write_backup(&identity, &[n], "20261215-120000").unwrap();
        remove_backups(outdated);
        versions.push(version);
    }
    assert_eq!(folder.read_dir().unwrap().count(), 21);
    assert!(!Path::new(&first.backup_path).exists());
    assert!(versions[..5].iter().all(|path| !path.exists()));
    for (n, version) in versions.iter().enumerate().skip(5) {
        assert_eq!(std::fs::read(version).unwrap(), [n as u8]);
    }
    assert_eq!(std::fs::read_to_string(keep).unwrap(), "keep");
    assert_eq!(std::fs::read_to_string(unrelated.backup_path).unwrap(), "unrelated");
    assert!(backups(dir.path()).is_empty());
    assert!(backups(other.parent().unwrap()).is_empty());
}

// Unix normally permits unlinking an open or read-only file.
thread_local! {
    static DENY_NEXT_REMOVAL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(super) fn remove_old_backup(path: PathBuf) -> io::Result<()> {
    if DENY_NEXT_REMOVAL.with(|flag| flag.replace(false)) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    std::fs::remove_file(path)
}

#[test]
fn a_locked_backup_does_not_block_saving_and_is_pruned_on_the_next_save() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::unit_test_dirs::fixture_home(&dir);
    let path = dir.path().join("report.html");
    std::fs::write(&path, "before").unwrap();
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    let folder = backup_dir(&identity).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let old = |index: usize| folder.join(format!("report.html.bak-20261215-120000-{index}"));
    for index in 1..=BACKUP_LIMIT {
        std::fs::write(old(index), "old").unwrap();
    }

    DENY_NEXT_REMOVAL.with(|flag| flag.set(true));
    let saved = save_html(&path, "after", SaveOptions::default()).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "after");
    assert_eq!(std::fs::read_to_string(saved.backup_path).unwrap(), "before");
    assert!(old(1).exists());
    assert_eq!(backups(&folder).len(), BACKUP_LIMIT + 1);

    let next = save_html(&path, "again", SaveOptions::default()).unwrap();
    assert_eq!(std::fs::read_to_string(next.backup_path).unwrap(), "after");
    assert!(!old(1).exists());
    assert!(old(3).exists());
    assert_eq!(backups(&folder).len(), BACKUP_LIMIT);
}

#[cfg(windows)]
fn block_replacement(path: &Path) -> File {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(path).unwrap()
}

#[cfg(unix)]
fn block_replacement(path: &Path) -> impl Drop {
    use std::os::unix::fs::PermissionsExt;
    struct Writable(PathBuf);
    impl Writable {
        fn mode(&self, mode: u32) {
            std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(mode)).unwrap();
        }
    }
    impl Drop for Writable {
        fn drop(&mut self) {
            self.mode(0o755);
        }
    }
    let folder = Writable(path.parent().unwrap().to_path_buf());
    folder.mode(0o555);
    folder
}

#[test]
fn failed_saves_keep_every_older_backup() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::unit_test_dirs::fixture_home(&dir);
    let docs = dir.path().join("docs");
    std::fs::create_dir(&docs).unwrap();
    let path = docs.join("report.html");
    std::fs::write(&path, "before").unwrap();
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    let folder = backup_dir(&identity).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let old = |index: usize| folder.join(format!("report.html.bak-20261215-120000-{index}"));
    for index in 1..=BACKUP_LIMIT {
        std::fs::write(old(index), format!("old {index}")).unwrap();
    }

    let blocked = block_replacement(&path);
    for _ in 0..3 {
        assert!(save_html(&path, "after", SaveOptions::default()).is_err());
    }
    drop(blocked);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "before");
    assert!((1..=BACKUP_LIMIT).all(|index| old(index).exists()));
    assert_eq!(backups(&folder).len(), BACKUP_LIMIT + 1);

    // The successful save takes over the copy left by the failures.
    let saved = save_html(&path, "after", SaveOptions::default()).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "after");
    assert_eq!(std::fs::read_to_string(saved.backup_path).unwrap(), "before");
    assert!(!old(1).exists() && old(2).exists());
    assert_eq!(backups(&folder).len(), BACKUP_LIMIT);
}

#[test]
fn backup_failure_leaves_the_document_and_revision_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::unit_test_dirs::fixture_home(&dir);
    let path = dir.path().join("report.html");
    std::fs::write(&path, "original").unwrap();
    let runtime = crate::test_profile::runtime_dir().unwrap();
    std::fs::create_dir_all(&runtime).unwrap();
    std::fs::write(runtime.join("artifact-backups"), "not a directory").unwrap();
    let identity = save_identity(dunce::canonicalize(&path).unwrap());
    let revision = observed_revision(&identity);
    assert!(save_html(&path, "new", SaveOptions::default()).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
    assert_eq!(observed_revision(&identity), revision);
    assert!(backups(dir.path()).is_empty());
}

#[cfg(windows)]
#[test]
fn saving_on_one_unc_server_does_not_advance_another_servers_revision() {
    let a = save_identity(PathBuf::from(r"\\server-a\docs\report.html"));
    let b = save_identity(PathBuf::from(r"\\server-b\docs\report.html"));

    // Model two open drafts and a save on A without touching either server.
    let revision_a = observed_revision(&a);
    let revision_b = observed_revision(&b);
    save_gate(a.clone()).lock().unwrap().revision += 1;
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
