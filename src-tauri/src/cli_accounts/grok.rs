use std::{env, fs, io, path::{Path, PathBuf}, thread, time::{Duration, Instant}};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use serde::{de, Deserialize};
use serde_json::{Map, Value};

use super::{
    atomic::write_atomic, snapshot::GrokSnapshot, CliLiveLogin, CliProvider,
    ERR_GROK_IDENTITY_INVALID, ERR_GROK_IDENTITY_UNREADABLE, ERR_LIVE_LOGIN_UNAVAILABLE,
    ERR_GROK_AUTH_LOCK_TIMEOUT, ERR_RESTORE_FAILED, ERR_SNAPSHOT_INVALID,
};
#[cfg(any(windows, test))]
use super::ERR_GROK_AUTH_LOCK_UNAVAILABLE;

const LOCK_WAIT: Duration = Duration::from_secs(5);
const LOCK_POLL: Duration = Duration::from_millis(50);

pub(crate) const GROK_OIDC_ISSUER: &str = "https://auth.x.ai";
pub(crate) const GROK_SCOPE_PREFIX: &str = "https://auth.x.ai::";
/// Sign-in modes the Grok CLI writes for an interactive login. The CLI writes
/// "oidc" (a real auth.json, 2026-12-02); "oauth" is kept for older files.
/// Anything else (an API key) is not an account mycmux registers or switches.
const GROK_SIGN_IN_MODES: [&str; 2] = ["oidc", "oauth"];

#[derive(Clone)]
pub struct GrokPaths {
    pub auth: PathBuf,
    pub lock: PathBuf,
}

impl GrokPaths {
    pub fn resolve() -> Result<Self, String> {
        let directory = env::var("GROK_HOME")
            .ok()
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|home| home.join(".grok")))
            .ok_or_else(|| ERR_LIVE_LOGIN_UNAVAILABLE.to_string())?;
        Ok(Self {
            auth: directory.join("auth.json"),
            lock: directory.join("auth.json.lock"),
        })
    }
}

#[derive(Clone)]
pub struct GrokClaims {
    pub tier: Option<String>,
}

pub(crate) fn decode_key_payload(jwt: &str) -> Result<Value, String> {
    let parts = jwt.split('.').collect::<Vec<_>>();
    if parts.len() != 3 {
        return Err(ERR_GROK_IDENTITY_INVALID.to_string());
    }
    let raw = URL_SAFE_NO_PAD
        .decode(parts[1])
        .map_err(|_| ERR_GROK_IDENTITY_INVALID.to_string())?;
    serde_json::from_slice(&raw).map_err(|_| ERR_GROK_IDENTITY_INVALID.to_string())
}

pub fn decode_key_claims(jwt: &str) -> Result<GrokClaims, String> {
    let value = decode_key_payload(jwt)?;
    Ok(GrokClaims {
        tier: value.get("tier").and_then(Value::as_str).map(str::to_string),
    })
}

fn blank() -> CliLiveLogin {
    CliLiveLogin {
        provider: CliProvider::Grok,
        present: false,
        email: None,
        identity_key: None,
        plan: None,
        org_name: None,
        matched_profile_id: None,
        error: None,
    }
}

pub(crate) fn auth_string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str().filter(|text| !text.trim().is_empty())
}

pub(crate) fn identifier_shape(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || b"._@:+-".contains(&byte)
    })
}

fn credential_values(entry: &Value) -> impl Iterator<Item = &str> {
    ["key", "refresh_token", "id_token", "access_token", "api_key"]
        .into_iter()
        .filter_map(move |name| auth_string(entry, name))
}

pub(crate) fn identifier_is_public(id: &str, entry: &Value) -> bool {
    identifier_shape(id) && credential_values(entry)
        .all(|secret| id != secret && (id.len() < 16 || !secret.contains(id)))
}

