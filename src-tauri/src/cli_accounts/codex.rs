use std::{env, fs, io, path::{Path, PathBuf}};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use serde_json::Value;

use super::{
    atomic::write_atomic, snapshot::CodexSnapshot, CliLiveLogin, CliProvider,
    ERR_CODEX_IDENTITY_INVALID, ERR_CODEX_IDENTITY_UNREADABLE, ERR_LIVE_LOGIN_UNAVAILABLE,
    ERR_CODEX_CONFIG_UNREADABLE, ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED,
    ERR_RESTORE_FAILED, ERR_SNAPSHOT_INVALID,
};

#[derive(Clone)]
pub struct CodexPaths {
    pub auth: PathBuf,
}

/// The default Codex home: `CODEX_HOME`, else `~/.codex`. Only the place is decided here; nothing
/// in it is read.
pub fn default_codex_home() -> Option<PathBuf> {
    env::var("CODEX_HOME")
        .ok()
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
}

impl CodexPaths {
    pub fn resolve() -> Result<Self, String> {
        let directory = default_codex_home()
            .ok_or_else(|| ERR_LIVE_LOGIN_UNAVAILABLE.to_string())?;
        Ok(Self {
            auth: directory.join("auth.json"),
        })
    }
}

/// Validate the config beside the resolved live auth file (including a custom
/// CODEX_HOME). Missing config/key means the CLI's default file store. Never
/// rewrite user config or guess the keyring's private service/format.
pub fn ensure_file_credentials_store(paths: &CodexPaths) -> Result<(), String> {
    let config = paths.auth.parent()
        .ok_or_else(|| ERR_CODEX_CONFIG_UNREADABLE.to_string())?
        .join("config.toml");
    let text = match fs::read_to_string(config) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(ERR_CODEX_CONFIG_UNREADABLE.to_string()),
    };
    let document = toml_edit::Document::parse(&text)
        .map_err(|_| ERR_CODEX_CONFIG_UNREADABLE.to_string())?;
    match document.get("cli_auth_credentials_store") {
        None => Ok(()),
        Some(item) => match item.as_str() {
            Some("file") => Ok(()),
            Some(_) => Err(ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED.to_string()),
            None => Err(ERR_CODEX_CONFIG_UNREADABLE.to_string()),
        },
    }
}

#[derive(Clone)]
pub struct CodexClaims {
    pub email: Option<String>,
    pub account_id: Option<String>,
    pub plan: Option<String>,
    /// `exp` in milliseconds. Identity reads ignore it on purpose -- an expired
    /// token still names its owner -- but usage lookups need it to decide
    /// whether the token is worth sending.
    pub expires_at_ms: Option<i64>,
}

