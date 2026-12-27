//! Gemini (agy) accounts: register the agy login and switch between saved ones.
//!
//! agy keeps its whole login in one Windows credential, `gemini:antigravity`
//! (a JSON document with the OAuth token, `auth_method` and `id_token_email`).
//! There is no file to copy, so this module saves that credential per account
//! and writes a saved one back to switch. It deliberately stays outside
//! `CliProvider`: Gemini has no isolated login (agy always writes the same
//! credential), no per-tab account and no automatic switching (plan rule 11).
//!
//! The registry lives in its own file and the credential text in its own
//! snapshot directory, so the Claude/Codex/Grok files are never touched.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::{
    atomic::write_atomic, mutation_guard, ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED,
    ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED, ERR_REMOVE_FAILED, ERR_RENAME_FAILED,
    ERR_RESTORE_FAILED, ERR_SNAPSHOT_INVALID, ERR_SNAPSHOT_UNAVAILABLE,
};

/// The credential agy reads and writes (CredReadW name, generic type).
#[cfg_attr(not(windows), allow(dead_code))]
pub const GEMINI_TARGET: &str = "gemini:antigravity";
/// The only sign-in agy writes for a Google account (read from a real
/// credential on 2026-12-02). Other methods are not registered or switched.
const SIGN_IN_METHODS: [&str; 1] = ["consumer"];
const REGISTRY_FILE: &str = "gemini_accounts.json";
const SNAPSHOT_DIR: &str = "gemini_account_snapshots";
const BACKUP_FILE: &str = "gemini_credential.json";
/// Gemini keeps its own backups: the shared folder rotates every provider's
/// backups together, which would delete removed accounts' saved logins.
const BACKUP_DIR: &str = "gemini_account_backups";
const REMOVED_DIR: &str = "removed";
const RETIRED_DIR: &str = "_old";
const KEEP_SWITCH_BACKUPS: usize = 20;

/// Held by a switch and by the usage poller while the `agy` it started may be
/// refreshing the token. Without it, an agy that read the previous account
/// before the switch could write that account's login back after the switch
/// had been checked and reported as done. agy sessions the user runs are not
/// covered (the switch warning names them).
pub(crate) static CREDENTIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Switches and usage reads queued for the lock. The long `agy models` read
/// gives it up to them.
static CREDENTIAL_WAITERS: AtomicUsize = AtomicUsize::new(0);

struct Queued;

impl Queued {
    fn new() -> Self {
        CREDENTIAL_WAITERS.fetch_add(1, Ordering::SeqCst);
        Queued
    }
}

impl Drop for Queued {
    fn drop(&mut self) {
        CREDENTIAL_WAITERS.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) async fn lock_credential() -> tokio::sync::MutexGuard<'static, ()> {
    let _queued = Queued::new();
    CREDENTIAL_LOCK.lock().await
}

fn blocking_lock_credential() -> tokio::sync::MutexGuard<'static, ()> {
    let _queued = Queued::new();
    CREDENTIAL_LOCK.blocking_lock()
}

pub(crate) fn credential_wanted() -> bool {
    CREDENTIAL_WAITERS.load(Ordering::SeqCst) > 0
}

pub const ERR_GEMINI_UNSUPPORTED: &str = "cli_account.error.gemini_unsupported";
pub const ERR_GEMINI_TRIAL: &str = "cli_account.error.gemini_trial";
pub const ERR_GEMINI_CREDENTIAL_UNREADABLE: &str = "cli_account.error.gemini_credential_unreadable";
pub const ERR_GEMINI_IDENTITY_INVALID: &str = "cli_account.error.gemini_identity_invalid";
pub const ERR_GEMINI_SWITCH_ROLLED_BACK: &str = "cli_account.error.gemini_switch_rolled_back";
pub const ERR_GEMINI_REMOVE_ACTIVE: &str = "cli_account.error.gemini_remove_active";
pub const ERR_GEMINI_CREDENTIAL_EXTRAS: &str = "cli_account.error.gemini_credential_extras";

/// One stored copy of the credential. Never derive Debug: it holds tokens.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecord {
    /// The credential blob as agy wrote it (UTF-8 JSON text).
    pub text: String,
    /// The credential's user name and persistence, written back unchanged.
    pub user_name: String,
    pub persist: u32,
    /// Kept so a written-back copy matches what agy wrote.
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub target_alias: Option<String>,
}

