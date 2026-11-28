use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::cli_accounts::{
    grok::{self, EntryPurpose, GrokPaths, SelectionError, GROK_SCOPE_PREFIX},
    json_splice::{find_top_level_member, replace_top_level_member},
};
use crate::util::atomic_write::{self, AtomicWrite, DiskStamp};

use super::super::refresh::RefreshedGrok;

const SIX_HOURS: i64 = 6 * 60 * 60;
const THIRTY_MINUTES: i64 = 30 * 60;

/// Issuance claims are independent of the pathname and the file's identity.
/// For legacy JWTs the file's effective expiry distinguishes fresh logins.
#[derive(Clone, Deserialize, PartialEq, Eq, Hash, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Generation {
    scope: String,
    pub(super) user_id: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    iat: Option<i64>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    exp: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    legacy_expires_at: Option<DateTime<Utc>>,
}

impl Generation {
    pub(super) fn has_recognized_identifiers(&self) -> bool {
        self.scope.strip_prefix(GROK_SCOPE_PREFIX).is_some_and(grok::identifier_shape)
            && grok::identifier_shape(&self.user_id)
    }
}

#[derive(Debug)]
pub(super) enum ClaimError {
    Missing,
    UnverifiedIssuer,
    UnverifiedIdentifier,
}

#[derive(Debug)]
pub(super) enum ReadError {
    Claims(ClaimError),
    Io(io::Error),
}

impl From<io::Error> for ReadError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Grant {
    pub(super) generation: Generation,
    pub(super) client_id: String,
    pub(super) refresh_token: String,
    issued_at: i64,
    pub(super) expires_at: i64,
}

impl Grant {
    fn read(document: &Value) -> Result<Self, ClaimError> {
        let (scope, entry) = grok::select_entry(document, EntryPurpose::Refresh).map_err(|error| {
            match error {
                SelectionError::UnverifiedIssuer => ClaimError::UnverifiedIssuer,
                _ => ClaimError::Missing,
            }
        })?;
        let identity = grok::auth_string(entry, "user_id").ok_or(ClaimError::Missing)?;
        let scope_id = scope.strip_prefix(GROK_SCOPE_PREFIX).ok_or(ClaimError::UnverifiedIssuer)?;
        if !grok::identifier_is_public(identity, entry) || !grok::identifier_is_public(scope_id, entry) {
            return Err(ClaimError::UnverifiedIdentifier);
        }
        let payload = grok::auth_string(entry, "key")
            .and_then(|key| grok::decode_key_payload(key).ok()).ok_or(ClaimError::Missing)?;
        let file_expiry = match entry.get("expires_at") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_str().and_then(|text| DateTime::parse_from_rfc3339(text).ok())
                .ok_or(ClaimError::Missing)?.with_timezone(&Utc)),
        };
        // Legacy credentials can have stale file expiry alongside a newer JWT.
        let exp = payload.get("exp").and_then(Value::as_i64);
        let iat = payload.get("iat").and_then(Value::as_i64);
        let expires_at = exp.or_else(|| file_expiry.as_ref().map(DateTime::timestamp)).ok_or(ClaimError::Missing)?;
        let issued_at = iat.unwrap_or_else(|| expires_at.saturating_sub(SIX_HOURS));
        if issued_at <= 0 || issued_at >= expires_at {
            return Err(ClaimError::Missing);
        }
        let legacy_expires_at = if iat.is_none() || exp.is_none() { file_expiry } else { None };
        Ok(Self {
            generation: Generation {
                scope: scope.to_string(), user_id: identity.to_string(), iat, exp, legacy_expires_at,
            },
            client_id: grok::auth_string(entry, "oidc_client_id").ok_or(ClaimError::Missing)?.to_string(),
            refresh_token: grok::auth_string(entry, "refresh_token").ok_or(ClaimError::Missing)?.to_string(),
            issued_at,
            expires_at,
        })
    }

    pub(super) fn due(&self, now: i64) -> bool {
        now.saturating_sub(self.issued_at) >= SIX_HOURS - THIRTY_MINUTES
            && self.expires_at.saturating_sub(now) <= THIRTY_MINUTES
    }
}

pub(super) struct AuthFile {
    text: String,
    pub(super) grant: Grant,
    pub(super) disk: DiskStamp,
    pub(super) read_only: bool,
}

impl AuthFile {
    pub(super) fn read(paths: &GrokPaths) -> Option<Self> {
        Self::try_read(paths).ok().flatten()
    }

