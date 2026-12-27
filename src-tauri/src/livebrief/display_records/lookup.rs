//! Directory listings for one already verified conversation. Store only exact
//! matches and directory stamps, never other sessions' records or their text.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

const FULL_SCAN: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Lookup {
    scanned: Option<Instant>,
    checked: Option<Instant>,
    dirs: HashMap<PathBuf, SystemTime>,
    hits: HashSet<PathBuf>,
    failed: bool,
    #[cfg(test)]
    pub(super) opened: usize,
    #[cfg(windows)]
    changes: Option<Vec<names::Signal>>,
}

impl Lookup {
    pub(super) fn recent(&self, now: Instant) -> bool {
        self.checked
            .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(60))
    }

    fn list(&mut self, dir: &Path) -> std::io::Result<std::fs::ReadDir> {
        #[cfg(test)]
        {
            self.opened += 1;
        }
        std::fs::read_dir(dir)
    }

    // The cache key includes the roots, provider and exact session ID. Claude
    // stores transcripts directly in project folders, never in subagent trees.
    pub(super) fn search_projects(
        &mut self,
        roots: &[PathBuf],
        preferred: Option<&Path>,
        now: Instant,
        filename: &str,
        allowed: impl Fn(&Path) -> bool,
    ) -> Result<PathBuf, String> {
        self.checked = Some(now);
        // Cache only a complete miss. A preferred arrival must still pass the
        // duplicate check, even when the previous sweep was just a second ago.
        if self
            .scanned
            .is_some_and(|at| now.saturating_duration_since(at) < FULL_SCAN)
            && !preferred.is_some_and(|p| allowed(p) && p.is_file())
        {
            return Err("recordMissing".into());
        }
        self.scanned = None;
        let mut hit = None;
        let name = std::ffi::OsStr::new(filename);
        for root in roots.iter().filter(|root| allowed(root)) {
            for entry in self.list(root).map_err(|_| "recordMissing")? {
                let entry = entry.map_err(|_| "recordMissing")?;
                let kind = entry.file_type().map_err(|_| "recordMissing")?;
                let path = if kind.is_dir() {
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        // Directory listings already carry the reparse flag.
                        if entry
                            .metadata()
                            .map_err(|_| "recordMissing")?
                            .file_attributes()
                            & 0x400
                            != 0
                        {
                            continue;
                        }
                    }
                    let project = entry.path();
                    let path = project.join(name);
                    // A miss needs one exact metadata probe, no parent walk or
                    // directory enumeration. Never read a neighbouring record.
                    match path.symlink_metadata() {
                        Ok(meta) if !meta.is_file() => continue,
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(_) => return Err("recordMissing".into()),
                    }
                    if !allowed(&path) {
                        continue;
                    }
                    // The filesystem may fold case or accept a short alias.
                    // Verify the actual directory entry before accepting it.
                    let mut exact = false;
                    for file in self.list(&project).map_err(|_| "recordMissing")? {
                        let file = file.map_err(|_| "recordMissing")?;
                        if file.file_name() == name {
                            exact = file.file_type().map_err(|_| "recordMissing")?.is_file();
                            break;
                        }
                    }
                    if !exact {
                        continue;
                    }
                    path
                } else if kind.is_file() && entry.file_name() == name && allowed(&entry.path()) {
                    entry.path()
                } else {
                    continue;
                };
                if hit.as_ref().is_some_and(|other| other != &path) {
                    return Err("ambiguousSource".into());
                }
                hit = Some(path);
            }
        }
        if let Some(path) = hit {
            return Ok(path);
        }
        self.scanned = Some(now);
        Err("recordMissing".into())
    }

    pub(super) fn search(
        &mut self,
        roots: &[PathBuf],
        preferred: Option<&Path>,
        now: Instant,
        allowed: impl Fn(&Path) -> bool,
        matches: impl Fn(&str) -> bool,
    ) -> Result<PathBuf, String> {
        // A direct hit still needs the duplicate check. Probe only the exact
        // filename below the authorised root, even while a miss is cached.
        let direct = preferred.filter(|p| allowed(p) && p.is_file());
        let full = self
            .scanned
            .is_none_or(|at| now.saturating_duration_since(at) >= FULL_SCAN);
        if !full && self.failed {
            return Err("recordMissing".into());
        }
        if !full
            && direct.is_none()
            && self.hits.is_empty()
            && self
                .checked
                .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(2))
        {
            return Err("recordMissing".into());
        }
        self.checked = Some(now);
        #[cfg(windows)]
        {
            // Watch names, never contents. A quiet miss costs just the exact
            // probe and a nonblocking poll, even on a large projects tree.
            if direct.is_none()
                && !self.failed
                && self.hits.is_empty()
                && self.changes.as_ref().is_some_and(|signals| {
                    signals.len() == roots.len() && signals.iter().all(names::Signal::quiet)
                })
                && self
                    .scanned
                    .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(60))
            {
                return Err("recordMissing".into());
            }
            // Arm before refreshing so an arrival during the scan isn't lost.
            // Missing roots or unsupported filesystems use the stamp check.
            self.changes = if direct.is_none() && !roots.is_empty() {
                roots
                    .iter()
                    .map(|root| {
                        if allowed(root) {
                            names::Signal::watch(root)
                        } else {
                            None
                        }
                    })
                    .collect()
            } else {
                None
            };
        }
        if full {
            self.scanned = Some(now);
            self.dirs.clear();
            self.hits.clear();
        }
        self.failed = true;
        self.refresh(roots, direct, &allowed, &matches)
            .map_err(|_| "recordMissing")?;
        self.failed = false;
        #[cfg(windows)]
        // NTFS subtree notifications do not cover a junction's target drive.
        if !self.hits.is_empty() || self.dirs.keys().any(|dir| super::linked(dir)) {
            self.changes = None;
        }
        if self.hits.len() > 1 {
            return Err("ambiguousSource".into());
        }
        self.hits
            .iter()
            .next()
            .filter(|p| p.is_file() && allowed(p))
            .cloned()
            .ok_or("recordMissing".into())
    }

    fn refresh(
        &mut self,
        roots: &[PathBuf],
        direct: Option<&Path>,
        allowed: &impl Fn(&Path) -> bool,
        matches: &impl Fn(&str) -> bool,
    ) -> std::io::Result<()> {
        // The parent listing on NTFS may still expose the old stamp after
        // a file has been created. Check changed folders by their own handles.
        let mut pending = Vec::new();
        let mut gone = Vec::new();
        for (dir, stamp) in &self.dirs {
            match dir.symlink_metadata() {
                // A resumed file changes the target's stamp, not the junction's.
                Ok(meta) if super::is_link(&meta) => {
                    if !allowed(dir) {
                        gone.push(dir.clone());
                    } else if dir.metadata()?.modified()? != *stamp {
                        pending.push(dir.clone());
                    }
                }
                Ok(meta) if meta.modified()? != *stamp => pending.push(dir.clone()),
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => gone.push(dir.clone()),
                Err(e) => return Err(e),
            }
        }
        for dir in gone {
            self.dirs.remove(&dir);
        }
        for root in roots {
            if !self.dirs.contains_key(root) && allowed(root) && root.is_dir() {
                pending.push(root.clone());
            }
        }
        if let Some(parent) = direct.and_then(Path::parent) {
            pending.push(parent.to_owned());
        }
        let mut listed = HashSet::new();
        while let Some(dir) = pending.pop() {
            if !listed.insert(dir.clone()) || !allowed(&dir) {
                continue;
            }
            self.hits.retain(|p| p.parent() != Some(dir.as_path()));
            self.dirs.insert(dir.clone(), dir.metadata()?.modified()?);
            for entry in self.list(&dir)? {
                let entry = entry?;
                let kind = entry.file_type()?;
                if kind.is_dir() || kind.is_symlink() {
                    let path = entry.path();
                    if kind.is_symlink() && !(allowed(&path) && path.is_dir()) {
                        continue;
                    }
                    if !self.dirs.contains_key(&path) {
                        pending.push(path);
                    }
                } else if kind.is_file() && matches(&entry.file_name().to_string_lossy()) {
                    let path = entry.path();
                    if allowed(&path) {
                        self.hits.insert(path);
                    }
                }
            }
        }
        self.hits.retain(|p| allowed(p) && p.is_file());
        Ok(())
    }
}