impl std::fmt::Debug for CredentialRecord {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("CredentialRecord(<redacted>)")
    }
}

pub trait CredentialStore: Send {
    /// `Ok(None)` when agy is not signed in (no credential).
    fn read(&self) -> Result<Option<CredentialRecord>, String>;
    fn write(&self, record: &CredentialRecord) -> Result<(), String>;
    /// Remove agy's credential (only to undo a switch made while signed out).
    fn delete(&self) -> Result<(), String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub email: String,
    /// The lower-cased email; agy's credential carries no other account id.
    pub key: String,
}

/// Name the account a credential belongs to, refusing anything that is not a
/// complete agy Google sign-in.
pub fn identity(text: &str) -> Result<Identity, String> {
    let value = super::grok::parse_document(text).map_err(|_| ERR_GEMINI_IDENTITY_INVALID.to_string())?;
    let token = value.get("token").filter(|token| token.is_object());
    let filled = |value: Option<&Value>| value.and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty());
    let method = value.get("auth_method").and_then(Value::as_str);
    let email = value.get("id_token_email").and_then(Value::as_str).map(str::trim).unwrap_or_default();
    if !token.is_some_and(|token| filled(token.get("access_token")) && filled(token.get("refresh_token")))
        || !method.is_some_and(|method| SIGN_IN_METHODS.contains(&method))
        || !email.contains('@')
        || email.len() > 320
    {
        return Err(ERR_GEMINI_IDENTITY_INVALID.to_string());
    }
    let secrets = token.into_iter().flat_map(|token| ["access_token", "refresh_token"]
        .into_iter().filter_map(|name| token.get(name).and_then(Value::as_str)));
    // The account name must never carry a token into the screen or logs.
    if secrets.into_iter().any(|secret| email.contains(secret)) {
        return Err(ERR_GEMINI_IDENTITY_INVALID.to_string());
    }
    Ok(Identity { email: email.to_string(), key: email.to_lowercase() })
}

#[derive(Clone, Serialize, Deserialize)]
pub struct GeminiProfile {
    pub id: String,
    pub label: String,
    pub email: String,
    pub identity_key: String,
    pub captured_at: String,
    #[serde(default)]
    pub last_switched_at: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct RegistryFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    profiles: Vec<GeminiProfile>,
}

#[derive(Serialize, Deserialize)]
struct StoredCredential {
    version: u32,
    captured_at: String,
    gemini_credential: CredentialRecord,
}

#[derive(Serialize, Clone)]
pub struct GeminiLive {
    pub present: bool,
    pub email: Option<String>,
    pub matched_profile_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct GeminiAccounts {
    pub profiles: Vec<GeminiProfile>,
    pub live: GeminiLive,
    pub supported: bool,
}

#[derive(Serialize)]
pub struct GeminiSwitchResult {
    pub profile: GeminiProfile,
    pub backup_dir: String,
}

fn registry_path(base: &Path) -> PathBuf {
    base.join(REGISTRY_FILE)
}

fn load_registry(base: &Path) -> Result<RegistryFile, String> {
    let path = registry_path(base);
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|_| ERR_ACCOUNTS_UNAVAILABLE.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RegistryFile::default()),
        Err(_) => Err(ERR_ACCOUNTS_UNAVAILABLE.to_string()),
    }
}

fn save_registry(base: &Path, file: &RegistryFile) -> Result<(), String> {
    let text = serde_json::to_string_pretty(file).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    write_atomic(&registry_path(base), text.as_bytes()).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("gemini-").is_some_and(|rest| {
        rest.len() == 32 && rest.chars().all(|character| character.is_ascii_hexdigit())
    })
}

fn snapshot_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(ERR_SNAPSHOT_INVALID.to_string());
    }
    Ok(base.join(SNAPSHOT_DIR).join(format!("{id}.json")))
}

fn save_snapshot(base: &Path, id: &str, record: &CredentialRecord) -> Result<(), String> {
    let stored = StoredCredential { version: 1, captured_at: Utc::now().to_rfc3339(), gemini_credential: record.clone() };
    let text = serde_json::to_string(&stored).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())?;
    write_atomic(&snapshot_path(base, id)?, text.as_bytes()).map_err(|_| ERR_REGISTRY_SAVE_FAILED.to_string())
}

