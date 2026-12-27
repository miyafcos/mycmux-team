mod atomic;
pub(crate) mod api;
pub(crate) mod claude;
pub(crate) mod codex;
pub(crate) mod gemini;
pub(crate) mod grok;
pub(crate) mod json_splice;
pub(crate) mod live_sync;
pub(crate) mod login_watch;
pub(crate) mod launch_tokens;
pub(crate) mod setup_token;
pub(crate) mod tab_evidence;
pub(crate) mod account_homes;
mod registry;
mod snapshot;
pub(crate) mod staging;
pub(crate) mod token_owner;

use token_owner::{OwnerLookup, OwnerVerdict, TokenOwner};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::Path,
    sync::{Mutex, MutexGuard, OnceLock},
};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

pub const ERR_LAUNCH_TOKEN_INVALID: &str = "cli_account.error.launch_token_invalid";
pub const ERR_LAUNCH_ACCOUNT_NOT_FOUND: &str = "cli_account.error.launch_account_not_found";
pub const ERR_LAUNCH_TOKEN_OWNER_MISMATCH: &str = "cli_account.error.launch_token_owner_mismatch";
pub const ERR_LAUNCH_TOKEN_RECORD_MISMATCH: &str = "cli_account.error.launch_token_record_mismatch";
pub const ERR_LAUNCH_TOKEN_MISSING: &str = "cli_account.error.launch_token_missing";
pub const ERR_LAUNCH_TOKEN_EXPIRED: &str = "cli_account.error.launch_token_expired";

pub const ERR_ACCOUNTS_UNAVAILABLE: &str = "cli_account.error.accounts_unavailable";
pub const ERR_LIVE_LOGIN_UNAVAILABLE: &str = "cli_account.error.live_login_unavailable";
pub const ERR_LIVE_IDENTITY_MISSING: &str = "cli_account.error.live_identity_missing";
pub const ERR_PROFILE_NOT_FOUND: &str = "cli_account.error.profile_not_found";
pub const ERR_SNAPSHOT_UNAVAILABLE: &str = "cli_account.error.snapshot_unavailable";
pub const ERR_SNAPSHOT_INVALID: &str = "cli_account.error.snapshot_invalid";
pub const ERR_NEEDS_RELOGIN: &str = "cli_account.error.needs_relogin";
pub const ERR_SNAPSHOT_PROVIDER_MISMATCH: &str = "cli_account.error.snapshot_provider_mismatch";
pub const ERR_BACKUP_FAILED: &str = "cli_account.error.backup_failed";
pub const ERR_RESTORE_FAILED: &str = "cli_account.error.restore_failed";
pub const ERR_REGISTRY_SAVE_FAILED: &str = "cli_account.error.registry_save_failed";
pub const ERR_REMOVE_FAILED: &str = "cli_account.error.remove_failed";
pub const ERR_RENAME_FAILED: &str = "cli_account.error.rename_failed";
pub const ERR_ORPHAN_NOT_FOUND: &str = "cli_account.error.orphan_not_found";
pub const ERR_ORPHAN_INVALID: &str = "cli_account.error.orphan_invalid";
pub const ERR_ORPHAN_IDENTITY_ALREADY_REGISTERED: &str =
    "cli_account.error.orphan_identity_already_registered";
pub const ERR_ORPHAN_MANAGE_FAILED: &str = "cli_account.error.orphan_manage_failed";
pub const ERR_CLAUDE_IDENTITY_UNREADABLE: &str = "cli_account.error.claude_identity_unreadable";
pub const ERR_CLAUDE_IDENTITY_INVALID: &str = "cli_account.error.claude_identity_invalid";
pub const ERR_CODEX_IDENTITY_UNREADABLE: &str = "cli_account.error.codex_identity_unreadable";
pub const ERR_CODEX_IDENTITY_INVALID: &str = "cli_account.error.codex_identity_invalid";
pub const ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED: &str =
    "cli_account.error.codex_credentials_store_unsupported";
pub const ERR_CODEX_CONFIG_UNREADABLE: &str = "cli_account.error.codex_config_unreadable";
pub const ERR_GROK_IDENTITY_UNREADABLE: &str = "cli_account.error.grok_identity_unreadable";
pub const ERR_GROK_IDENTITY_INVALID: &str = "cli_account.error.grok_identity_invalid";
pub const ERR_GROK_AUTH_LOCK_TIMEOUT: &str = "cli_account.error.grok_auth_lock_timeout";
#[cfg(any(windows, test))]
pub const ERR_GROK_AUTH_LOCK_UNAVAILABLE: &str = "cli_account.error.grok_auth_lock_unavailable";
pub const ERR_LOGIN_STAGING_FAILED: &str = "cli_account.error.login_staging_failed";
pub const ERR_LOGIN_IDENTITY_MISMATCH: &str = "cli_account.error.login_identity_mismatch";
pub const ERR_LOGIN_TIMEOUT: &str = "cli_account.error.login_timeout";
pub const ERR_CODEX_LOGIN_FILE_MISSING: &str = "cli_account.error.codex_login_file_missing";
pub const ERR_LOGIN_CANCELLED: &str = "cli_account.error.login_cancelled";
pub const ERR_LOGIN_ALREADY_RUNNING: &str = "cli_account.error.login_already_running";
pub const ERR_LOGIN_SESSION_NOT_FOUND: &str = "cli_account.error.login_session_not_found";
pub const WARN_ACTIVE_SNAPSHOT_REFRESHED: &str = "cli_account.warning.active_snapshot_refreshed";
pub const WARN_UNREGISTERED_LIVE_LOGIN_SAVED: &str =
    "cli_account.warning.unregistered_live_login_saved";
pub const WARN_RESTORED_IDENTITY_MISMATCH: &str = "cli_account.warning.restored_identity_mismatch";
pub const WARN_SWITCH_METADATA_NOT_SAVED: &str = "cli_account.warning.switch_metadata_not_saved";