    pub(super) fn try_read(paths: &GrokPaths) -> Result<Option<Self>, ReadError> {
        let metadata = match fs::symlink_metadata(&paths.auth) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_file() || grok::is_link(&metadata) {
            return Ok(None);
        }
        let mut file = grok::open_auth_file(&paths.auth, false)?;
        let disk = DiskStamp::read(&file)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        if DiskStamp::read(&file)? != disk {
            return Ok(None);
        }
        let Ok(text) = String::from_utf8(bytes) else { return Ok(None) };
        let grant = match parse_grant(&text) {
            Ok(grant) => grant,
            Err(ClaimError::Missing) => return Ok(None),
            Err(error) => return Err(ReadError::Claims(error)),
        };
        Ok(Some(Self { text, grant, disk, read_only: metadata.permissions().readonly() }))
    }

    #[cfg(windows)]
    pub(super) fn open_for_replacement(&self, path: &Path) -> io::Result<fs::File> {
        use std::os::windows::fs::OpenOptionsExt;

        // Match ReplaceFileW's access and sharing for the file being replaced.
        const GENERIC_READ: u32 = 0x8000_0000;
        const DELETE: u32 = 0x0001_0000;
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const FILE_SHARE_ALL: u32 = 0x7;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let file = fs::File::options()
            .access_mode(GENERIC_READ | DELETE | SYNCHRONIZE)
            .share_mode(FILE_SHARE_ALL)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || grok::is_link(&metadata) || DiskStamp::read(&file)? != self.disk {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(file)
    }

    pub(super) fn replace(
        &self, path: &Path, rotation: &Rotation, prepared: &mut PreparedWrite,
        before_deadline: impl Fn() -> bool,
    ) -> Result<Option<Generation>, WriteError> {
        let scope = &self.grant.generation.scope;
        let (start, end) = find_top_level_member(&self.text, scope)
            .map_err(|_| WriteError::Invalid)?.ok_or(WriteError::Invalid)?;
        let mut entry = self.text.get(start..end).ok_or(WriteError::Invalid)?.to_owned();
        let refresh = rotation.response.refresh_token.as_deref();
        for (key, value) in [
            ("key", Some(rotation.response.access_token.as_str())),
            ("refresh_token", refresh),
            ("expires_at", Some(rotation.expiry.as_str())),
        ] {
            if let Some(value) = value {
                let encoded = serde_json::to_string(value).map_err(|_| WriteError::Invalid)?;
                entry = replace_top_level_member(&entry, key, &encoded).map_err(|_| WriteError::Invalid)?;
            }
        }
        let patched = replace_top_level_member(&self.text, scope, &entry).map_err(|_| WriteError::Invalid)?;
        let parsed = grok::parse_document(&patched).map_err(|_| WriteError::Invalid)?;
        let stored = parsed.get(scope).ok_or(WriteError::Invalid)?;
        let expected = [
            ("key", rotation.response.access_token.as_str()),
            ("refresh_token", refresh.unwrap_or(self.grant.refresh_token.as_str())),
            ("expires_at", rotation.expiry.as_str()),
        ];
        if expected.into_iter().any(|(key, value)| stored.get(key).and_then(Value::as_str) != Some(value)) {
            return Err(WriteError::Invalid);
        }
        let writer = AtomicWrite::new("Grok auth temporary file", "Grok auth replacement failed");
        #[cfg(windows)]
        let backup = prepared.backup_path();
        #[cfg(windows)]
        let writer = writer.preserve_dacl(&backup, self.disk);

        let mut expired = false;
        let result = writer.write_before_install(path, |file| {
            file.write_all(patched.as_bytes()).map_err(|_| "Grok auth temporary write failed".into())
        }, || {
            if before_deadline() {
                return Ok(());
            }
            expired = true;
            Err("Grok auth reply expired before placement".into())
        });
        if result.is_err() {
            #[cfg(windows)]
            if !fs::symlink_metadata(&backup).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
                prepared.displaced = Some(backup);
            }
            #[cfg(not(windows))]
            let _ = prepared;
            return Err(if expired { WriteError::Expired } else { WriteError::Disk });
        }
        // Publishing an issuance is independent of installing the validated reply.
        Ok(Grant::read(&parsed).ok().map(|grant| grant.generation))
    }
}

pub(super) fn parse_grant(text: &str) -> Result<Grant, ClaimError> {
    let document = grok::parse_document(text).map_err(|_| ClaimError::Missing)?;
    Grant::read(&document)
}