fn load_snapshot(base: &Path, id: &str) -> Result<CredentialRecord, String> {
    let text = fs::read_to_string(snapshot_path(base, id)?).map_err(|_| ERR_SNAPSHOT_UNAVAILABLE.to_string())?;
    let stored: StoredCredential = serde_json::from_str(&text).map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
    Ok(stored.gemini_credential)
}

/// Keep the saved copy of whoever is signed in now, registering a login that
/// belongs to no account yet. Returns the live view. Never switches.
fn file_live(base: &Path, file: &mut RegistryFile, live: Result<Option<CredentialRecord>, String>) -> Result<GeminiLive, String> {
    let blank = GeminiLive { present: false, email: None, matched_profile_id: None, error: None };
    let record = match live {
        Ok(Some(record)) => record,
        Ok(None) => return Ok(blank),
        Err(error) => return Ok(GeminiLive { error: Some(error), ..blank }),
    };
    let identity = match identity(&record.text) {
        Ok(identity) => identity,
        Err(error) => return Ok(GeminiLive { present: true, error: Some(error), ..blank }),
    };
    let id = match file.profiles.iter().find(|profile| profile.identity_key == identity.key) {
        Some(profile) => {
            // agy refreshes the access token about hourly; keep the newest copy.
            if load_snapshot(base, &profile.id).ok().as_ref() != Some(&record) {
                save_snapshot(base, &profile.id, &record)?;
            }
            profile.id.clone()
        }
        None => {
            let id = format!("gemini-{}", Uuid::new_v4().simple());
            save_snapshot(base, &id, &record)?;
            file.profiles.push(GeminiProfile {
                id: id.clone(),
                label: identity.email.clone(),
                email: identity.email.clone(),
                identity_key: identity.key.clone(),
                captured_at: Utc::now().to_rfc3339(),
                last_switched_at: None,
            });
            save_registry(base, file)?;
            id
        }
    };
    Ok(GeminiLive { present: true, email: Some(identity.email), matched_profile_id: Some(id), error: None })
}

pub fn list(base: &Path, store: &dyn CredentialStore) -> Result<GeminiAccounts, String> {
    let _guard = mutation_guard()?;
    let mut file = load_registry(base)?;
    let live = file_live(base, &mut file, store.read())?;
    Ok(GeminiAccounts { profiles: file.profiles, live, supported: true })
}

pub fn unsupported(reason: &str) -> GeminiAccounts {
    GeminiAccounts {
        profiles: Vec::new(),
        live: GeminiLive { present: false, email: None, matched_profile_id: None, error: Some(reason.into()) },
        supported: false,
    }
}

fn backup_root(base: &Path) -> PathBuf {
    base.join(BACKUP_DIR)
}

/// A new switch backup folder; only switch backups rotate, never removals.
fn new_backup_dir(base: &Path) -> Result<PathBuf, String> {
    let root = backup_root(base);
    let stamp = Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let dir = root.join(format!("{stamp}-{}", &Uuid::new_v4().simple().to_string()[..8]));
    fs::create_dir_all(&dir).map_err(|_| ERR_BACKUP_FAILED.to_string())?;
    let mut dirs: Vec<_> = fs::read_dir(&root).map_err(|_| ERR_BACKUP_FAILED.to_string())?
        .flatten().map(|entry| entry.path())
        .filter(|path| path.is_dir() && path.file_name().is_some_and(|name| name != REMOVED_DIR && name != RETIRED_DIR))
        .collect();
    dirs.sort();
    // Older switch backups move aside; nothing that holds a login is deleted.
    let retired = root.join(RETIRED_DIR);
    for old in dirs.iter().take(dirs.len().saturating_sub(KEEP_SWITCH_BACKUPS)) {
        if let Some(name) = old.file_name() {
            let _ = fs::create_dir_all(&retired);
            let _ = fs::rename(old, retired.join(name));
        }
    }
    Ok(dir)
}

fn backup(base: &Path, live: Option<&CredentialRecord>) -> Result<PathBuf, String> {
    let dir = new_backup_dir(base)?;
    let text = match live {
        Some(record) => serde_json::to_string(record),
        None => serde_json::to_string(&serde_json::json!({ "absent": true })),
    }
    .map_err(|_| ERR_BACKUP_FAILED.to_string())?;
    write_atomic(&dir.join(BACKUP_FILE), text.as_bytes()).map_err(|_| ERR_BACKUP_FAILED.to_string())?;
    Ok(dir)
}