pub const ERR_SNAPSHOT_FOREIGN: &str = "cli_account.error.snapshot_foreign";
pub const ERR_LIVE_TOKEN_FOREIGN: &str = "cli_account.error.live_token_foreign";
pub const ERR_LIVE_TOKEN_UNVERIFIED: &str = "cli_account.error.live_token_unverified";
pub const WARN_LIVE_TOKEN_NOT_SAVED: &str = "cli_account.warning.live_token_not_saved";
pub const WARN_LIVE_TOKEN_FILED_TO_OWNER: &str = "cli_account.warning.live_token_filed_to_owner";
pub const WARN_LIVE_TOKEN_FOREIGN_UNREGISTERED: &str = "cli_account.warning.live_token_foreign_unregistered";

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum CliProvider {
    Claude,
    Codex,
    Grok,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotUpdate {
    Applied,
    Conflict,
    NotFound,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ForeignTokenOwner {
    pub account_uuid: String,
    #[serde(default)]
    pub email: Option<String>,
    pub detected_at: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct CliAccountProfile {
    pub id: String,
    pub provider: CliProvider,
    pub label: String,
    #[serde(default)]
    pub email: Option<String>,
    pub identity_key: String,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub org_name: Option<String>,
    pub captured_at: String,
    #[serde(default)]
    pub last_switched_at: Option<String>,
    #[serde(default)]
    pub needs_relogin: bool,
    /// When the provider last refused this account's refresh token. A refusal is
    /// server-side state that the stored expiry cannot see, so it has to be
    /// remembered - otherwise every poll spends a request rediscovering it and
    /// eats into the IP-wide rate limit that the healthy accounts share.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_rejected_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreign_token_owner: Option<ForeignTokenOwner>,
}

#[derive(Serialize, Clone)]
pub struct CliLiveLogin {
    pub provider: CliProvider,
    pub present: bool,
    pub email: Option<String>,
    pub identity_key: Option<String>,
    pub plan: Option<String>,
    pub org_name: Option<String>,
    pub matched_profile_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct CliOrphanSnapshot {
    pub id: String,
    pub provider: Option<CliProvider>,
    pub captured_at: Option<String>,
    pub email: Option<String>,
    pub identity_key: Option<String>,
    pub plan: Option<String>,
    pub org_name: Option<String>,
    pub needs_relogin: bool,
    pub error: Option<String>,
}

#[cfg(any(windows, test))]
pub(crate) use crate::usage::grok_keepalive::HistoryObservation as GrokHistory;

#[cfg(not(any(windows, test)))]
#[derive(Default)]
struct GrokHistory;

#[cfg(not(any(windows, test)))]
impl GrokHistory {
    fn read(_: &Path) -> Self {
        Self
    }

    fn snapshot_was_rejected(&self, _: &str, _: &str) -> bool {
        false
    }
}

#[derive(Serialize)]
pub struct CliAccountsSnapshot {
    #[cfg(any(windows, test))]
    #[serde(skip)]
    pub(crate) grok_history: GrokHistory,
    pub profiles: Vec<CliAccountProfile>,
    pub live: Vec<CliLiveLogin>,
    pub active: registry::ActivePointers,
    pub orphans: Vec<CliOrphanSnapshot>,
    pub backup_root: String,
    pub generated_at: String,
}

#[derive(Serialize)]
pub struct CliSwitchResult {
    pub profile: CliAccountProfile,
    pub wrote_back_to: Option<String>,
    pub backup_dir: String,
    pub warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliOrphanAction {
    Register,
    Discard,
}

fn paths_for<'a>(
    provider: CliProvider,
    claude_paths: &'a claude::ClaudePaths,
    codex_paths: &'a codex::CodexPaths,
    grok_paths: Option<&'a grok::GrokPaths>,
) -> Vec<&'a Path> {
    match provider {
        CliProvider::Claude => vec![
            claude_paths.credentials.as_path(),
            claude_paths.claude_json.as_path(),
        ],
        CliProvider::Codex => vec![codex_paths.auth.as_path()],
        CliProvider::Grok => vec![grok_paths.expect("grok path required").auth.as_path()],
    }
}

/// Lets a test sign another account in between two reads of one login file.
#[cfg(test)]
mod between_reads {
    use std::{cell::RefCell, fs, path::{Path, PathBuf}};

    thread_local! {
        static NEXT: RefCell<Option<(PathBuf, String)>> = const { RefCell::new(None) };
    }

    pub(super) fn sign_in_after_next_read(path: &Path, login: &str) {
        NEXT.with(|next| next.replace(Some((path.to_path_buf(), login.to_string()))));
    }

    pub(super) fn note(path: &Path) {
        if let Some((_, login)) = NEXT.with(|next| next.borrow_mut().take_if(|(watched, _)| watched == path)) {
            fs::write(path, login).expect("the synthetic login file");
        }
    }
}

/// Codex and Grok keep the name and the tokens in one file, so the live login
/// comes with the copy to save. Claude splits them over two files: `None`.
fn read_single_file_login(
    provider: CliProvider,
    codex_paths: &codex::CodexPaths,
    grok_paths: Option<&grok::GrokPaths>,
) -> Option<(CliLiveLogin, Option<snapshot::StoredSnapshot>)> {
    match provider {
        CliProvider::Claude => None,
        CliProvider::Codex => {
            let (live, copy) = codex::read_live_copy(codex_paths);
            Some((live, copy.map(snapshot::StoredSnapshot::Codex)))
        }
        CliProvider::Grok => {
            let (live, copy) = grok::read_live_copy(grok_paths.expect("grok path required"));
            Some((live, copy.map(snapshot::StoredSnapshot::Grok)))
        }
    }
}

/// A saved copy that names somebody else is never written back. One that names
/// nobody is restored as before.
fn refuse_foreign_copy(saved: CliLiveLogin, target: &CliAccountProfile) -> Result<(), String> {
    if saved.identity_key.is_some_and(|identity| identity != target.identity_key) {
        return Err(ERR_SNAPSHOT_FOREIGN.to_string());
    }
    Ok(())
}

fn match_live(mut live: CliLiveLogin, profiles: &[CliAccountProfile]) -> CliLiveLogin {
    if let Some(key) = live.identity_key.as_deref() {
        live.matched_profile_id = profiles
            .iter()
            .find(|profile| profile.provider == live.provider && profile.identity_key == key)
            .map(|profile| profile.id.clone());
    }
    live
}

fn apply_grok_snapshot_status(
    profile: &mut CliAccountProfile, stored: Option<&snapshot::GrokSnapshot>, history: &GrokHistory,
) {
    // Only a rejected issuance in the actual saved document blocks Grok.
    // Registry timestamps and Claude ownership flags are legacy metadata here.
    profile.needs_relogin = stored.is_some_and(|stored| {
        stored.provider == CliProvider::Grok
            && history.snapshot_was_rejected(&stored.grok_auth_text, &profile.identity_key)
    });
    profile.refresh_rejected_at = None;
    profile.foreign_token_owner = None;
}

fn refreshed_profiles(base: &Path, profiles: &[CliAccountProfile], grok_history: &GrokHistory) -> Vec<CliAccountProfile> {
    profiles
        .iter()
        .cloned()
        .map(|mut profile| {
            if profile.provider == CliProvider::Grok {
                let stored = match snapshot::load(base, &profile.id) {
                    Ok(snapshot::StoredSnapshot::Grok(stored)) => Some(stored),
                    _ => None,
                };
                apply_grok_snapshot_status(&mut profile, stored.as_ref(), grok_history);
                return profile;
            }
            if profile.provider == CliProvider::Claude {
                profile.needs_relogin = match snapshot::load(base, &profile.id) {
                    Ok(snapshot::StoredSnapshot::Claude(stored))
                        if stored.provider == CliProvider::Claude =>
                    {
                        claude::needs_relogin(&stored.credentials_text)
                    }
                    _ => true,
                };
            }
            profile.needs_relogin |= profile.refresh_rejected_at.is_some();
            profile.needs_relogin |= profile.foreign_token_owner.is_some();
            profile
        })
        .collect()
}

pub fn list(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
) -> Result<CliAccountsSnapshot, String> {
    let file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let grok_history = if file.profiles.iter().any(|profile| profile.provider == CliProvider::Grok) {
        GrokHistory::read(base)
    } else {
        GrokHistory::default()
    };
    let profiles = refreshed_profiles(base, &file.profiles, &grok_history);
    let live = vec![
        match_live(claude::read_live_identity(claude_paths), &profiles),
        match_live(codex::read_live_identity(codex_paths), &profiles),
    ];
    let orphans = snapshot::list_orphans(base, &file.profiles)
        .map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    Ok(CliAccountsSnapshot {
        #[cfg(any(windows, test))]
        grok_history,
        profiles,
        live,
        active: file.active,
        orphans,
        backup_root: snapshot::backup_root(base).display().to_string(),
        generated_at: Utc::now().to_rfc3339(),
    })
}

pub(crate) fn list_with_grok(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: &grok::GrokPaths,
) -> Result<CliAccountsSnapshot, String> {
    let file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let grok_history = GrokHistory::read(base);
    let profiles = refreshed_profiles(base, &file.profiles, &grok_history);
    let live = vec![
        match_live(claude::read_live_identity(claude_paths), &profiles),
        match_live(codex::read_live_identity(codex_paths), &profiles),
        match_live(grok::read_live_identity(grok_paths), &profiles),
    ];
    let orphans = snapshot::list_orphans(base, &file.profiles)
        .map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    Ok(CliAccountsSnapshot {
        #[cfg(any(windows, test))]
        grok_history,
        profiles,
        live,
        active: file.active,
        orphans,
        backup_root: snapshot::backup_root(base).display().to_string(),
        generated_at: Utc::now().to_rfc3339(),
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ClaudeLiveFiling {
    Claimed,
    ToOwner { profile_id: String, owner: TokenOwner },
    ForeignUnregistered(TokenOwner),
    Unverified,
}

/// On September 13, a CLI running as X rewrote tokens while the name stayed P.
/// Different processes write the two files: filing by name alone poisons P's copy.
pub(crate) fn classify_claude_live(
    claimed_identity: &str,
    credentials_text: &str,
    profiles: &[CliAccountProfile],
    lookup: OwnerLookup,
) -> ClaudeLiveFiling {
    let owner = token_owner::claude_access_token(credentials_text).and_then(|token| lookup(&token));
    match token_owner::verdict(claimed_identity, owner.as_ref()) {
        OwnerVerdict::Matches => ClaudeLiveFiling::Claimed,
        OwnerVerdict::Unverified => ClaudeLiveFiling::Unverified,
        OwnerVerdict::Foreign(owner) => {
            match profiles.iter().find(|profile| profile.provider == CliProvider::Claude
                && profile.identity_key == owner.account_uuid) {
                Some(profile) => ClaudeLiveFiling::ToOwner { profile_id: profile.id.clone(), owner },
                None => ClaudeLiveFiling::ForeignUnregistered(owner),
            }
        }
    }
}

/// What became of a verified login handed to its owner's saved copy.
pub(crate) enum OwnerFiling {
    Replaced,
    /// The copy holds a login renewed in the app; it waits for its switch.
    KeptNewer,
}

/// Keep the owner's original identity bytes; only the verified credentials move.
/// The destination must itself name the owner: otherwise the move would pair
/// the owner's tokens with somebody else's name, the very split being repaired.
fn replace_claude_credentials(
    base: &Path,
    profile_id: &str,
    owner_uuid: &str,
    credentials_text: &str,
) -> Result<OwnerFiling, String> {
    let profile = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?
        .profiles.into_iter().find(|profile| profile.id == profile_id)
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    let mut stored = snapshot::load(base, profile_id)?;
    snapshot::metadata_from_stored(profile_id, &stored, false)?;
    match &mut stored {
        snapshot::StoredSnapshot::Claude(stored)
            if stored.provider == CliProvider::Claude
                && claude_snapshot_names(stored, owner_uuid) =>
        {
            let live = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
                credentials_text: credentials_text.to_string(),
                ..stored.clone()
            });
            // Claude's login says when it ends, so no file times are needed.
            if snapshot::saved_login_is_newer(base, &profile, &live, &[]) {
                return Ok(OwnerFiling::KeptNewer);
            }
            stored.credentials_text = credentials_text.to_string();
            stored.captured_at = Utc::now().to_rfc3339();
        }
        _ => return Err(ERR_SNAPSHOT_PROVIDER_MISMATCH.to_string()),
    }
    snapshot::save(base, profile_id, &stored).map(|_| OwnerFiling::Replaced)
}

// capture reads the name more than once. If another process changes it in
// between, never save a snapshot whose identity bytes disagree with its filing key.
fn claude_snapshot_names(stored: &snapshot::ClaudeSnapshot, identity: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(&stored.oauth_account_text).ok()
        .is_some_and(|account| account.get("accountUuid").and_then(serde_json::Value::as_str) == Some(identity))
}

fn clear_saved_token_flags(profile: &mut CliAccountProfile) -> bool {
    let rejected = profile.refresh_rejected_at.take().is_some();
    let foreign = profile.foreign_token_owner.take().is_some();
    rejected || foreign
}

#[derive(Clone, Copy)]
pub enum UnverifiedPolicy {
    Refuse,
    Allow,
}

pub fn capture_account(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    provider: CliProvider,
    label: Option<String>,
    lookup: OwnerLookup,
    unverified: UnverifiedPolicy,
) -> Result<CliAccountProfile, String> {
    capture_account_with_grok(base, claude_paths, codex_paths, None, provider, label, lookup, unverified)
}

pub(crate) fn capture_account_with_grok(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: Option<&grok::GrokPaths>,
    provider: CliProvider,
    label: Option<String>,
    lookup: OwnerLookup,
    unverified: UnverifiedPolicy,
) -> Result<CliAccountProfile, String> {
    let (stored, live) = match provider {
        CliProvider::Claude => {
            let (stored, live) = claude::capture(claude_paths)?;
            (snapshot::StoredSnapshot::Claude(stored), live)
        }
        CliProvider::Codex => {
            let (stored, live) = codex::capture(codex_paths)?;
            (snapshot::StoredSnapshot::Codex(stored), live)
        }
        CliProvider::Grok => {
            let (stored, live) = grok::capture(grok_paths.ok_or_else(|| ERR_LIVE_LOGIN_UNAVAILABLE.to_string())?)?;
            (snapshot::StoredSnapshot::Grok(stored), live)
        }
    };
    save_captured_account(base, stored, live, label, lookup, unverified)
}

/// File-backed and keychain-backed staging share the same registration rules.
/// The caller can capture with one credential read and pass those exact bytes.
pub(super) fn save_captured_account(
    base: &Path,
    stored: snapshot::StoredSnapshot,
    live: CliLiveLogin,
    label: Option<String>,
    lookup: OwnerLookup,
    unverified: UnverifiedPolicy,
) -> Result<CliAccountProfile, String> {
    let provider = live.provider;
    let identity = live
        .identity_key
        .clone()
        .ok_or_else(|| ERR_LIVE_IDENTITY_MISSING.to_string())?;
    if let snapshot::StoredSnapshot::Claude(stored) = &stored {
        if !claude_snapshot_names(stored, &identity) {
            return Err(ERR_LIVE_TOKEN_UNVERIFIED.to_string());
        }
        let owner = token_owner::claude_access_token(&stored.credentials_text).and_then(|token| lookup(&token));
        match token_owner::verdict(&identity, owner.as_ref()) {
            OwnerVerdict::Matches => {}
            OwnerVerdict::Foreign(_) => return Err(ERR_LIVE_TOKEN_FOREIGN.to_string()),
            OwnerVerdict::Unverified if matches!(unverified, UnverifiedPolicy::Refuse) => {
                return Err(ERR_LIVE_TOKEN_UNVERIFIED.to_string());
            }
            OwnerVerdict::Unverified => {}
        }
    }
    // Codex/Grok write identity and tokens together in one file; keep their capture path.
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let existing = file
        .profiles
        .iter()
        .find(|profile| profile.provider == provider && profile.identity_key == identity)
        .cloned();
    let id = existing
        .as_ref()
        .map(|profile| profile.id.clone())
        .unwrap_or_else(|| {
            format!(
                "{}-{}",
                match provider {
                    CliProvider::Claude => "claude",
                    CliProvider::Codex => "codex",
                    CliProvider::Grok => "grok",
                },
                &Uuid::new_v4().simple().to_string()[..8]
            )
        });
    let profile = CliAccountProfile {
        id: id.clone(),
        provider,
        label: label
            .or_else(|| existing.as_ref().map(|profile| profile.label.clone()))
            .unwrap_or_else(|| {
                live.email
                    .clone()
                    .unwrap_or_else(|| identity.chars().take(8).collect())
            }),
        email: live.email,
        identity_key: identity,
        plan: live.plan,
        org_name: live.org_name,
        captured_at: Utc::now().to_rfc3339(),
        last_switched_at: existing.and_then(|profile| profile.last_switched_at),
        needs_relogin: match &stored {
            snapshot::StoredSnapshot::Claude(stored) => {
                claude::needs_relogin(&stored.credentials_text)
            }
            snapshot::StoredSnapshot::Codex(_) => false,
            snapshot::StoredSnapshot::Grok(_) => false,
        },
        refresh_rejected_at: None,
        foreign_token_owner: None,
    };
    snapshot::save(base, &id, &stored).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    registry::upsert_by_identity_key(&mut file, profile.clone());
    registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    Ok(profile)
}

pub fn switch_account(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    provider: CliProvider,
    profile_id: &str,
    lookup: OwnerLookup,
) -> Result<CliSwitchResult, String> {
    switch_account_with_grok(base, claude_paths, codex_paths, None, provider, profile_id, lookup)
}

pub(crate) fn switch_account_with_grok(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: Option<&grok::GrokPaths>,
    provider: CliProvider,
    profile_id: &str,
    lookup: OwnerLookup,
) -> Result<CliSwitchResult, String> {
    let grok_switch = acquire_grok_switch(provider, grok_paths)?;
    let _guard = mutation_guard()?;
    switch_account_locked(base, claude_paths, codex_paths, grok_paths, grok_switch.as_ref(), provider, profile_id, lookup)
}

fn acquire_grok_switch(
    provider: CliProvider,
    paths: Option<&grok::GrokPaths>,
) -> Result<Option<grok::LockedSwitch<'_>>, String> {
    if provider == CliProvider::Grok {
        return grok::LockedSwitch::acquire(paths.expect("grok path required")).map(Some);
    }
    Ok(None)
}

fn switch_account_locked(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: Option<&grok::GrokPaths>,
    grok_switch: Option<&grok::LockedSwitch<'_>>,
    provider: CliProvider,
    profile_id: &str,
    lookup: OwnerLookup,
) -> Result<CliSwitchResult, String> {
    // Refuse before write-back, backup or registry changes: a keyring-backed
    // CLI would ignore the auth.json we are about to restore.
    if provider == CliProvider::Codex {
        codex::ensure_file_credentials_store(codex_paths)?;
    }
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let target = file
        .profiles
        .iter()
        .find(|profile| profile.id == profile_id && profile.provider == provider)
        .cloned()
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    let (live, single_file_copy) = read_single_file_login(provider, codex_paths, grok_paths)
        .unwrap_or_else(|| (claude::read_live_identity(claude_paths), None));
    let mut warnings = Vec::new();
    let mut wrote_back_to = None;
    let mut cleared_live_rejection = false;
    if live.present {
        let current = match single_file_copy {
            Some(copy) => copy,
            None => snapshot::StoredSnapshot::Claude(claude::capture(claude_paths)?.0),
        };
        if let Some(identity) = live.identity_key.clone() {
            let filing = match &current {
                snapshot::StoredSnapshot::Claude(stored) if claude_snapshot_names(stored, &identity) =>
                    classify_claude_live(&identity, &stored.credentials_text, &file.profiles, lookup),
                snapshot::StoredSnapshot::Claude(_) => ClaudeLiveFiling::Unverified,
                // Codex/Grok write the name and tokens atomically in the same file.
                _ => ClaudeLiveFiling::Claimed,
            };
            match filing {
                ClaudeLiveFiling::Claimed => {
                    if let Some(profile) = file.profiles.iter_mut()
                        .find(|profile| profile.provider == provider && profile.identity_key == identity) {
                        // A login renewed for the account in use waits in its saved copy for
                        // this switch; the live file still holds the one it replaces.
                        if !snapshot::saved_login_is_newer(base, profile, &current,
                            &paths_for(provider, claude_paths, codex_paths, grok_paths)) {
                            snapshot::save(base, &profile.id, &current)
                                .map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
                            cleared_live_rejection = clear_saved_token_flags(profile);
                            if profile.id == target.id {
                                warnings.push(WARN_ACTIVE_SNAPSHOT_REFRESHED.to_string());
                            }
                        }
                        // Also tells the caller which account was in use until now.
                        wrote_back_to = Some(profile.id.clone());
                    } else {
                        snapshot::save_orphan(base, provider, &current)
                            .map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
                        warnings.push(WARN_UNREGISTERED_LIVE_LOGIN_SAVED.to_string());
                    }
                }
                ClaudeLiveFiling::ToOwner { profile_id, owner } => {
                    let snapshot::StoredSnapshot::Claude(stored) = &current else { unreachable!() };
                    match replace_claude_credentials(base, &profile_id, &owner.account_uuid, &stored.credentials_text) {
                        Ok(OwnerFiling::Replaced) => {
                            if let Some(profile) = file.profiles.iter_mut().find(|profile| profile.id == profile_id) {
                                cleared_live_rejection = clear_saved_token_flags(profile);
                            }
                            wrote_back_to = Some(profile_id);
                            warnings.push(WARN_LIVE_TOKEN_FILED_TO_OWNER.to_string());
                        }
                        // Nothing was saved and nothing failed; still say who was in use.
                        Ok(OwnerFiling::KeptNewer) => wrote_back_to = Some(profile_id),
                        Err(_) => warnings.push(WARN_LIVE_TOKEN_NOT_SAVED.to_string()),
                    }
                }
                ClaudeLiveFiling::ForeignUnregistered(_) => {
                    warnings.push(WARN_LIVE_TOKEN_FOREIGN_UNREGISTERED.to_string());
                }
                ClaudeLiveFiling::Unverified => warnings.push(WARN_LIVE_TOKEN_NOT_SAVED.to_string()),
            }
        }
    }
    if cleared_live_rejection {
        registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    }

    let stored =
        snapshot::load(base, &target.id).map_err(|_| ERR_SNAPSHOT_UNAVAILABLE.to_string())?;
    match (&stored, provider) {
        (snapshot::StoredSnapshot::Claude(stored), CliProvider::Claude)
            if stored.provider == CliProvider::Claude =>
        {
            // The write-back above may have just cleared this flag with a verified
            // copy of the target's own tokens, so read the registry entry as it is
            // now rather than the copy taken before the write-back.
            let flagged = file
                .profiles
                .iter()
                .find(|profile| profile.id == target.id)
                .map_or(target.foreign_token_owner.is_some(), |profile| {
                    profile.foreign_token_owner.is_some()
                });
            if flagged {
                return Err(ERR_SNAPSHOT_FOREIGN.to_string());
            }
            let owner = token_owner::claude_access_token(&stored.credentials_text).and_then(|token| lookup(&token));
            if let OwnerVerdict::Foreign(owner) = token_owner::verdict(&target.identity_key, owner.as_ref()) {
                if let Some(profile) = file.profiles.iter_mut().find(|profile| profile.id == target.id) {
                    profile.foreign_token_owner = Some(ForeignTokenOwner {
                        account_uuid: owner.account_uuid,
                        email: owner.email,
                        detected_at: Utc::now().to_rfc3339(),
                    });
                }
                registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
                return Err(ERR_SNAPSHOT_FOREIGN.to_string());
            }
            serde_json::from_str::<serde_json::Value>(&stored.credentials_text)
                .map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
            if claude::needs_relogin(&stored.credentials_text) {
                return Err(ERR_NEEDS_RELOGIN.to_string());
            }
        }
        (snapshot::StoredSnapshot::Codex(stored), CliProvider::Codex)
            if stored.provider == CliProvider::Codex =>
        {
            let value: serde_json::Value = serde_json::from_str(&stored.auth_text)
                .map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
            if value.get("tokens").is_none() {
                return Err(ERR_SNAPSHOT_INVALID.to_string());
            }
            refuse_foreign_copy(codex::identity_from_text(&stored.auth_text), &target)?;
        }
        (snapshot::StoredSnapshot::Grok(stored), CliProvider::Grok)
            if stored.provider == CliProvider::Grok =>
        {
            let saved_profile = file.profiles.iter_mut().find(|profile| profile.id == target.id)
                .expect("the target belongs to the loaded registry");
            apply_grok_snapshot_status(saved_profile, Some(stored), &GrokHistory::read(base));
            if saved_profile.needs_relogin {
                return Err(ERR_NEEDS_RELOGIN.to_string());
            }
            serde_json::from_str::<serde_json::Value>(&stored.grok_auth_text)
                .map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
            refuse_foreign_copy(grok::identity_from_text(&stored.grok_auth_text), &target)?;
        }
        _ => return Err(ERR_SNAPSHOT_PROVIDER_MISMATCH.to_string()),
    }

    let backup = snapshot::backup_live_files(base, &paths_for(provider, claude_paths, codex_paths, grok_paths))
        .map_err(|_| ERR_BACKUP_FAILED.to_string())?;
    match stored {
        snapshot::StoredSnapshot::Claude(stored) => claude::restore(claude_paths, &stored)?,
        snapshot::StoredSnapshot::Codex(stored) => codex::restore(codex_paths, &stored)?,
        snapshot::StoredSnapshot::Grok(stored) => grok_switch.expect("grok lock required").restore(&stored)?,
    }
    let verified = match provider {
        CliProvider::Claude => claude::read_live_identity(claude_paths),
        CliProvider::Codex => codex::read_live_identity(codex_paths),
        CliProvider::Grok => grok::read_live_identity(grok_paths.expect("grok path required")),
    };
    if verified.identity_key.as_deref() != Some(target.identity_key.as_str()) {
        warnings.push(WARN_RESTORED_IDENTITY_MISMATCH.to_string());
    }
    let now = Utc::now().to_rfc3339();
    if let Some(profile) = file
        .profiles
        .iter_mut()
        .find(|profile| profile.id == target.id)
    {
        profile.last_switched_at = Some(now);
    }
    registry::set_active(&mut file, provider, Some(target.id.clone()));
    if registry::save(base, &file).is_err() {
        warnings.push(WARN_SWITCH_METADATA_NOT_SAVED.to_string());
    }
    let profile = file
        .profiles
        .iter()
        .find(|profile| profile.id == target.id)
        .cloned()
        .unwrap_or(target);
    Ok(CliSwitchResult {
        profile,
        wrote_back_to,
        backup_dir: backup.display().to_string(),
        warnings,
    })
}

fn mutation_lock() -> &'static Mutex<()> {
    static MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    MUTATION_LOCK.get_or_init(|| Mutex::new(()))
}

fn mutation_guard() -> Result<MutexGuard<'static, ()>, String> {
    mutation_lock()
        .lock()
        .map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())
}