#[cfg(windows)]
mod names {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    #[link(name = "kernel32")]
    extern "system" {
        fn FindFirstChangeNotificationW(path: *const u16, subtree: i32, filter: u32) -> isize;
        fn WaitForSingleObject(handle: isize, timeout: u32) -> u32;
        fn FindCloseChangeNotification(handle: isize) -> i32;
    }

    pub(super) struct Signal(isize);

    impl Signal {
        pub(super) fn watch(root: &Path) -> Option<Self> {
            const FILE_AND_DIRECTORY_NAMES: u32 = 0x1 | 0x2;
            let wide: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: the NUL-terminated buffer lives through the call. Only
            // a successful result is owned and closed, exactly once, by Drop.
            let handle =
                unsafe { FindFirstChangeNotificationW(wide.as_ptr(), 1, FILE_AND_DIRECTORY_NAMES) };
            if handle == -1 || handle == 0 {
                None
            } else {
                Some(Self(handle))
            }
        }

        pub(super) fn quiet(&self) -> bool {
            const WAIT_TIMEOUT: u32 = 258;
            // SAFETY: the borrowed notification remains open for the entire poll.
            unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
        }
    }

    impl Drop for Signal {
        fn drop(&mut self) {
            // SAFETY: this is the sole owner of the change notification.
            unsafe {
                FindCloseChangeNotification(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_record_in_a_different_existing_folder_is_detected_between_scans() {
        let root = std::env::temp_dir().join(format!(
            "mycmux-moved-{}-{:?}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let direct = root.join("project").join("fixture.jsonl");
        let alternate = root.join("elsewhere").join("fixture.jsonl");
        std::fs::create_dir_all(direct.parent().unwrap()).unwrap();
        std::fs::create_dir_all(alternate.parent().unwrap()).unwrap();
        let mut index = Lookup::default();
        let start = Instant::now();
        let query = |index: &mut Lookup, seconds| {
            index.search(
                std::slice::from_ref(&root),
                Some(&direct),
                start + Duration::from_secs(seconds),
                |_| true,
                |s| s == "fixture.jsonl",
            )
        };
        assert_eq!(query(&mut index, 0).unwrap_err(), "recordMissing");
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&alternate, "{}").unwrap();
        assert_eq!(query(&mut index, 3).unwrap(), alternate);
        assert_eq!(index.scanned, Some(start));
    }

    #[test]
    fn missing_then_created_and_duplicated_within_one_scan_period() {
        let root = std::env::temp_dir().join(format!(
            "mycmux-lookup-{}-{:?}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let project = root.join("preferred");
        let other = root.join("other");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let file = project.join("fixture.jsonl");
        let mut index = Lookup::default();
        let start = Instant::now();
        let query = |index: &mut Lookup, n: u64| {
            index.search(
                std::slice::from_ref(&root),
                Some(&file),
                start + Duration::from_secs(n),
                |_| true,
                |s| s == "fixture.jsonl",
            )
        };
        for n in 0..6 {
            assert_eq!(query(&mut index, n).unwrap_err(), "recordMissing");
            assert_eq!(index.scanned, Some(start));
        }
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(query(&mut index, 6).unwrap(), file);
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(other.join("fixture.jsonl"), "{}").unwrap();
        assert_eq!(query(&mut index, 7).unwrap_err(), "ambiguousSource");
        assert_eq!(index.scanned, Some(start));
        assert_eq!(query(&mut index, 10).unwrap_err(), "ambiguousSource");
        assert_eq!(index.scanned, Some(start + Duration::from_secs(10)));
    }
}
