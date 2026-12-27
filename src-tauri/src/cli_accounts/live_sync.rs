//! Claude's name and tokens are separate writes: an older CLI can leave name P
//! beside X's tokens. File only under the verified owner, never the name alone.
//!
//! Keeps the snapshot of the *live* CLI login in step with token rotation.
//!
//! Both CLIs rewrite their credential file whenever they refresh an access
//! token, and Claude rotates the refresh token when it does. A snapshot taken
//! before such a rotation is dead the moment the provider invalidates the old
//! token: switching back to that profile restores credentials the server no
//! longer accepts (the CLI lands on "Please run /login"), and usage fetches
//! 401 with no recovery except a manual re-login.
//!
//! Capturing only at switch time is therefore not enough — every rotation that
//! happens while a profile is active silently rots its snapshot. This watcher
//! re-captures whenever the live file changes, so the active profile's stored
//! copy is never more than one poll behind.
//!
//! The same tick also auto-registers a live login that belongs to no profile
//! yet (e.g. `claude login` / `codex login` run outside the app), so the
//! account list needs no manual "register current login" step.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime},
};

use super::{claude, codex, grok, registry, snapshot, token_owner, ClaudeLiveFiling,
    CliAccountProfile, CliProvider, UnverifiedPolicy};
use token_owner::{OwnerLookup, OwnerCheck};

/// Rotation is driven by token lifetime (hours), not by user actions, so a
/// coarse poll is enough. Short enough that a switch right after a rotation
/// still finds a fresh snapshot; long enough to stay invisible in CPU terms.
const POLL_INTERVAL: Duration = Duration::from_secs(20);

/// Ceiling for the spacing a repeatedly failing provider is put on.
const BACKOFF_CEILING: Duration = Duration::from_secs(600);

/// How long the same failure stays out of the log before it is reported again.
const FAILURE_REPORT_INTERVAL: Duration = Duration::from_secs(3600);

/// Three providers, so a slot each beats hashing (and keeps `CliProvider` free
/// of a `Hash` bound it needs nowhere else).
const PROVIDER_SLOTS: usize = 3;

fn provider_slot(provider: CliProvider) -> usize {
    match provider {
        CliProvider::Claude => 0,
        CliProvider::Codex => 1,
        CliProvider::Grok => 2,
    }
}

#[derive(Clone, Copy)]
struct Retry {
    spacing: Duration,
    due: Instant,
}

/// Spacing for a provider whose ticks keep failing.
///
/// A failed tick forgets its file stamps on purpose, so the next tick is
/// guaranteed to try the same thing again. That is right for a rotation we
/// missed and wrong for a standing condition — a keychain the app may not read,
/// a registry directory it cannot write — which then repeats every 20 seconds
/// for as long as the app runs (measured on the Mac: 8,434 identical lines in a
/// day, enough to push everything else out of the 1MiB diagnostic log).
///
/// Doubling the spacing up to ten minutes keeps the retry without the churn,
/// and one tick that does not fail puts the provider back on the poll interval.
#[derive(Default)]
pub struct SyncBackoff {
    waiting: [Option<Retry>; PROVIDER_SLOTS],
}

impl SyncBackoff {
    pub fn new() -> Self {
        Self::default()
    }

    /// False while this provider is still serving the spacing from an earlier
    /// failure. A provider that is not due is skipped whole: nothing reads its
    /// credential store, so the tick costs nothing for it.
    pub fn due(&self, provider: CliProvider, now: Instant) -> bool {
        self.waiting[provider_slot(provider)].is_none_or(|retry| now >= retry.due)
    }

    /// Record what a tick did with this provider.
    pub fn record(&mut self, provider: CliProvider, failed: bool, now: Instant) {
        let slot = &mut self.waiting[provider_slot(provider)];
        if !failed {
            *slot = None;
            return;
        }
        let spacing = slot
            .map(|retry| (retry.spacing * 2).min(BACKOFF_CEILING))
            .unwrap_or(POLL_INTERVAL * 2);
        *slot = Some(Retry {
            spacing,
            due: now + spacing,
        });
    }

    #[cfg(test)]
    fn spacing(&self, provider: CliProvider) -> Option<Duration> {
        self.waiting[provider_slot(provider)].map(|retry| retry.spacing)
    }
}