#[derive(Clone, Copy)]
pub(crate) enum EntryPurpose {
    Access,
    Refresh,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SelectionError {
    Missing,
    UnverifiedIssuer,
    Ambiguous,
}

pub(crate) fn issuer_matches(issuer: &str) -> bool {
    issuer.trim_end_matches('/') == GROK_OIDC_ISSUER
}

/// Ignore auxiliary objects and select only a single issuer-bound entry
/// containing the identity and credentials required by the caller.
pub(crate) fn select_entry(value: &Value, purpose: EntryPurpose) -> Result<(&str, &Value), SelectionError> {
    let mut unverified = false;
    let mut selected = None;
    for (scope, entry) in value.as_object().ok_or(SelectionError::Missing)? {
        if auth_string(entry, "user_id").is_none() || auth_string(entry, "key").is_none()
            || auth_string(entry, "auth_mode").is_some_and(|mode| !GROK_SIGN_IN_MODES.contains(&mode))
            || (matches!(purpose, EntryPurpose::Refresh)
                && (auth_string(entry, "refresh_token").is_none() || auth_string(entry, "oidc_client_id").is_none()))
        {
            continue;
        }
        if !scope.starts_with(GROK_SCOPE_PREFIX) || !auth_string(entry, "oidc_issuer").is_some_and(issuer_matches) {
            unverified = true;
            continue;
        }
        if selected.replace((scope.as_str(), entry)).is_some() {
            return Err(SelectionError::Ambiguous);
        }
    }
    selected.ok_or(if unverified { SelectionError::UnverifiedIssuer } else { SelectionError::Missing })
}

pub(crate) fn parse_document(text: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str::<UniqueDocument>(text).map(|document| document.0)
}

pub(crate) fn live_identity_from_value(value: &Value) -> Result<CliLiveLogin, String> {
    let (_, entry) = select_entry(value, EntryPurpose::Access)
        .map_err(|_| ERR_GROK_IDENTITY_INVALID.to_string())?;
    let public = |text: &str| credential_values(entry).all(|secret| !text.contains(secret));
    let identity = auth_string(entry, "user_id")
        .filter(|id| identifier_is_public(id, entry) && public(id))
        .ok_or_else(|| ERR_GROK_IDENTITY_INVALID.to_string())?;
    let claims = entry.get("key").and_then(Value::as_str).map(decode_key_claims).transpose()?;
    Ok(CliLiveLogin {
        provider: CliProvider::Grok,
        present: true,
        email: entry.get("email")
            .and_then(Value::as_str)
            .filter(|email| public(email))
            .map(str::to_string),
        identity_key: Some(identity.to_string()),
        plan: claims.and_then(|claims| claims.tier).filter(|plan| public(plan)),
        org_name: None,
        matched_profile_id: None,
        error: None,
    })
}

// serde_json::Value's map visitor keeps the last copy of a duplicate field.
// A credential document must have an unambiguous value at every member path.
struct UniqueDocument(Value);

impl<'de> Deserialize<'de> for UniqueDocument {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniqueDocumentVisitor)
    }
}

struct UniqueDocumentVisitor;

impl<'de> de::Visitor<'de> for UniqueDocumentVisitor {
    type Value = UniqueDocument;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("JSON with unique members")
    }

    fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut object = Map::new();
        while let Some((key, UniqueDocument(value))) = map.next_entry::<String, UniqueDocument>()? {
            if object.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate JSON member"));
            }
        }
        Ok(UniqueDocument(Value::Object(object)))
    }

    fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut values = Vec::new();
        while let Some(UniqueDocument(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(UniqueDocument(Value::Array(values)))
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::Bool(value)))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::from(value)))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::from(value)))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::from(value)))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::from(value)))
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(UniqueDocument(Value::Null))
    }
}

fn unreadable_login() -> CliLiveLogin {
    let mut login = blank();
    login.error = Some(ERR_GROK_IDENTITY_UNREADABLE.to_string());
    login
}