pub fn decode_id_token_claims(jwt: &str) -> Result<CodexClaims, String> {
    let parts = jwt.split('.').collect::<Vec<_>>();
    if parts.len() != 3 {
        return Err(ERR_CODEX_IDENTITY_INVALID.to_string());
    }
    let raw = URL_SAFE_NO_PAD
        .decode(parts[1])
        .map_err(|_| ERR_CODEX_IDENTITY_INVALID.to_string())?;
    let value: Value =
        serde_json::from_slice(&raw).map_err(|_| ERR_CODEX_IDENTITY_INVALID.to_string())?;
    let auth = value
        .get("https://api.openai.com/auth")
        .unwrap_or(&Value::Null);
    Ok(CodexClaims {
        email: value
            .get("email")
            .and_then(Value::as_str)
            .map(str::to_string),
        account_id: auth
            .get("chatgpt_account_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        plan: auth
            .get("chatgpt_plan_type")
            .and_then(Value::as_str)
            .map(str::to_string),
        expires_at_ms: value
            .get("exp")
            .and_then(Value::as_i64)
            .and_then(|exp| exp.checked_mul(1000)),
    })
}

fn blank() -> CliLiveLogin {
    CliLiveLogin {
        provider: CliProvider::Codex,
        present: false,
        email: None,
        identity_key: None,
        plan: None,
        org_name: None,
        matched_profile_id: None,
        error: None,
    }
}

fn read_auth(path: &Path) -> io::Result<String> {
    let text = fs::read_to_string(path);
    #[cfg(test)]
    super::between_reads::note(path);
    text
}

/// The live login and the copy to save, both from one read: another CLI can sign
/// in between two reads, and the copy would then hold someone else's tokens.
pub(super) fn read_live_copy(paths: &CodexPaths) -> (CliLiveLogin, Option<CodexSnapshot>) {
    if !paths.auth.is_file() {
        return (blank(), None);
    }
    match read_auth(&paths.auth) {
        Ok(text) => (
            identity_from_text(&text),
            Some(CodexSnapshot {
                version: 1,
                provider: CliProvider::Codex,
                captured_at: Utc::now().to_rfc3339(),
                auth_text: text,
            }),
        ),
        Err(_) => {
            let mut login = blank();
            login.error = Some(ERR_CODEX_IDENTITY_UNREADABLE.to_string());
            (login, None)
        }
    }
}

pub fn read_live_identity(paths: &CodexPaths) -> CliLiveLogin {
    read_live_copy(paths).0
}

/// Who the text of an auth.json belongs to.
pub(super) fn identity_from_text(text: &str) -> CliLiveLogin {
    let value: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(_) => {
            let mut login = blank();
            login.error = Some(ERR_CODEX_IDENTITY_INVALID.to_string());
            return login;
        }
    };
    let tokens = value.get("tokens").unwrap_or(&Value::Null);
    let claims = tokens
        .get("id_token")
        .and_then(Value::as_str)
        .map(decode_id_token_claims)
        .transpose();
    match claims {
        Err(error) => {
            let mut login = blank();
            login.error = Some(error);
            login
        }
        Ok(claims) => CliLiveLogin {
            provider: CliProvider::Codex,
            present: true,
            email: claims.as_ref().and_then(|claims| claims.email.clone()),
            identity_key: claims
                .as_ref()
                .and_then(|claims| claims.account_id.clone())
                .or_else(|| {
                    tokens
                        .get("account_id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }),
            plan: claims.and_then(|claims| claims.plan),
            org_name: None,
            matched_profile_id: None,
            error: None,
        },
    }
}

pub fn capture(paths: &CodexPaths) -> Result<(CodexSnapshot, CliLiveLogin), String> {
    let (live, copy) = read_live_copy(paths);
    let copy = copy.ok_or_else(|| ERR_LIVE_LOGIN_UNAVAILABLE.to_string())?;
    if let Some(error) = &live.error {
        return Err(error.clone());
    }
    Ok((copy, live))
}

pub fn restore(paths: &CodexPaths, snapshot: &CodexSnapshot) -> Result<(), String> {
    let value: Value =
        serde_json::from_str(&snapshot.auth_text).map_err(|_| ERR_SNAPSHOT_INVALID.to_string())?;
    if value.get("tokens").is_none() {
        return Err(ERR_SNAPSHOT_INVALID.to_string());
    }
    write_atomic(&paths.auth, snapshot.auth_text.as_bytes())
        .map_err(|_| ERR_RESTORE_FAILED.to_string())
}

#[cfg(test)]
mod storage_tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn absent_config_or_store_key_defaults_to_file() {
        let dir = tempdir().unwrap();
        let paths = CodexPaths { auth: dir.path().join("auth.json") };
        assert_eq!(ensure_file_credentials_store(&paths), Ok(()));
        for text in ["", "model = 'example'", "[profiles.example]\ncli_auth_credentials_store = 'keyring'\n"] {
            fs::write(dir.path().join("config.toml"), text).unwrap();
            assert_eq!(ensure_file_credentials_store(&paths), Ok(()));
        }
    }

    #[test]
    fn file_store_accepts_toml_quotes_comments_and_unrelated_tables() {
        let dir = tempdir().unwrap();
        let paths = CodexPaths { auth: dir.path().join("auth.json") };
        for text in [
            "cli_auth_credentials_store = \"file\" # explicit store\n[profiles.example]\nmodel = 'example'\n",
            "'cli_auth_credentials_store' = 'file'\n",
        ] {
            fs::write(dir.path().join("config.toml"), text).unwrap();
            assert_eq!(ensure_file_credentials_store(&paths), Ok(()));
        }
    }

    #[test]
    fn non_file_stores_are_refused_including_unknown_future_values() {
        let dir = tempdir().unwrap();
        let paths = CodexPaths { auth: dir.path().join("auth.json") };
        for store in ["keyring", "auto", "ephemeral", "unknown"] {
            let text = format!("cli_auth_credentials_store = \"{store}\"\n");
            fs::write(dir.path().join("config.toml"), &text).unwrap();
            assert_eq!(ensure_file_credentials_store(&paths).err().as_deref(),
                Some(ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED));
            assert_eq!(fs::read_to_string(dir.path().join("config.toml")).unwrap(), text);
        }
    }

    #[test]
    fn invalid_toml_or_store_type_cannot_silently_default_to_file() {
        let dir = tempdir().unwrap();
        let paths = CodexPaths { auth: dir.path().join("auth.json") };
        for text in ["broken = [", "cli_auth_credentials_store = 1",
            "cli_auth_credentials_store = ['file']", "[cli_auth_credentials_store]"] {
            fs::write(dir.path().join("config.toml"), text).unwrap();
            assert_eq!(ensure_file_credentials_store(&paths).err().as_deref(),
                Some(ERR_CODEX_CONFIG_UNREADABLE));
        }
    }

    #[test]
    fn unreadable_config_cannot_silently_default_to_file() {
        let dir = tempdir().unwrap();
        let paths = CodexPaths { auth: dir.path().join("auth.json") };
        fs::create_dir(dir.path().join("config.toml")).unwrap();
        assert_eq!(ensure_file_credentials_store(&paths).err().as_deref(),
            Some(ERR_CODEX_CONFIG_UNREADABLE));
    }
}