/// Non-blocking variant for background work that must never delay a
/// user-initiated switch: `None` means "busy, try again next tick".
fn try_mutation_guard() -> Option<MutexGuard<'static, ()>> {
    mutation_lock().try_lock().ok()
}

/// Replace credential text in a snapshot only when its refresh token still matches.
pub fn update_snapshot_tokens(
    base: &Path,
    profile_id: &str,
    provider: CliProvider,
    expected_refresh_token: &str,
    rewrite: impl FnOnce(&str) -> Result<String, String>,
) -> Result<SnapshotUpdate, String> {
    let _guard = mutation_guard()?;
    let mut stored = match snapshot::load(base, profile_id) {
        Ok(stored) => stored,
        Err(error) => {
            snapshot::validate_snapshot_id(profile_id)?;
            let path = snapshot::snapshot_dir(base).join(format!("{profile_id}.json"));
            if path.is_file() {
                return Err(error);
            }
            return Ok(SnapshotUpdate::NotFound);
        }
    };

    let text = match (&mut stored, provider) {
        (snapshot::StoredSnapshot::Claude(stored), CliProvider::Claude) => {
            let tokens = crate::usage::credentials::claude_tokens(&stored.credentials_text)?;
            if tokens.refresh_token != expected_refresh_token {
                return Ok(SnapshotUpdate::Conflict);
            }
            &mut stored.credentials_text
        }
        (snapshot::StoredSnapshot::Codex(stored), CliProvider::Codex) => {
            let tokens = crate::usage::credentials::codex_tokens(&stored.auth_text)?;
            if tokens.refresh_token.as_deref() != Some(expected_refresh_token) {
                return Ok(SnapshotUpdate::Conflict);
            }
            &mut stored.auth_text
        }
        (snapshot::StoredSnapshot::Grok(stored), CliProvider::Grok) => {
            let tokens = crate::usage::credentials::grok_tokens(&stored.grok_auth_text)?;
            if tokens.refresh_token != expected_refresh_token {
                return Ok(SnapshotUpdate::Conflict);
            }
            &mut stored.grok_auth_text
        }
        _ => return Err(ERR_SNAPSHOT_PROVIDER_MISMATCH.to_string()),
    };
    *text = rewrite(text)?;
    snapshot::save(base, profile_id, &stored).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    Ok(SnapshotUpdate::Applied)
}