fn read_auth(path: &Path) -> io::Result<String> {
    let text = fs::read_to_string(path);
    #[cfg(test)]
    super::between_reads::note(path);
    text
}

/// The live login and the copy to save, both from one read: another CLI can sign
/// in between two reads, and the copy would then hold someone else's tokens.
pub(super) fn read_live_copy(paths: &GrokPaths) -> (CliLiveLogin, Option<GrokSnapshot>) {
    match fs::metadata(&paths.auth) {
        Ok(metadata) if metadata.is_file() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return (blank(), None),
        _ => return (unreadable_login(), None),
    }
    match read_auth(&paths.auth) {
        Ok(text) => (
            identity_from_text(&text),
            Some(GrokSnapshot {
                version: 1,
                provider: CliProvider::Grok,
                captured_at: Utc::now().to_rfc3339(),
                grok_auth_text: text,
            }),
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (blank(), None),
        Err(_) => (unreadable_login(), None),
    }
}

pub fn read_live_identity(paths: &GrokPaths) -> CliLiveLogin {
    read_live_copy(paths).0
}

/// Who the text of an auth.json belongs to.
pub(super) fn identity_from_text(text: &str) -> CliLiveLogin {
    let value = match parse_document(text) {
        Ok(value) => value,
        Err(_) => {
            let mut login = blank();
            login.error = Some(ERR_GROK_IDENTITY_INVALID.to_string());
            return login;
        }
    };
    if value.as_object().is_some_and(|entries| entries.is_empty()) {
        return blank();
    }
    match live_identity_from_value(&value) {
        Ok(login) => login,
        Err(error) => {
            let mut login = blank();
            login.error = Some(error);
            login
        }
    }
}

pub fn capture(paths: &GrokPaths) -> Result<(GrokSnapshot, CliLiveLogin), String> {
    let (live, copy) = read_live_copy(paths);
    let copy = copy.ok_or_else(|| ERR_LIVE_LOGIN_UNAVAILABLE.to_string())?;
    if let Some(error) = &live.error {
        return Err(error.clone());
    }
    Ok((copy, live))
}

#[cfg(not(windows))]
fn wait_for_lock(paths: &GrokPaths) -> Result<(), String> {
    let started = Instant::now();
    while paths.lock.exists() {
        if started.elapsed() >= LOCK_WAIT {
            return Err(ERR_GROK_AUTH_LOCK_TIMEOUT.to_string());
        }
        thread::sleep(LOCK_POLL);
    }
    Ok(())
}

#[cfg(any(windows, test))]
pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Open the final path itself, including on Windows where a symlink may be a
/// reparse point. A new sidecar uses the directory's existing permissions.
#[cfg(any(windows, test))]
pub(crate) fn open_auth_file(path: &std::path::Path, lock: bool) -> std::io::Result<fs::File> {
    let mut options = fs::File::options();
    options.read(true).write(lock).create(lock).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        if lock {
            // Keep the sidecar linked while the handle owns the lock.
            options.share_mode(0x1 | 0x2); // FILE_SHARE_READ | FILE_SHARE_WRITE
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

#[cfg(any(windows, test))]
pub(crate) fn try_auth_lock(paths: &GrokPaths) -> io::Result<fs::File> {
    // Check a preexisting special file before opening it (e.g. a named pipe).
    match fs::symlink_metadata(&paths.lock) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
        Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
    }
    let file = open_auth_file(&paths.lock, true)?;
    file.try_lock().map_err(io::Error::from)?;
    Ok(file)
}

#[cfg(any(windows, test))]
fn acquire_auth_lock<T>(mut try_once: impl FnMut() -> io::Result<T>) -> Result<T, &'static str> {
    let started = Instant::now();
    loop {
        match try_once() {
            Ok(lock) => return Ok(lock),
            // Open can fail due to sharing before File::try_lock runs.
            Err(error) if error.kind() == io::ErrorKind::WouldBlock
                || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))) => {}
            Err(_) => return Err(ERR_GROK_AUTH_LOCK_UNAVAILABLE),
        }
        let remaining = LOCK_WAIT.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(ERR_GROK_AUTH_LOCK_TIMEOUT);
        }
        thread::sleep(LOCK_POLL.min(remaining));
        if started.elapsed() >= LOCK_WAIT {
            return Err(ERR_GROK_AUTH_LOCK_TIMEOUT);
        }
    }
}