pub fn switch(base: &Path, store: &dyn CredentialStore, profile_id: &str) -> Result<GeminiSwitchResult, String> {
    // Called on a blocking thread (never inside the async runtime). Wait for
    // the agy the usage poller started (up to AGY_REFRESH_TIMEOUT) before
    // taking the guard every provider's account change shares.
    let _credential = blocking_lock_credential();
    let _guard = mutation_guard()?;
    let mut file = load_registry(base)?;
    let target = file.profiles.iter().find(|profile| profile.id == profile_id).cloned()
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    if identity(&load_snapshot(base, &target.id)?.text)?.key != target.identity_key {
        return Err(ERR_SNAPSHOT_INVALID.to_string());
    }
    let current = store.read().map_err(|_| ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string())?;
    if current.as_ref().and_then(|record| identity(&record.text).ok()).is_some_and(|live| live.key == target.identity_key) {
        // Already signed in: writing the saved copy back could only replace
        // agy's newer token with an older one.
        return Ok(GeminiSwitchResult { profile: target, backup_dir: String::new() });
    }
    // Save the signed-in account's newest tokens before replacing them.
    file_live(base, &mut file, Ok(current.clone()))?;
    let wanted = load_snapshot(base, &target.id)?;
    let backup_dir = backup(base, current.as_ref())?;
    let restore_previous = || match &current {
        Some(previous) => store.write(previous),
        None => store.delete(),
    };
    let written = store.write(&wanted).ok()
        .and_then(|_| store.read().ok().flatten())
        .and_then(|record| identity(&record.text).ok());
    if written.as_ref().map(|identity| identity.key.as_str()) != Some(target.identity_key.as_str()) {
        return Err(match restore_previous() {
            Ok(()) => ERR_GEMINI_SWITCH_ROLLED_BACK,
            Err(_) => ERR_RESTORE_FAILED,
        }.to_string());
    }
    let now = Utc::now().to_rfc3339();
    let profile = file.profiles.iter_mut().find(|profile| profile.id == target.id)
        .expect("the target belongs to the loaded registry");
    profile.last_switched_at = Some(now);
    let profile = profile.clone();
    // The switch already took effect; a lost timestamp must not report failure.
    if save_registry(base, &file).is_err() {
        crate::diag::log("[cli_accounts] gemini switch kept; last_switched_at not saved");
    }
    Ok(GeminiSwitchResult { profile, backup_dir: backup_dir.display().to_string() })
}

pub fn rename(base: &Path, profile_id: &str, label: &str) -> Result<GeminiProfile, String> {
    let _guard = mutation_guard()?;
    let label = label.trim();
    if label.is_empty() || label.chars().count() > 80 {
        return Err(ERR_RENAME_FAILED.to_string());
    }
    let mut file = load_registry(base)?;
    let profile = file.profiles.iter_mut().find(|profile| profile.id == profile_id)
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    profile.label = label.to_string();
    let profile = profile.clone();
    save_registry(base, &file).map_err(|_| ERR_RENAME_FAILED.to_string())?;
    Ok(profile)
}

/// Forget an account. Its saved credential moves into a backup directory
/// instead of being deleted, and agy's own credential is left alone.
pub fn remove(base: &Path, store: &dyn CredentialStore, profile_id: &str) -> Result<(), String> {
    let _guard = mutation_guard()?;
    let mut file = load_registry(base)?;
    let target = file.profiles.iter().find(|profile| profile.id == profile_id).cloned()
        .ok_or_else(|| ERR_PROFILE_NOT_FOUND.to_string())?;
    // The signed-in account would be registered again by the next listing.
    let live = store.read().ok().flatten().and_then(|record| identity(&record.text).ok());
    if live.is_some_and(|live| live.key == target.identity_key) {
        return Err(ERR_GEMINI_REMOVE_ACTIVE.to_string());
    }
    file.profiles.retain(|profile| profile.id != profile_id);
    let saved = snapshot_path(base, profile_id).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
    if saved.is_file() {
        let dir = backup_root(base).join(REMOVED_DIR);
        fs::create_dir_all(&dir).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
        let stamp = Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
        fs::rename(&saved, dir.join(format!("{stamp}-{profile_id}.json"))).map_err(|_| ERR_REMOVE_FAILED.to_string())?;
    }
    save_registry(base, &file).map_err(|_| ERR_REMOVE_FAILED.to_string())
}