pub fn claude_snapshot_access_token(base: &Path, profile_id: &str) -> Option<String> {
    match snapshot::load(base, profile_id).ok()? {
        snapshot::StoredSnapshot::Claude(stored) if stored.provider == CliProvider::Claude =>
            token_owner::claude_access_token(&stored.credentials_text),
        _ => None,
    }
}

pub(crate) fn record_foreign_token_owner(
    base: &Path,
    profile_id: &str,
    owner: &TokenOwner,
    detected_at: String,
) -> Result<(), String> {
    let _guard = mutation_guard()?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let profile = file.profiles.iter_mut().find(|profile| profile.id == profile_id)
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    profile.foreign_token_owner = Some(ForeignTokenOwner {
        account_uuid: owner.account_uuid.clone(), email: owner.email.clone(), detected_at,
    });
    registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())
}

pub(crate) fn record_refresh_rejection(
    base: &Path,
    profile_id: &str,
    rejected_at: String,
) -> Result<(), String> {
    let _guard = mutation_guard()?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let profile = file
        .profiles
        .iter_mut()
        .find(|profile| profile.id == profile_id)
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    profile.refresh_rejected_at = Some(rejected_at);
    registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())
}

pub fn list_resolved(base: &Path) -> Result<CliAccountsSnapshot, String> {
    let claude_paths = claude::ClaudePaths::resolve()?;
    let codex_paths = codex::CodexPaths::resolve()?;
    let grok_paths = grok::GrokPaths::resolve()?;
    list_with_grok(base, &claude_paths, &codex_paths, &grok_paths)
}