#[cfg(test)]
thread_local! {
    static SWITCH_WAIT_FIXTURE: std::cell::RefCell<Option<(PathBuf, Box<dyn FnOnce()>)>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(super) fn observe_switch_contention(paths: &GrokPaths, report: impl FnOnce() + 'static) {
    SWITCH_WAIT_FIXTURE.with(|fixture| {
        fixture.replace(Some((paths.lock.clone(), Box::new(report))));
    });
}

#[cfg(test)]
fn observe_wait(paths: &GrokPaths) -> bool {
    SWITCH_WAIT_FIXTURE.with(|fixture| {
        fixture.borrow().as_ref().is_some_and(|(path, _)| *path == paths.lock)
    })
}

#[cfg(any(windows, test))]
fn try_manual_lock(paths: &GrokPaths) -> io::Result<fs::File> {
    let result = try_auth_lock(paths);
    #[cfg(test)]
    if result.as_ref().is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock
        || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))))
        && observe_wait(paths)
    {
        let (_, report) = SWITCH_WAIT_FIXTURE.with(|fixture| fixture.take().unwrap());
        report();
    }
    result
}

pub(super) struct LockedSwitch<'a> {
    paths: &'a GrokPaths,
    #[cfg(windows)]
    _lock: fs::File,
    #[cfg(all(test, not(windows)))]
    _fixture_lock: Option<fs::File>,
}

impl<'a> LockedSwitch<'a> {
    pub(super) fn acquire(paths: &'a GrokPaths) -> Result<Self, String> {
        #[cfg(windows)]
        {
            let parent = paths.auth.parent().ok_or(ERR_GROK_AUTH_LOCK_UNAVAILABLE)?;
            fs::create_dir_all(parent).map_err(|_| ERR_GROK_AUTH_LOCK_UNAVAILABLE.to_string())?;
            let lock = acquire_auth_lock(|| try_manual_lock(paths))?;
            Ok(Self { paths, _lock: lock })
        }
        #[cfg(all(test, not(windows)))]
        {
            let _fixture_lock = if observe_wait(paths) {
                Some(acquire_auth_lock(|| try_manual_lock(paths))?)
            } else {
                wait_for_lock(paths)?;
                None
            };
            Ok(Self { paths, _fixture_lock })
        }
        #[cfg(not(any(windows, test)))]
        {
            wait_for_lock(paths)?;
            Ok(Self { paths })
        }
    }