#[cfg(windows)]
pub struct WindowsCredentialStore {
    target: Vec<u16>,
}

#[cfg(windows)]
impl WindowsCredentialStore {
    pub fn new(target: &str) -> Self {
        Self { target: target.encode_utf16().chain(std::iter::once(0)).collect() }
    }
}

#[cfg(windows)]
impl CredentialStore for WindowsCredentialStore {
    fn read(&self) -> Result<Option<CredentialRecord>, String> {
        use windows::core::{HRESULT, PCWSTR};
        use windows::Win32::Foundation::ERROR_NOT_FOUND;
        use windows::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};

        struct Owned(*mut CREDENTIALW);
        impl Drop for Owned {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { CredFree(self.0.cast()) };
                }
            }
        }
        let mut owned = Owned(std::ptr::null_mut());
        let read = unsafe { CredReadW(PCWSTR(self.target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut owned.0) };
        if let Err(error) = read {
            return if error.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) {
                Ok(None)
            } else {
                Err(ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string())
            };
        }
        let value = unsafe { owned.0.as_ref() }.ok_or_else(|| ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string())?;
        if value.CredentialBlob.is_null() || value.CredentialBlobSize == 0 {
            return Err(ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string());
        }
        let blob = unsafe { std::slice::from_raw_parts(value.CredentialBlob, value.CredentialBlobSize as usize) };
        let text = String::from_utf8(blob.to_vec()).map_err(|_| ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string())?;
        if value.AttributeCount != 0 {
            // Attributes cannot be written back faithfully; refuse to save.
            return Err(ERR_GEMINI_CREDENTIAL_EXTRAS.to_string());
        }
        let wide = |text: windows::core::PWSTR| -> Result<Option<String>, String> {
            if text.is_null() { return Ok(None); }
            unsafe { text.to_string() }.map(Some).map_err(|_| ERR_GEMINI_CREDENTIAL_UNREADABLE.to_string())
        };
        Ok(Some(CredentialRecord {
            text,
            user_name: wide(value.UserName)?.unwrap_or_default(),
            persist: value.Persist.0,
            comment: wide(value.Comment)?,
            target_alias: wide(value.TargetAlias)?,
        }))
    }

    fn write(&self, record: &CredentialRecord) -> Result<(), String> {
        use windows::core::PWSTR;
        use windows::Win32::Security::Credentials::{CredWriteW, CREDENTIALW, CRED_PERSIST, CRED_TYPE_GENERIC};

        let mut target = self.target.clone();
        let mut user: Vec<u16> = record.user_name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut blob = record.text.as_bytes().to_vec();
        let wide = |text: &Option<String>| text.as_ref().map(|text| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>());
        let mut comment = wide(&record.comment);
        let mut alias = wide(&record.target_alias);
        let pointer = |text: &mut Option<Vec<u16>>| text.as_mut().map_or(PWSTR::null(), |text| PWSTR(text.as_mut_ptr()));
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_mut_ptr()),
            CredentialBlobSize: u32::try_from(blob.len()).map_err(|_| ERR_RESTORE_FAILED.to_string())?,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST(record.persist),
            UserName: if record.user_name.is_empty() { PWSTR::null() } else { PWSTR(user.as_mut_ptr()) },
            Comment: pointer(&mut comment),
            TargetAlias: pointer(&mut alias),
            ..Default::default()
        };
        unsafe { CredWriteW(&credential, 0) }.map_err(|_| ERR_RESTORE_FAILED.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        use windows::core::PCWSTR;
        use windows::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
        unsafe { CredDeleteW(PCWSTR(self.target.as_ptr()), CRED_TYPE_GENERIC, 0) }
            .map_err(|_| ERR_RESTORE_FAILED.to_string())
    }
}

/// The real store on Windows; elsewhere agy's login lives in another store.
pub fn native_store() -> Option<Box<dyn CredentialStore>> {
    #[cfg(windows)]
    {
        Some(Box::new(WindowsCredentialStore::new(GEMINI_TARGET)))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(test)]
#[path = "gemini_tests.rs"]
mod tests;