pub fn capture_resolved(
    base: &Path,
    provider: CliProvider,
    label: Option<String>,
) -> Result<CliAccountProfile, String> {
    let _guard = mutation_guard()?;
    let claude_paths = claude::ClaudePaths::resolve()?;
    let codex_paths = codex::CodexPaths::resolve()?;
    let grok_paths = grok::GrokPaths::resolve()?;
    capture_account_with_grok(base, &claude_paths, &codex_paths, Some(&grok_paths), provider, label, &token_owner::cached_owner, UnverifiedPolicy::Refuse)
}

pub fn switch_resolved(
    base: &Path,
    provider: CliProvider,
    profile_id: &str,
) -> Result<CliSwitchResult, String> {
    let claude_paths = claude::ClaudePaths::resolve()?;
    let codex_paths = codex::CodexPaths::resolve()?;
    let grok_paths = grok::GrokPaths::resolve()?;
    switch_pc_with_paths(base, &claude_paths, &codex_paths, &grok_paths, provider, profile_id, &token_owner::cached_owner)
}

fn switch_pc_with_paths(
    base: &Path,
    claude_paths: &claude::ClaudePaths,
    codex_paths: &codex::CodexPaths,
    grok_paths: &grok::GrokPaths,
    provider: CliProvider,
    profile_id: &str,
    lookup: OwnerLookup,
) -> Result<CliSwitchResult, String> {
    switch_account_with_grok(base, claude_paths, codex_paths, Some(grok_paths), provider, profile_id, lookup)
}