pub(super) struct Rotation {
    response: RefreshedGrok,
    expiry: String,
    pub(super) hold_for: Option<Duration>,
    pub(super) clock_mismatch: bool,
}

impl Rotation {
    pub(super) fn validate(response: RefreshedGrok, expected: &Grant, now: i64) -> Option<Self> {
        let claims = grok::decode_key_payload(&response.access_token).ok()?;
        let issued = claims.get("iat")?.as_i64()?;
        let expires = claims.get("exp")?.as_i64()?;
        if issued <= 0 || expires <= issued
            || claims.get("iss").and_then(Value::as_str).is_some_and(|issuer| !grok::issuer_matches(issuer))
            || response.refresh_token.as_ref().is_some_and(|token| token.trim().is_empty())
            || ["sub", "user_id"].into_iter().filter_map(|claim| claims.get(claim).and_then(Value::as_str))
                .any(|identity| identity != expected.generation.user_id)
        {
            return None;
        }
        let expiry = DateTime::<Utc>::from_timestamp(expires, 0)?.to_rfc3339_opts(SecondsFormat::Secs, true);
        let lifetime = expires.abs_diff(issued);
        let clock_mismatch = response.invalid_expiry_hint || now >= expires || issued.saturating_sub(now) > 60
            || response.expires_in.is_some_and(|seconds| seconds == 0 || lifetime.abs_diff(seconds) > 60);
        // Only server time and explicit duration can establish the lifetime
        // of a deferred write. The wall clock is diagnostic only.
        let hold_for = response.server_date
            .map(|date| expires.saturating_sub(date.max(issued)).max(0) as u64)
            .into_iter().chain(response.expires_in).min()
            .map(|remaining| Duration::from_secs(remaining.min(lifetime)));
        Some(Self { response, expiry, hold_for, clock_mismatch })
    }
}

pub(super) enum WriteError {
    Invalid,
    Disk,
    Expired,
    Conflict,
}

pub(super) struct PreparedWrite {
    #[cfg(windows)]
    directory: Option<tempfile::TempDir>,
    pub(super) displaced: Option<PathBuf>,
}

impl PreparedWrite {
    /// Reserve Windows rollback space while the unconsumed grant is still live.
    pub(super) fn new(path: &Path) -> io::Result<Self> {
        #[cfg(not(windows))]
        let _ = path;
        Ok(Self {
            #[cfg(windows)]
            directory: Some(atomic_write::prepare_dacl_rollback(path)?),
            displaced: None,
        })
    }

    #[cfg(windows)]
    fn backup_path(&self) -> PathBuf {
        self.directory.as_ref().expect("prepared rollback directory").path().join("previous")
    }

    /// Called with the sidecar owned again. A still-missing live name may be
    /// the result of our own failed replace, provided the backup is the old file.
    pub(super) fn restore_displaced(&mut self, live: &Path, expected: DiskStamp) -> Result<bool, WriteError> {
        let Some(backup) = self.displaced.as_ref() else { return Ok(true) };
        match fs::symlink_metadata(live) {
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(WriteError::Disk),
        }
        let file = match grok::open_auth_file(backup, false) {
            Ok(file) => file,
            Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::InvalidData) => {
                return Ok(false);
            }
            Err(_) => return Err(WriteError::Disk),
        };
        if DiskStamp::read(&file).map_err(|_| WriteError::Disk)? != expected {
            return Ok(false);
        }
        drop(file);
        atomic_write::move_durable_noclobber(backup, live).map_err(|_| WriteError::Disk)?;
        self.displaced = None;
        Ok(true)
    }
}

#[cfg(windows)]
impl Drop for PreparedWrite {
    fn drop(&mut self) {
        if self.displaced.is_some() {
            if let Some(directory) = self.directory.take() {
                let _ = directory.keep();
            }
        }
    }
}

pub(super) fn compatible_paths(paths: &GrokPaths) -> bool {
    let Some(directory) = paths.auth.parent() else { return false };
    paths.auth.is_absolute()
        && paths.auth == directory.join("auth.json")
        && paths.lock == directory.join("auth.json.lock")
        && !directory.components().any(|part| matches!(part, std::path::Component::ParentDir))
        && directory.ancestors().all(|part| fs::symlink_metadata(part)
            .is_ok_and(|meta| meta.is_dir() && !grok::is_link(&meta)))
}

pub(super) fn read_regular_text(path: &Path) -> io::Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || grok::is_link(&meta) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut file = grok::open_auth_file(path, false)?;
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(text)
}