    pub(super) fn restore(&self, snapshot: &GrokSnapshot) -> Result<(), String> {
        let value: Value = serde_json::from_str(&snapshot.grok_auth_text)
            .map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
        if !value.as_object().is_some_and(|entries| entries.values().any(Value::is_object)) {
            return Err(ERR_SNAPSHOT_INVALID.to_string());
        }
        #[cfg(not(any(windows, test)))]
        if self.paths.lock.exists() {
            return Err(ERR_GROK_AUTH_LOCK_TIMEOUT.into());
        }
        #[cfg(all(test, not(windows)))]
        if self._fixture_lock.is_none() && self.paths.lock.exists() {
            return Err(ERR_GROK_AUTH_LOCK_TIMEOUT.into());
        }
        write_atomic(&self.paths.auth, snapshot.grok_auth_text.as_bytes())
            .map_err(|_| ERR_RESTORE_FAILED.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, ErrorKind};

    fn grok_entry(mode: &str) -> Value {
        serde_json::json!({
            "https://auth.x.ai::00000000-0000-4000-8000-000000000000": {
                "key": "synthetic-access", "refresh_token": "synthetic-refresh",
                "auth_mode": mode, "user_id": "grok-user-a",
                "oidc_issuer": "https://auth.x.ai", "oidc_client_id": "synthetic-client"
            }
        })
    }

    /// The Grok CLI writes `"auth_mode": "oidc"` for a browser sign-in (seen in a
    /// real auth.json on 2026-12-02). v0.90.17 accepted only "oauth" and so treated
    /// every real sign-in as missing: no registration, switching or usage.
    #[test]
    fn grok_cli_oidc_sign_in_is_selected_for_access_and_refresh() {
        let value = grok_entry("oidc");
        assert!(select_entry(&value, EntryPurpose::Access).is_ok());
        assert!(select_entry(&value, EntryPurpose::Refresh).is_ok());
    }

    #[test]
    fn grok_api_key_mode_is_still_skipped() {
        let value = grok_entry("api_key");
        assert_eq!(select_entry(&value, EntryPurpose::Access).err(), Some(SelectionError::Missing));
    }

    #[test]
    fn lane_fb_manual_switch_retries_contention_but_not_path_or_permission_errors() {
        let mut tries = 0;
        let lock = acquire_auth_lock(|| {
            tries += 1;
            if tries == 1 { return Err(ErrorKind::WouldBlock.into()); }
            Ok("lock acquired")
        });
        assert_eq!(lock, Ok("lock acquired"));
        assert_eq!(tries, 2);
        for kind in [ErrorKind::PermissionDenied, ErrorKind::NotFound] {
            let mut tries = 0;
            let failure = acquire_auth_lock(|| {
                tries += 1;
                Err::<(), io::Error>(kind.into())
            });
            assert_eq!(failure, Err("cli_account.error.grok_auth_lock_unavailable"));
            assert_eq!(tries, 1);
        }
    }

    #[test]
    fn lane_fb_live_metadata_error_is_distinct_from_missing_login() {
        let dir = tempfile::tempdir().unwrap();
        let invalid = dir.path().join("invalid-auth.json");
        fs::create_dir(&invalid).unwrap();
        let paths = GrokPaths { auth: invalid, lock: dir.path().join("auth.json.lock") };
        let login = read_live_identity(&paths);
        assert!(!login.present);
        assert_eq!(login.error.as_deref(), Some(ERR_GROK_IDENTITY_UNREADABLE));
        let missing = GrokPaths { auth: dir.path().join("auth.json"), lock: dir.path().join("auth.json.lock") };
        let login = read_live_identity(&missing);
        assert!(!login.present && login.error.is_none());
    }
}

#[cfg(all(windows, test))]
mod windows_tests {
    use super::*;
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn lane_fb_windows_manual_switch_waits_for_the_real_cli_lock() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let paths = GrokPaths { auth: root.join("auth.json"), lock: root.join("auth.json.lock") };
        let cli = try_auth_lock(&paths).unwrap();
        let (wait_tx, wait_rx) = mpsc::channel();
        let (finished_tx, finished_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let manual = thread::spawn(move || {
            observe_switch_contention(&paths, move || wait_tx.send(()).unwrap());
            let locked = LockedSwitch::acquire(&paths);
            finished_tx.send(locked.is_ok()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        });

        let observed = wait_rx.recv_timeout(Duration::from_secs(2)).is_ok();
        let early = finished_rx.recv_timeout(Duration::from_millis(150));
        drop(cli);
        release_tx.send(()).unwrap();
        let after = if early.is_err() { finished_rx.recv_timeout(Duration::from_secs(2)).ok() } else { None };
        manual.join().unwrap();
        assert!(observed, "manual switch never reached real sidecar contention");
        assert!(early.is_err(), "manual switch completed before CLI release");
        assert_eq!(after, Some(true));
    }
}