pub fn registered_profile_provider(base: &Path, profile_id: &str) -> Result<CliProvider, String> {
    registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?.profiles.into_iter()
        .find(|p| p.id == profile_id).map(|p| p.provider).ok_or_else(|| ERR_PROFILE_NOT_FOUND.into())
}

pub fn remove_resolved(base: &Path, profile_id: &str) -> Result<(), String> {
    remove_resolved_with_launch_store(base, profile_id, &launch_tokens::OsLaunchTokenStore::new(base))
}

fn remove_resolved_with_launch_store(base: &Path, profile_id: &str, secrets: &dyn launch_tokens::LaunchTokenStore) -> Result<(), String> {
    let _guard = mutation_guard()?;
    snapshot::validate_snapshot_id(profile_id).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let provider = file.profiles.iter().find(|profile| profile.id == profile_id)
        .map(|profile| profile.provider).ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    registry::remove_profile(&mut file, profile_id);
    if provider == CliProvider::Claude {
        let recorded = launch_tokens::status_all(base).map_err(|_| ERR_REMOVE_FAILED.to_string())?.iter().any(|record| record.profile_id == profile_id);
        let removal = launch_tokens::remove_locked(base, secrets, profile_id);
        if recorded { removal.map_err(|_| ERR_REMOVE_FAILED.to_string())?; }
    }
    registry::save(base, &file).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
    snapshot::remove(base, profile_id).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
    Ok(())
}