/// Whether a failure is worth a line in the diagnostic log this time.
#[derive(Debug, PartialEq, Eq)]
pub enum FailureReport {
    /// Log it, mentioning how many identical ticks went unreported since the
    /// last line for this provider.
    Report { suppressed: u64 },
    Skip,
}

struct Repeat {
    reason: String,
    reported_at: Instant,
    suppressed: u64,
}

/// One line per standing failure instead of one per tick.
///
/// A reason is reported when it first appears, when it changes, and once an
/// hour while it persists. Anything the provider does that is not a failure
/// clears the record, so the next failure is reported straight away.
#[derive(Default)]
pub struct FailureLog {
    seen: [Option<Repeat>; PROVIDER_SLOTS],
}

impl FailureLog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn on_failure(&mut self, provider: CliProvider, reason: &str, now: Instant) -> FailureReport {
        let slot = &mut self.seen[provider_slot(provider)];
        match slot {
            Some(repeat)
                if repeat.reason == reason
                    && now.saturating_duration_since(repeat.reported_at)
                        < FAILURE_REPORT_INTERVAL =>
            {
                repeat.suppressed += 1;
                FailureReport::Skip
            }
            Some(repeat) => {
                let suppressed = std::mem::take(&mut repeat.suppressed);
                repeat.reason = reason.to_string();
                repeat.reported_at = now;
                FailureReport::Report { suppressed }
            }
            None => {
                *slot = Some(Repeat {
                    reason: reason.to_string(),
                    reported_at: now,
                    suppressed: 0,
                });
                FailureReport::Report { suppressed: 0 }
            }
        }
    }

    /// The provider got through a tick without failing: the next failure is new
    /// again, whatever it says.
    pub fn on_recovery(&mut self, provider: CliProvider) {
        self.seen[provider_slot(provider)] = None;
    }
}

/// What a single provider's tick did — returned so tests can assert without
/// reading the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncOutcome {
    /// Credential files untouched since the previous tick.
    Unchanged,
    /// No live login present (logged out, or the file is not readable yet).
    NoLiveLogin,
    /// Live login exposes no identity key, so it can neither be matched to a
    /// profile nor registered as one. Nothing to do until the CLI writes one.
    NoIdentity,
    /// Live login belonged to no profile and was auto-registered under this
    /// freshly created profile id.
    Registered(String),
    /// Snapshot rewritten for this profile id.
    Resynced(String),
    FiledToOwner(String),
    ForeignUnregistered,
    Unverified,
    /// The saved copy is a login renewed in the app that no switch has applied
    /// yet. The live login is the one it replaces, so it is not filed.
    RenewalWaiting,
    /// Capture or save failed; the stamp is left untouched so the next tick retries.
    Failed(String),
}

/// Change bookkeeping per watched file. Kept outside the sync function so the
/// caller owns it across ticks and tests can drive several ticks in a row.
///
/// The stamp carries the length as well as the mtime: Windows file timestamps
/// advance on the ~15ms system tick, so a credentials file rewritten inside one
/// tick keeps its mtime and a mtime-only stamp would read the rotation as
/// "unchanged" and never capture it.
#[derive(Default)]
pub struct FileStamps {
    stamps: HashMap<PathBuf, (SystemTime, u64)>,
}

impl FileStamps {
    pub fn new() -> Self {
        Self::default()
    }

    /// True when any of `paths` differs from the recorded stamp. A missing file
    /// counts as a change exactly once (its entry is removed), so a logout
    /// followed by a login is never collapsed into "unchanged".
    pub fn changed(&mut self, paths: &[&Path]) -> bool {
        let mut changed = false;
        for path in paths {
            let current = std::fs::metadata(path)
                .and_then(|meta| Ok((meta.modified()?, meta.len())))
                .ok();
            match current {
                Some(stamp) => {
                    if self.stamps.insert((*path).to_path_buf(), stamp) != Some(stamp) {
                        changed = true;
                    }
                }
                None => {
                    if self.stamps.remove(*path).is_some() {
                        changed = true;
                    }
                }
            }
        }
        changed
    }

    /// Drop the recorded stamps for `paths` so the next tick re-examines them.
    /// Used after a failed capture: the file did change, but we did not manage
    /// to store it, and silently swallowing that would lose the rotation.
    pub fn forget(&mut self, paths: &[&Path]) {
        for path in paths {
            self.stamps.remove(*path);
        }
    }
}

