//! An existing e2e build may exercise the real UI and reservations against
//! these fixed inputs. This module has no updater, process or credential I/O.
use super::trial::{is_link, open_record};
use crate::cli_accounts::{CliAccountProfile, CliAccountsSnapshot, CliLiveLogin, CliProvider, CliSwitchResult};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub(crate) const PROFILE: &str = "c2c-wire-e2e";
pub(crate) const VERSION: &str = "99.0.1";
pub(crate) const ACCOUNT_ID: &str = "c2c-example-account";
const FEED: &[u8] = b"{\"source\":\"fixture://c2c\",\"version\":\"99.0.1\"}\n";
const ACCOUNT: &[u8] = b"{\"provider\":\"codex\",\"account\":\"c2c-example-account\"}\n";
const WHEN: &str = "2026-01-01T00:00:00Z";
static SWITCHED: AtomicBool = AtomicBool::new(false);
static APPLIED: AtomicBool = AtomicBool::new(false);

pub(super) fn restart_held() -> bool {
    APPLIED.load(Ordering::Acquire)
}

pub(crate) struct Fixture {
    root: PathBuf,
}

pub(crate) fn active() -> Option<Fixture> {
    if crate::test_profile::name() != Some(PROFILE) { return None; }
    load(PROFILE, &crate::test_profile::runtime_dir().ok()?)
}

fn load(profile: &str, runtime: &Path) -> Option<Fixture> {
    if profile != PROFILE { return None; }
    let root = runtime.join("c2c-fixture-v1");
    for path in [runtime, root.as_path()] {
        let metadata = fs::symlink_metadata(path).ok()?;
        if !metadata.is_dir() || is_link(&metadata) { return None; }
    }
    let root = dunce::canonicalize(root).ok()?;
    if root.parent() != Some(dunce::canonicalize(runtime).ok()?.as_path()) { return None; }
    exact_input(&root.join("feed.json"), FEED)?;
    exact_input(&root.join("account.json"), ACCOUNT)?;
    Some(Fixture { root })
}

fn exact_input(path: &Path, expected: &[u8]) -> Option<()> {
    let mut bytes = Vec::with_capacity(expected.len() + 1);
    open_record(path).ok()?.take(expected.len() as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes == expected).then_some(())
}

fn synthetic_profile(switched: bool) -> CliAccountProfile {
    CliAccountProfile {
        id: ACCOUNT_ID.into(),
        provider: CliProvider::Codex,
        label: "サンプル企画".into(),
        email: None,
        identity_key: ACCOUNT_ID.into(),
        plan: None,
        org_name: None,
        captured_at: WHEN.into(),
        last_switched_at: switched.then(|| WHEN.into()),
        needs_relogin: false,
        refresh_rejected_at: None,
        foreign_token_owner: None,
    }
}

impl Fixture {
    pub(crate) fn available_version(&self) -> &'static str { VERSION }

    pub(crate) fn download(&self, version: &str) -> Result<(), &'static str> {
        if version != VERSION { return Err("update_version_changed"); }
        exact_input(&self.root.join("feed.json"), FEED).ok_or("update_install_failed")?;
        eprintln!("C2C_E2E update_downloaded");
        Ok(())
    }

    pub(crate) fn apply(&self, version: &str) -> Result<(), &'static str> {
        if version != VERSION || exact_input(&self.root.join("feed.json"), FEED).is_none() {
            return Err("update_version_changed");
        }
        APPLIED.store(true, Ordering::Release);
        eprintln!("C2C_E2E update_applied");
        Ok(())
    }

    pub(crate) fn accounts(&self) -> CliAccountsSnapshot {
        let switched = SWITCHED.load(Ordering::Acquire);
        let mut result = CliAccountsSnapshot {
            #[cfg(any(windows, test))]
            grok_history: Default::default(),
            profiles: vec![synthetic_profile(switched)],
            live: vec![CliLiveLogin {
                provider: CliProvider::Codex, present: switched, email: None,
                identity_key: switched.then(|| ACCOUNT_ID.into()), plan: None, org_name: None,
                matched_profile_id: switched.then(|| ACCOUNT_ID.into()), error: None,
            }],
            active: Default::default(),
            orphans: Vec::new(),
            backup_root: self.root.to_string_lossy().into_owned(),
            generated_at: WHEN.into(),
        };
        if switched { result.active.codex = Some(ACCOUNT_ID.into()); }
        result
    }

    pub(crate) fn switch(&self) -> Result<CliSwitchResult, &'static str> {
        exact_input(&self.root.join("account.json"), ACCOUNT).ok_or("trial_fixture_account_unavailable")?;
        SWITCHED.store(true, Ordering::Release);
        eprintln!("C2C_E2E account_switched");
        Ok(CliSwitchResult { profile: synthetic_profile(true), wrote_back_to: None, backup_dir: String::new(), warnings: Vec::new() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c2c_fixture_requires_the_named_profile_and_both_exact_inputs() {
        let runtime = tempfile::tempdir().unwrap();
        let root = runtime.path().join("c2c-fixture-v1");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("feed.json"), FEED).unwrap();
        assert!(load(PROFILE, runtime.path()).is_none());
        fs::write(root.join("account.json"), ACCOUNT).unwrap();
        assert!(load("ordinary-isolation", runtime.path()).is_none());
        let fixture = load(PROFILE, runtime.path()).unwrap();
        assert_eq!(fixture.available_version(), VERSION);
        assert_eq!(fixture.download("99.0.2"), Err("update_version_changed"));
        assert!(fixture.download(VERSION).is_ok());
        assert!(fixture.apply(VERSION).is_ok());
        assert_eq!(fixture.switch().unwrap().profile.id, ACCOUNT_ID);
        assert_eq!(fixture.accounts().active.codex.as_deref(), Some(ACCOUNT_ID));
    }

    #[cfg(unix)]
    #[test]
    fn c2c_fixture_refuses_a_linked_input_even_with_exact_bytes() {
        let runtime = tempfile::tempdir().unwrap();
        let root = runtime.path().join("c2c-fixture-v1");
        fs::create_dir(&root).unwrap();
        fs::write(runtime.path().join("feed.json"), FEED).unwrap();
        std::os::unix::fs::symlink(runtime.path().join("feed.json"), root.join("feed.json")).unwrap();
        fs::write(root.join("account.json"), ACCOUNT).unwrap();
        assert!(load(PROFILE, runtime.path()).is_none());
    }
}
