//! The terminal child is launched with no account-home override, even when
//! mycmux itself inherited one. History must use that same default location.
//! This module never starts another server, reads sign-in files or creates a home.
use std::path::{Path, PathBuf};

pub(super) fn terminal_home(_directory: &Path) -> Result<PathBuf, &'static str> {
    #[cfg(not(test))]
    { dirs::home_dir().map(|path| path.join(".codex")).ok_or("trial_home_unverified") }
    // A Windows known folder can point outside USERPROFILE even in an isolated test process.
    #[cfg(test)]
    { Ok(_directory.join("terminal-fixture")) }
}

pub(super) fn history_home(directory: &Path) -> Result<PathBuf, &'static str> {
    let home = terminal_home(directory)?;
    super::store::directory(&home).map_err(|_| "trial_history_unavailable")?;
    dunce::canonicalize(home).map_err(|_| "trial_home_unverified")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samehome_history_reads_only_an_existing_home_and_ignores_the_dedicated_sibling() {
        let runtime = tempfile::tempdir().unwrap();
        let path = terminal_home(runtime.path()).unwrap();
        std::fs::create_dir(runtime.path().join("codex-home")).unwrap();
        assert!(history_home(runtime.path()).is_err());
        assert!(!path.exists());
        std::fs::create_dir(&path).unwrap();
        assert_eq!(history_home(runtime.path()), Ok(dunce::canonicalize(&path).unwrap()));
    }
}