/// The profile a live identity belongs to, or `None` when it is unregistered.
///
/// Pure so the matching rule (same provider *and* same identity key) is
/// testable without touching the filesystem.
pub fn resync_target(
    provider: CliProvider,
    identity_key: Option<&str>,
    profiles: &[CliAccountProfile],
) -> Option<String> {
    let identity = identity_key?;
    profiles
        .iter()
        .find(|profile| profile.provider == provider && profile.identity_key == identity)
        .map(|profile| profile.id.clone())
}

fn claude_watched(paths: &claude::ClaudePaths) -> Vec<&Path> {
    vec![paths.credentials.as_path(), paths.claude_json.as_path()]
}

fn codex_watched(paths: &codex::CodexPaths) -> Vec<&Path> {
    vec![paths.auth.as_path()]
}

fn grok_watched(paths: &grok::GrokPaths) -> Vec<&Path> {
    vec![paths.auth.as_path()]
}

/// One provider's tick: re-capture when the live files moved and the login
/// belongs to a registered profile.
pub fn sync_provider(
    base: &Path,
    provider: CliProvider,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    stamps: &mut FileStamps,
    lookup: OwnerLookup,
) -> SyncOutcome {
    sync_provider_with_grok(base, provider, claude_paths, codex_paths, None, stamps, lookup)
}

pub(super) fn sync_provider_with_grok(
    base: &Path,
    provider: CliProvider,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: Option<&grok::GrokPaths>,
    stamps: &mut FileStamps,
    lookup: OwnerLookup,
) -> SyncOutcome {
    let watched = match provider {
        CliProvider::Claude => claude_watched(claude_paths),
        CliProvider::Codex => codex_watched(codex_paths),
        CliProvider::Grok => grok_watched(grok_paths.expect("grok path required")),
    };
    if !stamps.changed(&watched) {
        return SyncOutcome::Unchanged;
    }

    // One read of Claude's credential store for the whole tick. On macOS that
    // store is the login keychain and every read spawns `security`; the
    // identity read below and the capture further down used to spawn it once
    // each, for the same bytes.
    let mut claude_credentials = claude::CredentialsOnce::new(claude_paths);
    // The one read of Codex's or Grok's file decides the profile and fills its copy.
    let (live, single_file_copy) = super::read_single_file_login(provider, codex_paths, grok_paths)
        .unwrap_or_else(|| (claude::read_live_identity_reusing(claude_paths, &mut claude_credentials), None));
    if !live.present {
        return SyncOutcome::NoLiveLogin;
    }

    let mut file = match registry::load(base) {
        Ok(file) => file,
        Err(error) => {
            stamps.forget(&watched);
            return SyncOutcome::Failed(error);
        }
    };
    // Capture once, then classify and save exactly those bytes. A CLI can
    // rotate again while this tick runs; a second read must not bypass the check.
    let captured_claude = if provider == CliProvider::Claude {
        let Some(identity) = live.identity_key.as_deref() else {
            return SyncOutcome::NoIdentity;
        };
        let stored = match claude::capture_reusing(claude_paths, &mut claude_credentials) {
            Ok((stored, _)) => stored,
            Err(_) => {
                // A store that holds no Claude item is a logged-out CLI, not a
                // broken tick: `~/.claude.json` can still name the account the
                // user logged out of, which is why we get this far. Reporting
                // it as a failure retried it — and logged it — every 20
                // seconds on every Mac with no Claude login.
                if claude_credentials.logged_out() {
                    return SyncOutcome::NoLiveLogin;
                }
                stamps.forget(&watched);
                return SyncOutcome::Failed(super::ERR_LIVE_LOGIN_UNAVAILABLE.to_string());
            }
        };
        if !super::claude_snapshot_names(&stored, identity) {
            stamps.forget(&watched);
            return SyncOutcome::Unverified;
        }
        match super::classify_claude_live(identity, &stored.credentials_text, &file.profiles, lookup) {
            ClaudeLiveFiling::Claimed => Some(stored),
            ClaudeLiveFiling::ToOwner { profile_id, owner } => {
                match super::replace_claude_credentials(base, &profile_id, &owner.account_uuid, &stored.credentials_text) {
                    Ok(super::OwnerFiling::Replaced) => {}
                    Ok(super::OwnerFiling::KeptNewer) => return SyncOutcome::RenewalWaiting,
                    Err(_) => {
                        stamps.forget(&watched);
                        return SyncOutcome::Failed(super::ERR_REGISTRY_SAVE_FAILED.to_string());
                    }
                }
                let cleared = file.profiles.iter_mut().find(|profile| profile.id == profile_id)
                    .is_some_and(super::clear_saved_token_flags);
                if cleared && registry::save(base, &file).is_err() {
                    stamps.forget(&watched);
                    return SyncOutcome::Failed(super::ERR_REGISTRY_SAVE_FAILED.to_string());
                }
                return SyncOutcome::FiledToOwner(profile_id);
            }
            ClaudeLiveFiling::ForeignUnregistered(_) => return SyncOutcome::ForeignUnregistered,
            ClaudeLiveFiling::Unverified => {
                stamps.forget(&watched);
                return SyncOutcome::Unverified;
            }
        }
    } else {
        // Codex/Grok keep identity and tokens together in one CLI-written file.
        None
    };
    let Some(profile_id) = resync_target(provider, live.identity_key.as_deref(), &file.profiles)
    else {
        if live.identity_key.is_none() {
            return SyncOutcome::NoIdentity;
        }
        // A live login with no matching profile: register it in place. Must go
        // through `capture_account` (not `capture_resolved`) — the caller of
        // this tick already holds the non-reentrant mutation guard.
        // Codex and Grok register the bytes already read, not a later login.
        let registered = match single_file_copy {
            Some(copy) => super::save_captured_account(base, copy, live, None, lookup, UnverifiedPolicy::Refuse),
            None => super::capture_account_with_grok(base, claude_paths, codex_paths, grok_paths, provider, None, lookup, UnverifiedPolicy::Refuse),
        };
        return match registered {
            Ok(profile) => SyncOutcome::Registered(profile.id),
            Err(error) => {
                stamps.forget(&watched);
                SyncOutcome::Failed(error)
            }
        };
    };

    let stored = match captured_claude {
        Some(stored) => snapshot::StoredSnapshot::Claude(stored),
        None => single_file_copy.expect("a present login comes with its copy"),
    };
    // The first tick after a start sees every file as changed, a renewed login's
    // predecessor included. Claude's name file changes all the time.
    if file.profiles.iter().find(|profile| profile.id == profile_id)
        .is_some_and(|profile| snapshot::saved_login_is_newer(base, profile, &stored, &watched)) {
        return SyncOutcome::RenewalWaiting;
    }
    match snapshot::save(base, &profile_id, &stored) {
        Ok(_) => {
            let cleared = file
                .profiles
                .iter_mut()
                .find(|profile| profile.id == profile_id)
                .is_some_and(super::clear_saved_token_flags);
            if !cleared {
                return SyncOutcome::Resynced(profile_id);
            }
            match registry::save(base, &file) {
                Ok(_) => SyncOutcome::Resynced(profile_id),
                Err(error) => {
                    stamps.forget(&watched);
                    SyncOutcome::Failed(error)
                }
            }
        }
        Err(error) => {
            stamps.forget(&watched);
            SyncOutcome::Failed(error)
        }
    }
}

