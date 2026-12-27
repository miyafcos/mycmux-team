use std::{
    fs,
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime},
};

use chrono::{DateTime, NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::{
    atomic::write_atomic, claude, codex, grok, CliAccountProfile, CliOrphanSnapshot, CliProvider,
    ERR_ORPHAN_INVALID, ERR_ORPHAN_MANAGE_FAILED, ERR_ORPHAN_NOT_FOUND, ERR_SNAPSHOT_INVALID,
};

#[derive(Serialize, Deserialize, Clone)]
pub struct ClaudeSnapshot {
    pub version: u32,
    pub provider: CliProvider,
    pub captured_at: String,
    pub credentials_text: String,
    pub oauth_account_text: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct CodexSnapshot {
    pub version: u32,
    pub provider: CliProvider,
    pub captured_at: String,
    pub auth_text: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct GrokSnapshot {
    pub version: u32,
    pub provider: CliProvider,
    pub captured_at: String,
    pub grok_auth_text: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(untagged)]
pub enum StoredSnapshot {
    Claude(ClaudeSnapshot),
    Codex(CodexSnapshot),
    Grok(GrokSnapshot),
}

pub fn snapshot_dir(base: &Path) -> PathBuf {
    base.join("cli_account_snapshots")
}

pub fn backup_root(base: &Path) -> PathBuf {
    base.join("cli_account_backups")
}

fn safe_snapshot_id(id: &str) -> bool {
    let mut components = Path::new(id).components();
    let single_component =
        matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none();
    single_component
        && id.len() <= 160
        && (id.starts_with("claude-")
            || id.starts_with("codex-")
            || id.starts_with("grok-")
            || id.starts_with("unregistered-claude-")
            || id.starts_with("unregistered-codex-")
            || id.starts_with("unregistered-grok-"))
        && id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_.+".contains(character))
}

pub fn validate_snapshot_id(id: &str) -> Result<(), String> {
    safe_snapshot_id(id)
        .then_some(())
        .ok_or_else(|| ERR_SNAPSHOT_INVALID.to_string())
}

fn snapshot_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    validate_snapshot_id(id)?;
    Ok(snapshot_dir(base).join(format!("{id}.json")))
}

pub fn save(base: &Path, id: &str, snapshot: &StoredSnapshot) -> Result<PathBuf, String> {
    let path = snapshot_path(base, id)?;
    let text = serde_json::to_string(snapshot)
        .map_err(|error| format!("Failed to serialize snapshot: {error}"))?;
    write_atomic(&path, text.as_bytes())?;
    Ok(path)
}

/// Read only the captured oauthAccount metadata; never consult credential fields.
pub(super) fn claude_organization_uuid(base: &Path, id: &str) -> Option<String> {
    let text = fs::read_to_string(snapshot_path(base, id).ok()?).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let account: Value = serde_json::from_str(value.get("oauth_account_text")?.as_str()?).ok()?;
    account.get("organizationUuid")?.as_str()
        .filter(|org| !org.trim().is_empty()).map(str::to_owned)
}

pub fn load(base: &Path, id: &str) -> Result<StoredSnapshot, String> {
    let path = snapshot_path(base, id)?;
    serde_json::from_str(
        &fs::read_to_string(path).map_err(|error| format!("Failed to read snapshot: {error}"))?,
    )
    .map_err(|error| format!("Failed to parse snapshot: {error}"))
}

/// File times trail the clock by a system tick, and by up to two seconds on some
/// file systems. Only a file written clearly before a capture is older than it.
const WRITE_TIME_SLACK: Duration = Duration::from_secs(2);

/// The refreshes of one Claude login can move its end by the time they take.
const CLAUDE_LOGIN_END_SLACK_MS: i64 = 10 * 60 * 1000;

/// The saved copy holds a newer login than `live`: one renewed in the app that
/// no switch has applied yet. Filing `live` over it would destroy the new login.
///
/// Claude's file says when its login ends. Nothing in the file of Codex or Grok
/// says which login is newer, so there the times decide: a copy taken after the
/// live files were last written is the newer one. A capture time that cannot be
/// read, or that lies ahead, decides nothing.
pub(super) fn saved_login_is_newer(
    base: &Path,
    profile: &CliAccountProfile,
    live: &StoredSnapshot,
    live_files: &[&Path],
) -> bool {
    // The provider refused this copy, or it holds the tokens of someone else.
    if profile.refresh_rejected_at.is_some() || profile.foreign_token_owner.is_some() {
        return false;
    }
    let Ok(saved) = load(base, &profile.id) else {
        return false;
    };
    let captured_at = match (&saved, live) {
        (StoredSnapshot::Claude(saved), StoredSnapshot::Claude(live)) => {
            return claude_login_is_newer(&saved.credentials_text, &live.credentials_text)
        }
        (StoredSnapshot::Codex(saved), StoredSnapshot::Codex(live))
            if saved.auth_text != live.auth_text => &saved.captured_at,
        // A refused Grok login is recorded in the keepalive's history, not on the row.
        (StoredSnapshot::Grok(saved), StoredSnapshot::Grok(live))
            if saved.grok_auth_text != live.grok_auth_text
                && !super::GrokHistory::read(base)
                    .snapshot_was_rejected(&saved.grok_auth_text, &profile.identity_key) => &saved.captured_at,
        _ => return false,
    };
    let Ok(captured) = DateTime::parse_from_rfc3339(captured_at).map(SystemTime::from) else {
        return false;
    };
    let written = live_files
        .iter()
        .filter_map(|path| fs::metadata(path).and_then(|file| file.modified()).ok())
        .max();
    captured <= SystemTime::now()
        && written.is_some_and(|written| written + WRITE_TIME_SLACK < captured)
}

/// Another login that ends later. When both end together, the one whose token was
/// issued last. The times of the files say nothing here: the CLI keeps rewriting
/// `.claude.json`, and on a Mac the tokens are in the keychain.
fn claude_login_is_newer(saved: &str, live: &str) -> bool {
    let login = |text: &str| {
        serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|mut value| value.get_mut("claudeAiOauth").map(Value::take))
    };
    let (Some(saved), Some(live)) = (login(saved), login(live)) else {
        return false;
    };
    let later_by = |key: &str| {
        Some(saved.get(key)?.as_i64()?.saturating_sub(live.get(key)?.as_i64()?))
    };
    saved.get("refreshToken") != live.get("refreshToken")
        && match later_by("refreshTokenExpiresAt") {
            Some(gap) if gap.saturating_abs() > CLAUDE_LOGIN_END_SLACK_MS => gap > 0,
            _ => later_by("expiresAt").is_some_and(|gap| gap > 0),
        }
}

pub fn save_orphan(
    base: &Path,
    provider: CliProvider,
    snapshot: &StoredSnapshot,
) -> Result<PathBuf, String> {
    let stamp = Utc::now().to_rfc3339().replace(':', "-");
    let unique = &Uuid::new_v4().simple().to_string()[..8];
    save(
        base,
        &format!(
            "unregistered-{}-{stamp}-{unique}",
            match provider {
                CliProvider::Claude => "claude",
                CliProvider::Codex => "codex",
                CliProvider::Grok => "grok",
            }
        ),
        snapshot,
    )
}

fn safe_orphan_id(id: &str) -> bool {
    safe_snapshot_id(id)
        && !id.contains(".rejected-")
        && (id.starts_with("unregistered-claude-")
            || id.starts_with("unregistered-codex-")
            || id.starts_with("unregistered-grok-"))
}

pub fn load_orphan(base: &Path, id: &str) -> Result<StoredSnapshot, String> {
    if !safe_orphan_id(id) {
        return Err(ERR_ORPHAN_INVALID.to_string());
    }
    load(base, id).map_err(|_| ERR_ORPHAN_NOT_FOUND.to_string())
}

pub fn discard_orphan(base: &Path, id: &str) -> Result<(), String> {
    if !safe_orphan_id(id) {
        return Err(ERR_ORPHAN_INVALID.to_string());
    }
    let path = snapshot_path(base, id).map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
    if !path.is_file() {
        return Err(ERR_ORPHAN_NOT_FOUND.to_string());
    }
    fs::remove_file(path).map_err(|_| ERR_ORPHAN_MANAGE_FAILED.to_string())
}

pub fn remove(base: &Path, id: &str) -> Result<(), String> {
    let path = snapshot_path(base, id)?;
    if path.is_file() {
        fs::remove_file(path).map_err(|_| ERR_ORPHAN_MANAGE_FAILED.to_string())?;
    }
    Ok(())
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

pub(crate) fn metadata_from_stored(
    id: &str,
    snapshot: &StoredSnapshot,
    require_orphan_prefix: bool,
) -> Result<CliOrphanSnapshot, String> {
    match snapshot {
        StoredSnapshot::Claude(stored) => {
            if stored.provider != CliProvider::Claude
                || (require_orphan_prefix && !id.starts_with("unregistered-claude-"))
            {
                return Err(ERR_ORPHAN_INVALID.to_string());
            }
            let account: Value = serde_json::from_str(&stored.oauth_account_text)
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let credentials: Value = serde_json::from_str(&stored.credentials_text)
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let identity_key = string_field(&account, "accountUuid")
                .ok_or_else(|| ERR_ORPHAN_INVALID.to_string())?;
            Ok(CliOrphanSnapshot {
                id: id.to_string(),
                provider: Some(CliProvider::Claude),
                captured_at: Some(stored.captured_at.clone()),
                email: string_field(&account, "emailAddress"),
                identity_key: Some(identity_key),
                plan: credentials
                    .get("claudeAiOauth")
                    .and_then(|oauth| string_field(oauth, "subscriptionType")),
                org_name: string_field(&account, "organizationName"),
                needs_relogin: claude::needs_relogin(&stored.credentials_text),
                error: None,
            })
        }
        StoredSnapshot::Codex(stored) => {
            if stored.provider != CliProvider::Codex
                || (require_orphan_prefix && !id.starts_with("unregistered-codex-"))
            {
                return Err(ERR_ORPHAN_INVALID.to_string());
            }
            let value: Value = serde_json::from_str(&stored.auth_text)
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let tokens = value.get("tokens").unwrap_or(&Value::Null);
            let claims = tokens
                .get("id_token")
                .and_then(Value::as_str)
                .map(codex::decode_id_token_claims)
                .transpose()
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let identity_key = claims
                .as_ref()
                .and_then(|claims| claims.account_id.clone())
                .or_else(|| string_field(tokens, "account_id"))
                .ok_or_else(|| ERR_ORPHAN_INVALID.to_string())?;
            Ok(CliOrphanSnapshot {
                id: id.to_string(),
                provider: Some(CliProvider::Codex),
                captured_at: Some(stored.captured_at.clone()),
                email: claims.as_ref().and_then(|claims| claims.email.clone()),
                identity_key: Some(identity_key),
                plan: claims.and_then(|claims| claims.plan),
                org_name: None,
                needs_relogin: false,
                error: None,
            })
        }
        StoredSnapshot::Grok(stored) => {
            if stored.provider != CliProvider::Grok
                || (require_orphan_prefix && !id.starts_with("unregistered-grok-"))
            {
                return Err(ERR_ORPHAN_INVALID.to_string());
            }
            let value = grok::parse_document(&stored.grok_auth_text)
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let live = grok::live_identity_from_value(&value)
                .map_err(|_| ERR_ORPHAN_INVALID.to_string())?;
            let identity_key = live.identity_key.ok_or_else(|| ERR_ORPHAN_INVALID.to_string())?;
            Ok(CliOrphanSnapshot {
                id: id.to_string(),
                provider: Some(CliProvider::Grok),
                captured_at: Some(stored.captured_at.clone()),
                email: live.email,
                identity_key: Some(identity_key),
                plan: live.plan,
                org_name: None,
                needs_relogin: false,
                error: None,
            })
        }
    }
}

pub fn metadata_for_orphan(
    id: &str,
    snapshot: &StoredSnapshot,
) -> Result<CliOrphanSnapshot, String> {
    metadata_from_stored(id, snapshot, true)
}

/// Returns the most recent rejected archive for each registered snapshot id.
pub fn list_rejected(base: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let root = snapshot_dir(base);
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut rejected: Vec<(String, PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in fs::read_dir(root)
        .map_err(|error| error.to_string())?
        .flatten()
    {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        let Some((id, _)) = name
            .strip_suffix(".json")
            .and_then(|name| name.split_once(".rejected-"))
        else {
            continue;
        };
        if !safe_snapshot_id(id)
            || !(id.starts_with("claude-") || id.starts_with("codex-") || id.starts_with("grok-"))
        {
            continue;
        }
        let modified = entry.metadata().and_then(|metadata| metadata.modified());
        let Ok(modified) = modified else {
            continue;
        };
        if let Some(existing) = rejected
            .iter_mut()
            .find(|(existing_id, _, _)| existing_id == id)
        {
            if modified > existing.2 {
                *existing = (id.to_string(), path, modified);
            }
        } else {
            rejected.push((id.to_string(), path, modified));
        }
    }
    rejected.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(rejected
        .into_iter()
        .map(|(id, path, _)| (id, path))
        .collect())
}

pub fn list_orphans(
    base: &Path,
    profiles: &[CliAccountProfile],
) -> Result<Vec<CliOrphanSnapshot>, String> {
    let root = snapshot_dir(base);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut orphans = Vec::new();
    for entry in fs::read_dir(root)
        .map_err(|error| error.to_string())?
        .flatten()
    {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if !safe_orphan_id(id) || profiles.iter().any(|profile| profile.id == id) {
            continue;
        }
        match load_orphan(base, id).and_then(|stored| metadata_for_orphan(id, &stored)) {
            Ok(metadata) => orphans.push(metadata),
            Err(_) => orphans.push(CliOrphanSnapshot {
                id: id.to_string(),
                provider: if id.starts_with("unregistered-claude-") {
                    Some(CliProvider::Claude)
                } else if id.starts_with("unregistered-codex-") {
                    Some(CliProvider::Codex)
                } else if id.starts_with("unregistered-grok-") {
                    Some(CliProvider::Grok)
                } else {
                    None
                },
                captured_at: None,
                email: None,
                identity_key: None,
                plan: None,
                org_name: None,
                needs_relogin: true,
                error: Some(ERR_ORPHAN_INVALID.to_string()),
            }),
        }
    }
    orphans.sort_by(|left, right| right.captured_at.cmp(&left.captured_at));
    Ok(orphans)
}

fn is_owned_backup_name(name: &str) -> bool {
    let (stamp, suffix) = match name.len() {
        20 => (name, None),
        29 if name.as_bytes().get(20) == Some(&b'-') => (&name[..20], Some(&name[21..])),
        _ => return false,
    };
    NaiveDateTime::parse_from_str(stamp, "%Y%m%dT%H%M%S%.3fZ").is_ok()
        && suffix.map_or(true, |value| {
            value.len() == 8 && value.chars().all(|character| character.is_ascii_hexdigit())
        })
}

pub fn backup_live_files(base: &Path, paths: &[&Path]) -> Result<PathBuf, String> {
    let stamp = Utc::now().format("%Y%m%dT%H%M%S%.3fZ").to_string();
    let unique = &Uuid::new_v4().simple().to_string()[..8];
    let dir = backup_root(base).join(format!("{stamp}-{unique}"));
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Failed to create backup directory: {error}"))?;
    for path in paths {
        if path.is_file() {
            let name = path
                .file_name()
                .ok_or_else(|| "Live file has no name".to_string())?;
            fs::copy(path, dir.join(name))
                .map_err(|error| format!("Failed to copy live file: {error}"))?;
        }
    }
    let root = backup_root(base);
    let mut dirs: Vec<_> = fs::read_dir(&root)
        .map_err(|error| format!("Failed to read backups: {error}"))?
        .flatten()
        .filter(|entry| {
            entry.path().is_dir() && is_owned_backup_name(&entry.file_name().to_string_lossy())
        })
        .collect();
    dirs.sort_by_key(|entry| entry.file_name());
    let excess = dirs.len().saturating_sub(10);
    for entry in dirs.into_iter().take(excess) {
        fs::remove_dir_all(entry.path())
            .map_err(|error| format!("Failed to rotate backup: {error}"))?;
    }
    Ok(dir)
}