pub fn rename_resolved(
    base: &Path,
    profile_id: &str,
    label: String,
) -> Result<CliAccountProfile, String> {
    let _guard = mutation_guard()?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    if !registry::rename_profile(&mut file, profile_id, label) {
        return Err(ERR_PROFILE_NOT_FOUND.to_string());
    }
    let profile = file
        .profiles
        .iter()
        .find(|profile| profile.id == profile_id)
        .cloned()
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    registry::save(base, &file).map_err(|_| ERR_RENAME_FAILED.to_string())?;
    Ok(profile)
}

/// The identity a registered profile stands for.
///
/// An isolated re-login needs it up front: the staging directory is only
/// allowed to become this profile's snapshot, and nothing else.
pub fn profile_identity_key(
    base: &Path,
    provider: CliProvider,
    profile_id: &str,
) -> Result<String, String> {
    registry::load(base)
        .map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?
        .profiles
        .iter()
        .find(|profile| profile.id == profile_id && profile.provider == provider)
        .map(|profile| profile.identity_key.clone())
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())
}

/// Restore profiles that the retired-account path deleted before it was removed.
/// Runs once at startup. Returns the ids it restored.
pub fn rescue_rejected_snapshots(base: &Path) -> Result<Vec<String>, String> {
    let _guard = mutation_guard()?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let root = snapshot::snapshot_dir(base);
    let mut restored = Vec::new();

    for (id, archived_path) in snapshot::list_rejected(base)? {
        let live_path = root.join(format!("{id}.json"));
        if live_path.exists() || file.profiles.iter().any(|profile| profile.id == id) {
            continue;
        }
        let Ok(text) = fs::read_to_string(&archived_path) else {
            continue;
        };
        let Ok(stored) = serde_json::from_str::<snapshot::StoredSnapshot>(&text) else {
            continue;
        };
        let Ok(metadata) = snapshot::metadata_from_stored(&id, &stored, false) else {
            continue;
        };
        let (Some(provider), Some(identity_key), Some(captured_at)) = (
            metadata.provider,
            metadata.identity_key,
            metadata.captured_at,
        ) else {
            continue;
        };
        if file
            .profiles
            .iter()
            .any(|profile| profile.provider == provider && profile.identity_key == identity_key)
        {
            continue;
        }
        let Ok(modified) = fs::metadata(&archived_path).and_then(|metadata| metadata.modified())
        else {
            continue;
        };
        let rejected_at: DateTime<Utc> = modified.into();
        // Skip rather than abort: returning here would strand every archive
        // already renamed in this pass outside the registry, and the next run
        // would skip them for having a live snapshot name.
        if let Err(error) = fs::rename(&archived_path, &live_path) {
            crate::diag_warn!(
                "cli_accounts",
                "failed to restore rejected snapshot {id}: {error}"
            );
            continue;
        }
        file.profiles.push(CliAccountProfile {
            id: id.clone(),
            provider,
            label: metadata
                .email
                .clone()
                .unwrap_or_else(|| identity_key.chars().take(8).collect()),
            email: metadata.email,
            identity_key,
            plan: metadata.plan,
            org_name: metadata.org_name,
            captured_at,
            last_switched_at: None,
            needs_relogin: true,
            refresh_rejected_at: Some(rejected_at.to_rfc3339()),
            foreign_token_owner: None,
        });
        restored.push(id);
    }

    if !restored.is_empty() {
        registry::save(base, &file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    }
    Ok(restored)
}

fn resolve_orphan_inner(
    base: &Path,
    orphan_id: &str,
    action: CliOrphanAction,
    label: Option<String>,
) -> Result<Option<CliAccountProfile>, String> {
    let _guard = mutation_guard()?;
    let mut file = registry::load(base).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    if file.profiles.iter().any(|profile| profile.id == orphan_id) {
        return Err(ERR_ORPHAN_INVALID.to_string());
    }
    match action {
        CliOrphanAction::Discard => {
            snapshot::discard_orphan(base, orphan_id)?;
            Ok(None)
        }
        CliOrphanAction::Register => {
            let stored = snapshot::load_orphan(base, orphan_id)?;
            let metadata = snapshot::metadata_for_orphan(orphan_id, &stored)?;
            let provider = metadata
                .provider
                .ok_or_else(|| ERR_ORPHAN_INVALID.to_string())?;
            let identity_key = metadata
                .identity_key
                .clone()
                .ok_or_else(|| ERR_ORPHAN_INVALID.to_string())?;
            if file
                .profiles
                .iter()
                .any(|profile| profile.provider == provider && profile.identity_key == identity_key)
            {
                return Err(ERR_ORPHAN_IDENTITY_ALREADY_REGISTERED.to_string());
            }
            let profile = CliAccountProfile {
                id: orphan_id.to_string(),
                provider,
                label: label.unwrap_or_else(|| {
                    metadata
                        .email
                        .clone()
                        .unwrap_or_else(|| identity_key.chars().take(8).collect())
                }),
                email: metadata.email,
                identity_key,
                plan: metadata.plan,
                org_name: metadata.org_name,
                captured_at: metadata
                    .captured_at
                    .unwrap_or_else(|| Utc::now().to_rfc3339()),
                last_switched_at: None,
                needs_relogin: metadata.needs_relogin,
                refresh_rejected_at: None,
                foreign_token_owner: None,
            };
            registry::upsert_by_identity_key(&mut file, profile.clone());
            registry::save(base, &file).map_err(|_| ERR_ORPHAN_MANAGE_FAILED.to_string())?;
            Ok(Some(profile))
        }
    }
}

#[tauri::command(async)]
pub async fn resolve_cli_account_orphan(
    app: AppHandle,
    orphan_id: String,
    action: CliOrphanAction,
    label: Option<String>,
) -> Result<Option<CliAccountProfile>, String> {
    let default_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
    let base = crate::test_profile::app_data_dir_from(default_dir);
    let profile = resolve_orphan_inner(&base, &orphan_id, action, label)?;
    if let Some(profile) = &profile {
        let _ = app.emit("tab-account-evidence-updated", serde_json::json!({ "profile_id": profile.id }));
    }
    Ok(profile)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod fake_cli_tests;