/// Start the watcher. Failures are logged and the loop keeps going: a broken
/// tick must never take the app down, and the next rotation gets another try.
pub fn start_live_sync(base: PathBuf, registered: impl Fn(String) + Send + 'static) {
    thread::spawn(move || {
        let mut stamps = FileStamps::new();
        let mut prewarm_stamps = FileStamps::new();
        let mut prewarm_unverified = true;
        let mut backoff = SyncBackoff::new();
        let mut failures = FailureLog::new();
        loop {
            thread::sleep(POLL_INTERVAL);
            let now = Instant::now();
            let (claude_paths, codex_paths, grok_paths) =
                match (claude::ClaudePaths::resolve(), codex::CodexPaths::resolve(), grok::GrokPaths::resolve()) {
                    (Ok(claude_paths), Ok(codex_paths), Ok(grok_paths)) => (claude_paths, codex_paths, grok_paths),
                    _ => continue,
                };
            // No mutation guard across network I/O. The sync below re-reads
            // the token and consults the cache, so rotations during prewarm fail closed.
            // That re-read is why the prewarm cannot share this tick's holder:
            // verifying one set of bytes and filing another is the stale
            // snapshot this module exists to prevent.
            //
            // Nothing consults the owner cache while Claude is backing off, so
            // a tick that will skip Claude skips filling it too.
            if backoff.due(CliProvider::Claude, now) {
                let moved = prewarm_stamps.changed(&claude_watched(&claude_paths));
                if moved || prewarm_unverified {
                    prewarm_unverified = match claude::read_credentials(&claude_paths)
                        .and_then(|text| token_owner::claude_access_token(&text))
                    {
                        Some(token) => {
                            token_owner::cached_owner(&token).is_none()
                                && !matches!(token_owner::claude_token_owner_blocking(&token), OwnerCheck::Owner(_))
                        }
                        // No token to verify — a logged-out CLI, or one whose
                        // credentials carry no access token. Staying "unverified"
                        // re-read the store every tick for an answer that cannot
                        // change until a login writes the watched files, which
                        // sets `moved` and brings the prewarm back by itself.
                        None => false,
                    };
                }
            }
            // A switch is mid-flight: its own capture already covers this
            // rotation, and interleaving would race the restore. Skip rather
            // than block — the next tick picks up whatever it left behind.
            let Some(guard) = super::try_mutation_guard() else {
                continue;
            };
            let mut new_profiles = Vec::new();
            for provider in [CliProvider::Claude, CliProvider::Codex, CliProvider::Grok] {
                if !backoff.due(provider, now) {
                    continue;
                }
                let outcome = sync_provider_with_grok(&base, provider, &claude_paths, &codex_paths, Some(&grok_paths), &mut stamps, &token_owner::cached_owner);
                let failed = matches!(outcome, SyncOutcome::Failed(_));
                backoff.record(provider, failed, now);
                if !failed {
                    failures.on_recovery(provider);
                }
                match outcome {
                    SyncOutcome::Failed(error) => {
                        if let FailureReport::Report { suppressed } = failures.on_failure(provider, &error, now) {
                            match suppressed {
                                0 => crate::diag_warn!(
                                    "cli-accounts",
                                    "live snapshot sync failed ({provider:?}): {error}"
                                ),
                                count => crate::diag_warn!(
                                    "cli-accounts",
                                    "live snapshot sync failed ({provider:?}): {error} ({count} failed ticks went unreported since the previous line)"
                                ),
                            }
                        }
                    }
                    // Rare enough to log, and the one outcome that changes the
                    // account list without a user action.
                    SyncOutcome::Registered(profile_id) => {
                        crate::diag_warn!(
                            "cli-accounts",
                            "auto-registered live login ({provider:?}) as {profile_id}"
                        );
                        new_profiles.push(profile_id);
                    }
                    SyncOutcome::FiledToOwner(profile_id) => {
                        crate::diag_warn!("cli-accounts", "filed live Claude tokens to owner profile={profile_id}");
                    }
                    SyncOutcome::ForeignUnregistered => {
                        crate::diag_warn!("cli-accounts", "live Claude token owner is unregistered; snapshot unchanged");
                    }
                    // Success is the common case and would thrash the 1MB log.
                    SyncOutcome::Resynced(_)
                    | SyncOutcome::Unchanged
                    | SyncOutcome::NoLiveLogin
                    | SyncOutcome::NoIdentity
                    | SyncOutcome::RenewalWaiting
                    | SyncOutcome::Unverified => {}
                }
            }
            drop(guard);
            for profile_id in new_profiles { registered(profile_id); }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    const CLAUDE_JSON: &str = include_str!("fixtures/claude_json_sample.json");
    const CREDS: &str = include_str!("fixtures/claude_credentials_sample.json");

    fn profile(id: &str, provider: CliProvider, identity: &str) -> CliAccountProfile {
        CliAccountProfile {
            id: id.to_string(),
            provider,
            label: id.to_string(),
            email: None,
            identity_key: identity.to_string(),
            plan: None,
            org_name: None,
            captured_at: String::new(),
            last_switched_at: None,
            needs_relogin: false,
            refresh_rejected_at: None,
            foreign_token_owner: None,
        }
    }

    #[test]
    fn a_rewrite_inside_one_timestamp_tick_still_counts_as_a_change() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        let mut stamps = FileStamps::new();
        fs::write(&path, "aa").unwrap();
        let times = fs::FileTimes::new()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000));
        let pin = |path: &std::path::Path| {
            fs::OpenOptions::new().write(true).open(path).unwrap().set_times(times).unwrap();
        };
        pin(&path);
        assert!(stamps.changed(&[path.as_path()]));

        // Same mtime, different content length: a rotation Windows' 15ms
        // timestamp granularity would otherwise hide from the watcher.
        fs::write(&path, "aaa").unwrap();
        pin(&path);
        assert!(stamps.changed(&[path.as_path()]));
        assert!(!stamps.changed(&[path.as_path()]));
    }

    #[test]
    fn a_failing_provider_is_spaced_out_and_a_good_tick_puts_it_back() {
        let start = Instant::now();
        let mut backoff = SyncBackoff::new();
        assert!(backoff.due(CliProvider::Claude, start), "nothing failed yet");

        backoff.record(CliProvider::Claude, true, start);
        assert_eq!(backoff.spacing(CliProvider::Claude), Some(POLL_INTERVAL * 2));
        assert!(!backoff.due(CliProvider::Claude, start + POLL_INTERVAL));
        assert!(backoff.due(CliProvider::Claude, start + POLL_INTERVAL * 2));
        // The other providers keep their own pace.
        assert!(backoff.due(CliProvider::Codex, start));

        let mut at = start;
        for expected in [80u64, 160, 320, 600, 600] {
            at += backoff.spacing(CliProvider::Claude).unwrap();
            backoff.record(CliProvider::Claude, true, at);
            assert_eq!(
                backoff.spacing(CliProvider::Claude),
                Some(Duration::from_secs(expected)),
                "doubling stops at the ceiling"
            );
        }

        backoff.record(CliProvider::Claude, false, at);
        assert_eq!(backoff.spacing(CliProvider::Claude), None);
        assert!(backoff.due(CliProvider::Claude, at), "back on the poll interval");
    }

    #[test]
    fn a_standing_failure_is_logged_once_an_hour_with_the_count_it_swallowed() {
        let start = Instant::now();
        let mut log = FailureLog::new();
        assert_eq!(
            log.on_failure(CliProvider::Claude, "boom", start),
            FailureReport::Report { suppressed: 0 },
            "a new reason is reported at once"
        );
        for minute in 1..=59 {
            assert_eq!(
                log.on_failure(CliProvider::Claude, "boom", start + Duration::from_secs(minute * 60)),
                FailureReport::Skip
            );
        }
        assert_eq!(
            log.on_failure(CliProvider::Claude, "boom", start + FAILURE_REPORT_INTERVAL),
            FailureReport::Report { suppressed: 59 }
        );

        // A different reason is a state change, so it does not wait an hour.
        assert_eq!(
            log.on_failure(CliProvider::Claude, "other", start + FAILURE_REPORT_INTERVAL),
            FailureReport::Report { suppressed: 0 }
        );
        // Neither does the first failure after the provider recovers.
        log.on_recovery(CliProvider::Claude);
        assert_eq!(
            log.on_failure(CliProvider::Claude, "other", start + FAILURE_REPORT_INTERVAL),
            FailureReport::Report { suppressed: 0 }
        );
    }

    #[test]
    fn a_logged_out_claude_store_is_not_a_failed_tick() {
        // `~/.claude.json` still names the account after a logout, so the tick
        // gets as far as the capture and the capture finds nothing. Counting
        // that as a failure retried it — and logged it — every 20 seconds.
        let dir = tempdir().unwrap();
        let claude_paths = claude::ClaudePaths {
            store: claude::CredentialStore::File,
            credentials: dir.path().join("credentials.json"),
            claude_json: dir.path().join("claude.json"),
        };
        let codex_paths = codex::CodexPaths {
            auth: dir.path().join("auth.json"),
        };
        fs::write(&claude_paths.claude_json, CLAUDE_JSON).unwrap();
        registry::save(dir.path(), &registry::CliAccountsFile::default()).unwrap();

        let mut stamps = FileStamps::new();
        let sync = |stamps: &mut FileStamps| {
            sync_provider(
                dir.path(),
                CliProvider::Claude,
                &claude_paths,
                &codex_paths,
                stamps,
                &|_| Some(token_owner::TokenOwner { account_uuid: "claude-account-a".into(), email: None, organization_uuid: None }),
            )
        };
        assert_eq!(sync(&mut stamps), SyncOutcome::NoLiveLogin);
        // The stamps were kept, so the next tick does not touch the store at all.
        assert_eq!(sync(&mut stamps), SyncOutcome::Unchanged);
    }

    #[test]
    fn resync_target_matches_provider_and_identity() {
        let profiles = vec![
            profile("claude-1", CliProvider::Claude, "acct-a"),
            profile("codex-1", CliProvider::Codex, "acct-a"),
        ];
        assert_eq!(
            resync_target(CliProvider::Claude, Some("acct-a"), &profiles),
            Some("claude-1".to_string())
        );
        assert_eq!(
            resync_target(CliProvider::Codex, Some("acct-a"), &profiles),
            Some("codex-1".to_string())
        );
        assert_eq!(resync_target(CliProvider::Claude, Some("acct-b"), &profiles), None);
        assert_eq!(resync_target(CliProvider::Claude, None, &profiles), None);
    }

    #[test]
    fn stamps_report_first_sight_then_stability() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("creds.json");
        fs::write(&path, b"{}").unwrap();
        let mut stamps = FileStamps::new();
        assert!(stamps.changed(&[path.as_path()]), "first sight is a change");
        assert!(!stamps.changed(&[path.as_path()]), "untouched file is stable");
    }

    #[test]
    fn stamps_report_removal_once() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("creds.json");
        fs::write(&path, b"{}").unwrap();
        let mut stamps = FileStamps::new();
        assert!(stamps.changed(&[path.as_path()]));
        fs::remove_file(&path).unwrap();
        assert!(stamps.changed(&[path.as_path()]), "removal is a change");
        assert!(!stamps.changed(&[path.as_path()]), "still-missing is stable");
    }

    #[test]
    fn forget_forces_reexamination() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("creds.json");
        fs::write(&path, b"{}").unwrap();
        let mut stamps = FileStamps::new();
        assert!(stamps.changed(&[path.as_path()]));
        stamps.forget(&[path.as_path()]);
        assert!(stamps.changed(&[path.as_path()]), "forgotten stamp is seen again");
    }

    #[test]
    fn unregistered_live_login_is_auto_registered() {
        let dir = tempdir().unwrap();
        let claude_paths = claude::ClaudePaths {
            store: claude::CredentialStore::File,
            credentials: dir.path().join("credentials.json"),
            claude_json: dir.path().join("claude.json"),
        };
        let codex_paths = codex::CodexPaths {
            auth: dir.path().join("auth.json"),
        };
        fs::write(&claude_paths.credentials, CREDS).unwrap();
        fs::write(&claude_paths.claude_json, CLAUDE_JSON).unwrap();
        registry::save(dir.path(), &registry::CliAccountsFile::default()).unwrap();

        let mut stamps = FileStamps::new();
        let outcome = sync_provider(
            dir.path(),
            CliProvider::Claude,
            &claude_paths,
            &codex_paths,
            &mut stamps,
            &|_| Some(token_owner::TokenOwner { account_uuid: "claude-account-a".into(), email: None, organization_uuid: None }),
        );
        let SyncOutcome::Registered(profile_id) = outcome else {
            panic!("expected auto-registration, got {outcome:?}");
        };
        let profiles = registry::load(dir.path()).unwrap().profiles;
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, profile_id);
        assert_eq!(profiles[0].provider, CliProvider::Claude);
        assert_eq!(profiles[0].identity_key, "claude-account-a");
    }

    #[test]
    fn resync_clears_refresh_rejection_after_capturing_live_tokens() {
        let dir = tempdir().unwrap();
        let claude_paths = claude::ClaudePaths {
            store: claude::CredentialStore::File,
            credentials: dir.path().join("credentials.json"),
            claude_json: dir.path().join("claude.json"),
        };
        let codex_paths = codex::CodexPaths {
            auth: dir.path().join("auth.json"),
        };
        fs::write(&claude_paths.credentials, CREDS).unwrap();
        fs::write(&claude_paths.claude_json, CLAUDE_JSON).unwrap();
        let mut file = registry::CliAccountsFile::default();
        let mut registered = profile("claude-1", CliProvider::Claude, "claude-account-a");
        registered.refresh_rejected_at = Some("2026-08-09T00:00:00Z".into());
        file.profiles.push(registered);
        registry::save(dir.path(), &file).unwrap();

        let mut stamps = FileStamps::new();
        assert_eq!(
            sync_provider(
                dir.path(),
                CliProvider::Claude,
                &claude_paths,
                &codex_paths,
                &mut stamps,
                &|_| Some(token_owner::TokenOwner { account_uuid: "claude-account-a".into(), email: None, organization_uuid: None }),
            ),
            SyncOutcome::Resynced("claude-1".into())
        );
        assert!(registry::load(dir.path()).unwrap().profiles[0]
            .refresh_rejected_at
            .is_none());
    }
}
