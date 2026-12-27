use crate::cli_accounts::json_splice::{
    array_element_ranges, ensure_unique_top_level_member, ensure_unique_top_level_members,
    find_top_level_member, replace_top_level_member, without_top_level_members, SpliceError,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(any(windows, test))]
pub(crate) fn normalize_windows_profile_name(name: &str) -> String {
    name.to_ascii_lowercase()
}

/// Windows lock names must distinguish the profile's actual data file. Scope
/// tags keep the default file distinct from a user profile named "default".
#[cfg(any(windows, test))]
fn data_mutex_name(profile: Option<&str>, test_pid: Option<u32>) -> String {
    let scope = profile.map(|name| format!("profile-{}", normalize_windows_profile_name(name)))
        .unwrap_or_else(|| "default".to_string());
    match test_pid {
        Some(pid) => format!("Local\\miyazaki-{}-data-json-test-{scope}-{pid}", env!("CARGO_PKG_NAME")),
        None => format!("Local\\miyazaki-{}-data-json-scope-{scope}", env!("CARGO_PKG_NAME")),
    }
}

#[cfg(target_os = "windows")]
mod interprocess_data_lock {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};

    const LOCK_TIMEOUT_MS: u32 = 30_000;

    pub struct DataLockGuard(HANDLE);

    impl Drop for DataLockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = ReleaseMutex(self.0);
                let _ = CloseHandle(self.0);
            }
        }
    }

    pub(super) fn mutex_name() -> String {
        super::data_mutex_name(crate::test_profile::name(), if cfg!(test) { Some(std::process::id()) } else { None })
    }

    pub fn acquire() -> Result<DataLockGuard, String> {
        acquire_with_timeout(std::time::Duration::from_millis(LOCK_TIMEOUT_MS.into()))
    }

    pub fn acquire_with_timeout(timeout: std::time::Duration) -> Result<DataLockGuard, String> {
        acquire_named(&mutex_name(), timeout)
    }

    pub(super) fn acquire_named(name: &str, timeout: std::time::Duration) -> Result<DataLockGuard, String> {
        let wide_name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(wide_name.as_ptr())) }
            .map_err(|error| format!("Failed to create data-file mutex: {error}"))?;
        let wait_result = unsafe { WaitForSingleObject(handle, timeout.as_millis().min(u128::from(LOCK_TIMEOUT_MS)) as u32) };

        if wait_result == WAIT_OBJECT_0 || wait_result == WAIT_ABANDONED {
            return Ok(DataLockGuard(handle));
        }

        unsafe {
            let _ = CloseHandle(handle);
        }

        if wait_result == WAIT_TIMEOUT {
            Err("Timed out waiting for data-file mutex".to_string())
        } else {
            Err(format!(
                "Unexpected data-file mutex wait result: {wait_result:?}"
            ))
        }
    }
}

#[cfg(unix)]
mod interprocess_data_lock {
    use std::fs::{self, File, OpenOptions};
    use std::os::fd::AsRawFd;
    use std::path::Path;
    use std::thread;
    use std::time::{Duration, Instant};

    const LOCK_TIMEOUT: Duration = Duration::from_secs(30);
    const LOCK_RETRY_INTERVAL: Duration = Duration::from_millis(50);

    pub struct DataLockGuard(File);

    impl Drop for DataLockGuard {
        fn drop(&mut self) {
            unsafe {
                libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }


    fn acquire_at(runtime_dir: &Path) -> Result<DataLockGuard, String> {
        acquire_at_with_timeout(runtime_dir, LOCK_TIMEOUT)
    }

    pub(super) fn acquire_at_with_timeout(runtime_dir: &Path, timeout: Duration) -> Result<DataLockGuard, String> {
        acquire_named_at(runtime_dir, "data.json.lock", timeout)
    }

    pub(super) fn acquire_named_at(runtime_dir: &Path, file_name: &str, timeout: Duration) -> Result<DataLockGuard, String> {
        fs::create_dir_all(runtime_dir)
            .map_err(|error| format!("Failed to create data-file lock directory: {error}"))?;
        // Nothing is ever written into this file — it exists only to carry
        // the flock — so truncation is irrelevant. Say so, rather than leave
        // the behaviour to the default.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(runtime_dir.join(file_name))
            .map_err(|error| format!("Failed to open data-file lock: {error}"))?;
        let started = Instant::now();

        loop {
            let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if result == 0 {
                return Ok(DataLockGuard(file));
            }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EWOULDBLOCK)
                && error.raw_os_error() != Some(libc::EAGAIN)
            {
                return Err(format!("Failed to acquire data-file lock: {error}"));
            }
            if started.elapsed() >= timeout {
                return Err("Timed out waiting for data-file lock".to_string());
            }
            thread::sleep(LOCK_RETRY_INTERVAL.min(timeout.saturating_sub(started.elapsed())));
        }
    }

    pub fn acquire() -> Result<DataLockGuard, String> {
        acquire_with_timeout(LOCK_TIMEOUT)
    }

    pub fn acquire_with_timeout(timeout: Duration) -> Result<DataLockGuard, String> {
        acquire_at_with_timeout(&crate::test_profile::runtime_dir()?, timeout)
    }

    #[cfg(test)]
    pub fn acquire_for_runtime_dir(runtime_dir: &Path) -> Result<DataLockGuard, String> {
        acquire_at(runtime_dir)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuppressedAgentSessionConfig {
    pub agent_kind: String,
    pub agent_session_id: String,
    #[serde(default)]
    pub claude_session_id: Option<String>,
}

fn skip_turn_marks(value: &Option<Vec<TurnMarkPersistConfig>>) -> bool {
    value.as_ref().map_or(true, |marks| marks.is_empty())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TurnMarkPersistConfig {
    pub label: String,
    pub at: u64,
    pub lines_from_bottom: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaneTabOriginConfig {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_tab_id: Option<String>,
}

// Only auxiliary delegation fields are tolerant; required layout fields remain strict.
fn optional_delegation_id<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value.as_str().map(str::to_owned))
}

fn optional_delegation_timestamp<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<i64>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    // JavaScript safe integer range keeps Rust/TS persistence lossless.
    Ok(value.as_i64().filter(|at| (0..=9_007_199_254_740_991).contains(at)))
}

fn is_blocked_launch_env_key(key: &str) -> bool {
    [
        "CLAUDE_CODE_OAUTH_TOKEN", "MYCMUX_LAUNCH_ACCOUNT", "CODEX_HOME", "GROK_HOME",
        "CODEX_SQLITE_HOME", "GROK_AUTH_PATH", "GROK_LEADER_SOCKET", "MYCMUX_ACCOUNT_HOME_KIND",
        "MYCMUX_CLI_LOGIN_ID", "MYCMUX_GROK_KEEPALIVE", "MYCMUX_LAUNCH_CODEX_COLLAB",
        "MYCMUX_LAUNCH_COLLAB",
        "MYCMUX_LAUNCH_SUBAGENT_MODELS",
        "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
        "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
        "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
        "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
        "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
        "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
        "MYCMUX_LAUNCH_PROFILE",
        "MYCMUX_LAUNCH_PROFILE_RECORD",
        "MYCMUX_LAUNCH_CLAUDE_FRESH",
        "CODEX_COLLAB",
        "AGY_COLLAB",
        "GROK_COLLAB",
        "MYCMUX_COLLAB",
        "MYCMUX_COLLAB_CODEX_MODELS",
        "MYCMUX_COLLAB_CODEX_EFFORT",
        "MYCMUX_COLLAB_AGY_MODELS",
        "MYCMUX_COLLAB_AGY_EFFORT",
        "MYCMUX_COLLAB_GROK_MODELS",
        "MYCMUX_COLLAB_GROK_EFFORT",
        "MYCMUX_SUBAGENT_MODELS",
        // Retired single-model keys are still stripped from inherited or persisted env.
        "MYCMUX_LAUNCH_SUBAGENT_MODEL",
        "MYCMUX_LAUNCH_COLLAB_CODEX_MODEL",
        "MYCMUX_LAUNCH_COLLAB_AGY_MODEL",
        "MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL",
        "MYCMUX_COLLAB_CODEX_MODEL",
        "MYCMUX_COLLAB_AGY_MODEL",
    ]
    .iter()
    .any(|name| key.eq_ignore_ascii_case(name))
}

fn scrub_launch_secrets(env: Option<HashMap<String, String>>) -> Option<HashMap<String, String>> {
    env.map(|mut env| {
        env.retain(|key, _| !is_blocked_launch_env_key(key));
        env
    })
}

fn serialize_launch_env<S: serde::Serializer>(env: &Option<HashMap<String, String>>, serializer: S) -> Result<S::Ok, S::Error> {
    scrub_launch_secrets(env.clone()).serialize(serializer)
}

fn deserialize_launch_env<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<HashMap<String, String>>, D::Error> {
    Option::<HashMap<String, String>>::deserialize(deserializer).map(scrub_launch_secrets)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutLaunchCheck {
    pub session_id: Option<String>,
    pub tab_id: String,
    pub kind: String,
    pub account_id: Option<String>,
    pub conversation_id: String,
    pub created_at: u64,
    pub has_turns: bool,
}

fn optional_layout_check<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<LayoutLaunchCheck>, D::Error> {
    // A malformed hint must not quarantine the entire layout.
    Ok(serde_json::from_value(serde_json::Value::deserialize(deserializer)?).ok())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaneTabConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_account_id: Option<String>,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub agent_id: String,
    pub label: Option<String>,
    /// Who set `label`: "user", "ai", or a scripted "launch". Unknown/absent
    /// provenance is handled conservatively by the naming frontend.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name_source: Option<String>,
    #[serde(default)]
    pub r#type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub html_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_path: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub last_process: Option<String>,
    #[serde(default)]
    pub claude_session_id: Option<String>,
    #[serde(default)]
    pub agent_kind: Option<String>,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub suppressed_agent_sessions: Option<Vec<SuppressedAgentSessionConfig>>,
    #[serde(default, serialize_with = "serialize_launch_env", deserialize_with = "deserialize_launch_env")]
    pub launch_env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub terminal_snapshot: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "skip_turn_marks")]
    pub turn_marks: Option<Vec<TurnMarkPersistConfig>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<PaneTabOriginConfig>,
    #[serde(default, deserialize_with = "optional_delegation_id", skip_serializing_if = "Option::is_none")]
    pub delegated_by_tab_id: Option<String>,
    #[serde(default, deserialize_with = "optional_delegation_id", skip_serializing_if = "Option::is_none")]
    pub delegated_by_agent_session_id: Option<String>,
    #[serde(default, deserialize_with = "optional_delegation_timestamp", skip_serializing_if = "Option::is_none")]
    pub delegated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_target: Option<String>,
    // Serde also accepts legacy arrays, so new fields must follow the original slots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_label: Option<String>,
    #[serde(default, deserialize_with = "optional_layout_check", skip_serializing_if = "Option::is_none")]
    pub pending_layout_check: Option<LayoutLaunchCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaneConfig {
    #[serde(default)]
    pub pane_id: Option<String>,
    pub agent_id: String,
    pub label: Option<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub last_process: Option<String>,
    #[serde(default)]
    pub claude_session_id: Option<String>,
    #[serde(default)]
    pub agent_kind: Option<String>,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub suppressed_agent_sessions: Option<Vec<SuppressedAgentSessionConfig>>,
    #[serde(default, serialize_with = "serialize_launch_env", deserialize_with = "deserialize_launch_env")]
    pub launch_env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub active_tab_id: Option<String>,
    #[serde(default)]
    pub pinned_tab_id: Option<String>,
    #[serde(default)]
    pub tabs: Option<Vec<PaneTabConfig>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetachedPaneOriginConfig {
    pub workspace_id: String,
    pub pane_id: String,
    pub tab_id: String,
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_size: Option<usize>,
}

/// Where a detached workspace's window sat, in logical pixels.
///
/// Written by the save path from the live window rather than by the frontend:
/// only Rust can read another window's frame, and the window that owns the
/// workspace is the one that knows where it is. Read at startup to open the
/// window again where the user left it (2026-09-17).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowFrameConfig {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Optional window ownership added without changing schema 1. Older readers
/// ignore it and can still open every workspace in their main window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowGroupConfig {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decorated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_tearout: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximized: Option<bool>,
    // New frames use the inner size accepted by Tauri's window builder. The
    // legacy window_frame remains an outer frame for downgrade compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<WindowFrameConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_tab_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_group: Option<WindowGroupConfig>,
    #[serde(default)]
    pub detached: Option<bool>,
    #[serde(default)]
    pub detached_from: Option<DetachedPaneOriginConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_frame: Option<WindowFrameConfig>,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_source: Option<String>,
    pub grid_template_id: String,
    pub panes: Vec<PaneConfig>,
    pub created_at: u64,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub pet: Option<String>,
    // Legacy row-first fields (kept for deserialization of old data)
    #[serde(default)]
    pub split_rows: Option<Vec<Vec<usize>>>,
    #[serde(default)]
    pub row_sizes: Option<Vec<f64>>,
    #[serde(default)]
    pub column_sizes: Option<Vec<Vec<f64>>>,
    // New column-first layout fields
    #[serde(default)]
    pub split_columns: Option<Vec<Vec<usize>>>,
    #[serde(default)]
    pub column_widths: Option<Vec<f64>>,
    #[serde(default)]
    pub row_heights_per_col: Option<Vec<Vec<f64>>>,
    // Which dividers the user dragged. Added 2026-09-16 without a schema bump:
    // data.json files written before it simply have no pins, which reads as
    // "nothing was ever dragged" on the frontend.
    #[serde(default)]
    pub column_divider_pins: Option<Vec<bool>>,
    #[serde(default)]
    pub row_divider_pins_per_col: Option<Vec<Vec<bool>>>,
}

fn default_true() -> bool {
    true
}

fn default_schema_version() -> u32 {
    CURRENT_SCHEMA_VERSION
}

pub const CURRENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind")]
pub enum PersistentStorageError {
    #[serde(rename = "unsupportedSchema")]
    UnsupportedSchema {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        message: String,
    },
    #[serde(rename = "invalidPayloadSchema")]
    InvalidPayloadSchema {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        message: String,
    },
    #[serde(rename = "unsupportedPlatform")]
    UnsupportedPlatform { message: String },
    #[serde(rename = "storage")]
    Storage { message: String },
}

impl PersistentStorageError {
    pub fn unsupported_schema(schema_version: u32) -> Self {
        Self::UnsupportedSchema {
            schema_version,
            message: unsupported_schema_error(schema_version),
        }
    }

    fn invalid_payload_schema(schema_version: u32) -> Self {
        Self::InvalidPayloadSchema {
            schema_version,
            message: format!(
                "data.json payload schema version {schema_version} does not match current schema {CURRENT_SCHEMA_VERSION}"
            ),
        }
    }

    // The wire kind is part of the contract `ipc.ts` decodes, and
    // test_data_json_schema_guard_contract.py pins the cfg that keeps this
    // constructor reachable off Windows. Nothing calls it there today -- the
    // platform seal that used to is gone -- so clippy would flag it as dead;
    // the allow says that is deliberate rather than an oversight, and keeps the
    // variant constructible if a non-Windows path ever needs to refuse a write
    // again.
    #[cfg_attr(not(test), allow(dead_code))]
    #[cfg(any(test, not(windows)))]
    fn unsupported_platform(message: impl Into<String>) -> Self {
        Self::UnsupportedPlatform {
            message: message.into(),
        }
    }

    fn storage(message: impl Into<String>) -> Self {
        Self::Storage {
            message: message.into(),
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::UnsupportedSchema { .. } => "unsupportedSchema",
            Self::InvalidPayloadSchema { .. } => "invalidPayloadSchema",
            Self::UnsupportedPlatform { .. } => "unsupportedPlatform",
            Self::Storage { .. } => "storage",
        }
    }

    pub fn schema_version(&self) -> Option<u32> {
        match self {
            Self::UnsupportedSchema { schema_version, .. }
            | Self::InvalidPayloadSchema { schema_version, .. } => Some(*schema_version),
            Self::UnsupportedPlatform { .. }
            | Self::Storage { .. } => None,
        }
    }

    fn message(&self) -> &str {
        match self {
            Self::UnsupportedSchema { message, .. }
            | Self::InvalidPayloadSchema { message, .. }
            | Self::UnsupportedPlatform { message }
            | Self::Storage { message } => message,
        }
    }
}

impl std::fmt::Display for PersistentStorageError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for PersistentStorageError {}

impl From<String> for PersistentStorageError {
    fn from(message: String) -> Self {
        Self::storage(message)
    }
}

impl From<PersistentStorageError> for String {
    fn from(error: PersistentStorageError) -> Self {
        error.to_string()
    }
}

// Zero means persistence has not seen an unsupported schema. Other values are
// the schema version plus one, which lets schema version zero remain valid.
static QUARANTINED_SCHEMA_VERSION: AtomicU64 = AtomicU64::new(0);

fn latch_unsupported_schema(schema_version: u32) {
    let encoded = u64::from(schema_version) + 1;
    let _ =
        QUARANTINED_SCHEMA_VERSION.compare_exchange(0, encoded, Ordering::SeqCst, Ordering::SeqCst);
}

fn quarantined_schema_version() -> Option<u32> {
    QUARANTINED_SCHEMA_VERSION
        .load(Ordering::SeqCst)
        .checked_sub(1)
        .and_then(|value| u32::try_from(value).ok())
}

#[cfg(test)]
pub(crate) fn reset_quarantined_schema_for_test() {
    QUARANTINED_SCHEMA_VERSION.store(0, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn persistence_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    TEST_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .expect("persistence test lock poisoned")
}

fn unsupported_schema_error(schema_version: u32) -> String {
    format!("data.json schema version {schema_version} is not supported by this mycmux build")
}

fn default_theme_tweaks() -> serde_json::Value {
    serde_json::json!({
        "enabled": false,
        "colors": {}
    })
}

fn default_font_family() -> String {
    "'UDEV Gothic NF', 'BIZ UDGothic', ui-monospace, 'MS Gothic', monospace".to_string()
}

fn default_line_height() -> f32 {
    1.35
}

fn default_ui_density() -> String {
    "standard".to_string()
}

fn default_sidebar_width() -> u32 {
    280
}

fn default_ai_provider() -> String {
    crate::ai::AiConfig::default()
        .provider
        .as_storage()
        .to_string()
}
fn default_ai_model() -> String {
    crate::ai::AiConfig::default().model
}

fn default_ui_font_scale() -> f32 {
    1.0
}

fn default_pet_display_mode() -> String {
    "none".to_string()
}

fn default_pet_new_ws_mode() -> String {
    "random".to_string()
}

pub const DEFAULT_AILOG_USD_JPY_RATE: f64 = 150.0;

fn default_ailog_usd_jpy_rate() -> f64 {
    DEFAULT_AILOG_USD_JPY_RATE
}

const LEGACY_AILOG_MIRROR_ROOT_SHA256: [u8; 32] = [
    0xec, 0x5f, 0x23, 0x11, 0x57, 0xf9, 0x71, 0x86, 0xdc, 0x77, 0x4c, 0x51, 0x89, 0xab, 0x49, 0x38,
    0x11, 0x6e, 0xda, 0x2a, 0x8e, 0x16, 0x7e, 0xf2, 0x8e, 0xe8, 0x79, 0xdf, 0xcd, 0x52, 0xb6, 0xad,
];

#[cfg(test)]
thread_local! {
    static TEST_AILOG_MIRROR_ROOT_SHA256: std::cell::Cell<Option<[u8; 32]>> =
        const { std::cell::Cell::new(None) };
}

fn migrate_pending_ailog_mirror_full_text_root(
    settings: &mut AppSettings,
    legacy_digest: &[u8; 32],
) -> Option<bool> {
    use sha2::{Digest, Sha256};

    if settings.ailog_mirror_full_text_root_migrated {
        return None;
    }
    settings.ailog_mirror_full_text_root_migrated = true;
    let cleared = settings.ailog_mirror_full_text_root.as_deref().is_some_and(|root| {
        let digest: [u8; 32] = Sha256::digest(root.as_bytes()).into();
        &digest == legacy_digest
    });
    if cleared {
        settings.ailog_mirror_full_text_root = None;
    }
    Some(cleared)
}

fn default_ailog_mirror_full_text_root() -> Option<String> {
    None
}

/// Invalid stored rates (non-finite or not strictly positive) fall back to
/// the default rather than breaking the money display.
pub fn sanitize_ailog_usd_jpy_rate(rate: f64) -> f64 {
    if rate.is_finite() && rate > 0.0 {
        rate
    } else {
        DEFAULT_AILOG_USD_JPY_RATE
    }
}

/// The provider, model and effort one AI feature uses instead of the shared set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiFeatureSet {
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub family: Option<String>,
    pub effort: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub font_size: u16,
    #[serde(default = "default_line_height")]
    pub line_height: f32,
    #[serde(default = "default_font_family")]
    pub font_family: String,
    pub theme_id: String,
    #[serde(default = "default_theme_tweaks")]
    pub theme_tweaks: serde_json::Value,
    /// UI chrome density ("compact" | "standard" | "relaxed"). Validated on
    /// the frontend (normalizeUiDensity); stored as an opaque string here.
    #[serde(default = "default_ui_density")]
    pub ui_density: String,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    #[serde(default = "default_ui_font_scale")]
    pub ui_font_scale: f32,
    /// An unset source follows the current platform's frontend default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_font_source: Option<String>,
    #[serde(default)]
    pub keybindings: HashMap<String, String>,
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String,
    #[serde(default = "default_ai_model")]
    pub ai_model: String,
    #[serde(default = "default_true")]
    pub ai_enabled: bool,
    /// The AI switch. `None` = not saved by this build yet; `ai_enabled` applies.
    #[serde(default)]
    pub ai_link_enabled: Option<bool>,
    /// Model family of the shared set. When set, calls use its newest model.
    #[serde(default)]
    pub ai_model_family: Option<String>,
    /// `None` is treated as "low".
    #[serde(default)]
    pub ai_effort: Option<String>,
    /// Only the features that differ from the shared set.
    #[serde(default)]
    pub ai_feature_sets: BTreeMap<String, AiFeatureSet>,
    /// Conversation text size. `None` = never changed.
    #[serde(default)]
    pub chat_font_size: Option<u16>,
    /// A new data.json starts at `Some(false)`; `None` in an older file means
    /// the user has not been asked yet.
    #[serde(default)]
    pub ailog_auto_summary_enabled: Option<bool>,
    #[serde(default)]
    pub tab_naming_ai_enabled: Option<bool>,
    /// Saved atomically with the layout, without changing the file schema.
    #[serde(default)]
    pub tab_name_version: u32,
    /// `None` means this build has not migrated or explicitly saved the
    /// setting yet. The frontend supplies the effective UI default.
    #[serde(default)]
    pub auto_pane_naming_enabled: Option<bool>,
    #[serde(default)]
    pub auto_workspace_naming_enabled: Option<bool>,
    /// `None` is distinct from the explicit opt-out `Some(false)`.
    #[serde(default)]
    pub reply_draft_suggestions_enabled: Option<bool>,
    /// When true, persistence is triggered by Zustand subscribers + debounce
    /// instead of a fixed interval. Rollback switch for Phase A.
    #[serde(default = "default_true")]
    pub dirty_save_mode: bool,
    /// When true, inject a shell-specific OSC 7 hook so CWD updates flow
    /// instantly from bash/fish (zsh/pwsh fall back to sysinfo). Rollback
    /// switch for Phase B.
    #[serde(default = "default_true")]
    pub osc7_tracking_enabled: bool,
    #[serde(default = "default_pet_display_mode")]
    pub pet_display_mode: String,
    #[serde(default = "default_pet_new_ws_mode")]
    pub pet_new_ws_mode: String,
    #[serde(default)]
    pub pet_disabled: Vec<String>,
    #[serde(default)]
    pub pet_fixed_id: Option<String>,
    /// Frontend-owned, versioned random cycle. Unknown bags remain repairable.
    #[serde(default)]
    pub pet_random_bag: Option<serde_json::Value>,
    /// Yen per US dollar used by the AI log money display. Unit prices stay
    /// in USD; the renderer multiplies at format time.
    #[serde(default = "default_ailog_usd_jpy_rate")]
    pub ailog_usd_jpy_rate: f64,
    /// Opt-in destination for compressed full-text transcript copies.
    #[serde(default = "default_ailog_mirror_full_text_root")]
    pub ailog_mirror_full_text_root: Option<String>,
    #[serde(default)]
    pub ailog_mirror_full_text_root_migrated: bool,
    /// Read-only fallback for missing Claude project transcripts. Empty disables it.
    #[serde(default)]
    pub ailog_claude_fallback_root: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            font_size: 14,
            line_height: default_line_height(),
            font_family: default_font_family(),
            theme_id: "yoru-cafe".to_string(),
            theme_tweaks: default_theme_tweaks(),
            ui_density: default_ui_density(),
            sidebar_width: default_sidebar_width(),
            ui_font_scale: default_ui_font_scale(),
            ui_font_source: None,
            keybindings: HashMap::new(),
            ai_provider: default_ai_provider(),
            ai_model: default_ai_model(),
            ai_enabled: true,
            ai_link_enabled: None,
            ai_model_family: None,
            ai_effort: None,
            ai_feature_sets: BTreeMap::new(),
            chat_font_size: None,
            ailog_auto_summary_enabled: Some(false),
            tab_naming_ai_enabled: None,
            tab_name_version: 1,
            auto_pane_naming_enabled: None,
            auto_workspace_naming_enabled: None,
            reply_draft_suggestions_enabled: None,
            dirty_save_mode: true,
            osc7_tracking_enabled: true,
            pet_display_mode: default_pet_display_mode(),
            pet_new_ws_mode: default_pet_new_ws_mode(),
            pet_disabled: Vec::new(),
            pet_fixed_id: None,
            pet_random_bag: None,
            ailog_usd_jpy_rate: default_ailog_usd_jpy_rate(),
            ailog_mirror_full_text_root: default_ailog_mirror_full_text_root(),
            ailog_mirror_full_text_root_migrated: true,
            ailog_claude_fallback_root: None,
        }
    }
}

impl AppSettings {
    /// Returns whether a pending migration cleared the old destination.
    fn migrate_ailog_mirror_full_text_root(&mut self) -> Option<bool> {
        #[cfg(test)]
        if let Some(digest) = TEST_AILOG_MIRROR_ROOT_SHA256.with(|digest| digest.get()) {
            return migrate_pending_ailog_mirror_full_text_root(self, &digest);
        }
        migrate_pending_ailog_mirror_full_text_root(self, &LEGACY_AILOG_MIRROR_ROOT_SHA256)
    }
}

// NOTE: no `deny_unknown_fields` here on purpose. Retired keys (the former
// `pinned_roots`, dropped with the file-explorer sidebar; `remote_enabled` and
// `remote_bind_all`, dropped with the built-in phone server in 2026-09) can
// still be present in an existing data.json; serde must ignore them rather
// than fail the whole load.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistentData {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub workspaces: Vec<WorkspaceConfig>,
    pub settings: AppSettings,
    #[serde(default)]
    pub active_workspace_id: Option<String>,
    #[serde(default)]
    pub active_pane_id: Option<String>,
    #[serde(default)]
    pub active_tab_id: Option<String>,
}

impl Default for PersistentData {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            workspaces: Vec::new(),
            settings: AppSettings::default(),
            active_workspace_id: None,
            active_pane_id: None,
            active_tab_id: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LayoutCounts {
    pub workspaces: usize,
    pub tabs: usize,
}

impl PersistentData {
    pub(crate) fn layout_counts(&self) -> LayoutCounts {
        LayoutCounts {
            workspaces: self.workspaces.len(),
            tabs: self.workspaces.iter().flat_map(|workspace| &workspace.panes)
                .map(|pane| pane.tabs.as_ref().map_or(1, Vec::len))
                .sum(),
        }
    }
}

pub(crate) fn large_tab_drop(before: usize, after: usize) -> bool {
    before >= 4 && after <= (before - 1) / 2
}

impl LayoutCounts {
    fn shrank_to(self, after: Self) -> bool {
        large_tab_drop(self.tabs, after.tabs) || (self.workspaces >= 3 && after.workspaces <= 1)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentDataEnvelope {
    pub schema_version: u32,
    pub data: Option<PersistentData>,
    pub supported: bool,
    #[serde(skip)]
    settings_unreadable: bool,
}

impl PersistentDataEnvelope {
    fn supported(data: PersistentData) -> Self {
        Self {
            schema_version: data.schema_version,
            data: Some(data),
            supported: true,
            settings_unreadable: false,
        }
    }

    fn unsupported(schema_version: u32) -> Self {
        Self {
            schema_version,
            data: None,
            supported: false,
            settings_unreadable: true,
        }
    }
}

fn save_lock() -> &'static Mutex<()> {
    static SAVE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    SAVE_LOCK.get_or_init(|| Mutex::new(()))
}

fn data_path(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let default_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data dir: {e}"))?;
    let dir = crate::test_profile::app_data_dir_from(default_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;
    Ok(dir.join("data.json"))
}

pub(crate) trait PersistentDataTarget {
    fn persistent_data_path(&self) -> Result<PathBuf, String>;
    fn is_quitting(&self) -> bool { false }
}

impl PersistentDataTarget for tauri::AppHandle {
    fn persistent_data_path(&self) -> Result<PathBuf, String> {
        data_path(self)
    }

    fn is_quitting(&self) -> bool {
        crate::commands::quit::is_quitting(self)
    }
}

pub(crate) const APP_LAYOUT_DIR_PREFIX: &str = "com.miyazaki.mycmux";

pub(crate) struct LayoutActivityGuard {
    _lock: interprocess_data_lock::DataLockGuard,
}

pub(crate) fn lock_layout_activity(root: &Path, timeout: Duration) -> Result<LayoutActivityGuard, String> {
    #[cfg(windows)]
    let lock = {
        use sha2::{Digest, Sha256};
        let normalized = root.to_string_lossy().replace('\\', "/").to_lowercase();
        let name = format!("Local\\mycmux-layout-activity-{:x}", Sha256::digest(normalized.as_bytes()));
        interprocess_data_lock::acquire_named(&name, timeout)?
    };
    #[cfg(unix)]
    let lock = interprocess_data_lock::acquire_named_at(root, ".mycmux-layout-activity.lock", timeout)?;
    Ok(LayoutActivityGuard { _lock: lock })
}

/// The startup sweep can inspect all app variants and profiles under the same
/// parent. Their data.json and scrollback commits take that same scope lock.
pub(crate) fn lock_layout_directory(dir: &Path, timeout: Duration) -> Result<Option<LayoutActivityGuard>, String> {
    let app = dir.parent().filter(|parent| parent.file_name().is_some_and(|name| name == "profiles"))
        .and_then(Path::parent).unwrap_or(dir);
    let shared = app.file_name().and_then(|name| name.to_str())
        .filter(|name| name.starts_with(APP_LAYOUT_DIR_PREFIX)).and_then(|_| app.parent());
    shared.map(|root| lock_layout_activity(root, timeout)).transpose()
}

const RUN_IN_PROGRESS: &[u8] = b"running\n";
const COORDINATED_QUIT: &[u8] = b"coordinated-quit\n";
const CLOSED: &[u8] = b"closed\n";

fn write_run_marker(path: &Path, status: &[u8]) -> Result<(), String> {
    crate::util::atomic_write::AtomicWrite::new("run marker", "Failed to install run marker")
        .write_bytes(path, status)
}

fn start_run_marker(path: &Path) -> Result<bool, String> {
    let previous = match fs::read(path) {
        Ok(contents) => contents == RUN_IN_PROGRESS,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("Failed to read run marker: {error}")),
    };
    write_run_marker(path, RUN_IN_PROGRESS)?;
    Ok(previous)
}

pub(crate) fn record_run_start(app: &tauri::AppHandle) {
    match data_path(app).and_then(|data| start_run_marker(&data.with_file_name("persist-run"))) {
        Ok(true) => crate::diag::log("[persist] previous run ended without closing (killed, crashed or powered off)"),
        Ok(false) => {}
        Err(error) => crate::diag_warn!("persist", "{error}"),
    }
}

/// Closing the last window ends the run without the quit exchange. Left as "running",
/// the next start would report every such exit as if the app had been killed.
pub(crate) fn record_run_closed(app: &tauri::AppHandle) {
    if let Err(error) = data_path(app).and_then(|data| record_layout_exit(&data, Instant::now())) {
        crate::diag_warn!("persist", "{error}");
    }
    if let Err(error) = data_path(app).and_then(|data| close_run_marker(&data.with_file_name("persist-run"))) {
        crate::diag_warn!("persist", "{error}");
    }
}

fn close_run_marker(path: &Path) -> Result<(), String> {
    match fs::read(path) {
        Ok(contents) if contents == RUN_IN_PROGRESS => write_run_marker(path, CLOSED),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Failed to read run marker: {error}")),
    }
}

pub(crate) fn record_coordinated_quit(app: &tauri::AppHandle) {
    if let Err(error) = data_path(app).and_then(|data| record_layout_exit(&data, Instant::now())) {
        crate::diag_warn!("persist", "{error}");
    }
    if let Err(error) = data_path(app)
        .and_then(|data| write_run_marker(&data.with_file_name("persist-run"), COORDINATED_QUIT))
    {
        crate::diag_warn!("persist", "{error}");
    }
}

#[cfg(test)]
impl PersistentDataTarget for Path {
    fn persistent_data_path(&self) -> Result<PathBuf, String> {
        Ok(self.to_path_buf())
    }
}

pub(crate) fn scrollback_dir(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    let path = data_path(app_handle)?;
    let parent = path
        .parent()
        .ok_or_else(|| "data path has no parent".to_string())?;
    Ok(parent.join("scrollback"))
}

// Compare save times on a steady clock during one run. A restarted app can
// still encounter future-dated backups, which the generation gate handles.
fn layout_write_time() -> SystemTime {
    static ORIGIN: std::sync::OnceLock<(SystemTime, Instant)> = std::sync::OnceLock::new();
    let (wall, anchor) = ORIGIN.get_or_init(|| (SystemTime::now(), Instant::now()));
    *wall + anchor.elapsed()
}

fn timestamp_nanos(now: SystemTime) -> u128 {
    now.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

fn backup_path_for(path: &Path, reason: &str) -> PathBuf {
    let mut timestamp = timestamp_nanos(layout_write_time());
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");

    let pid = std::process::id();
    loop {
        let candidate = path.with_file_name(format!("{file_name}.{reason}-{timestamp}-{pid}.bak"));
        if !candidate.exists() {
            return candidate;
        }
        timestamp += 1;
    }
}

fn pre_replace_backup_stamp<'a>(path: &Path, candidate: &'a Path) -> Option<&'a str> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");
    candidate.file_name()?.to_str()?
        .strip_prefix(&format!("{file_name}.pre-replace-"))?
        .strip_suffix(".bak")
}

fn deferred_shrink_backup_timestamp(path: &Path, backup: &Path) -> Option<u128> {
    let stamp = pre_replace_backup_stamp(path, backup)?.strip_prefix("shrink-")?;
    parse_backup_timestamp(stamp)
}

fn backup_entries(dir: &Path) -> std::io::Result<Vec<fs::DirEntry>> {
    match fs::read_dir(dir) {
        Ok(entries) => entries.collect(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn pre_replace_backup_list(path: &Path) -> std::io::Result<Vec<PathBuf>> {
    let Some(parent) = path.parent() else {
        return Ok(Vec::new());
    };
    let mut backups = Vec::new();
    for entry in backup_entries(parent)? {
        let candidate = entry.path();
        if pre_replace_backup_stamp(path, &candidate).is_some() && entry.file_type()?.is_file() {
            backups.push(candidate);
        }
    }
    backups.sort_by_key(|backup| std::cmp::Reverse((pre_replace_stamp(path, backup), backup.clone())));
    Ok(backups)
}

fn pre_replace_backups(path: &Path) -> Vec<PathBuf> {
    pre_replace_backup_list(path).unwrap_or_default()
}

fn cleanup_old_pre_replace_backups(
    path: &Path, keep: &Path, archive_available: bool, recovered: Option<&RecoveryBackupSource>,
    offered: &HashSet<String>,
) {
    const MAX_DEFERRED_SHRINK_BACKUPS: usize = 20;
    let mut backups: Vec<_> = pre_replace_backups(path)
        .into_iter()
        .filter(|backup| {
            let stamp = pre_replace_stamp(path, backup);
            backup != keep && !offered.contains(&recovery_id(stamp))
                && !recovered.is_some_and(|source| source.path == *backup && source.stamp.order == stamp.order)
        })
        .map(|backup| (deferred_shrink_backup_timestamp(path, &backup), backup))
        .collect();
    backups.sort_unstable_by_key(|(stamp, backup)| {
        std::cmp::Reverse((stamp.is_some(), pre_replace_stamp(path, backup), backup.clone()))
    });
    // The just-written copy is protected even if the system clock moved back.
    let mut deferred_count = usize::from(deferred_shrink_backup_timestamp(path, keep).is_some());
    for (deferred_timestamp, backup) in backups {
        if let Some(timestamp) = deferred_timestamp {
            // A fresh generation can contain a smaller layout, so archive the
            // original bytes before releasing protection for this copy.
            let archived = archive_available
                && archive_layout_from(&backup, path, BackupKind::Shrink, timestamp, None)
                    .inspect_err(|_| {
                        crate::diag_warn!("persist", "could not archive the protected pre-replace backup");
                    })
                    .is_ok();
            if !archived && deferred_count < MAX_DEFERRED_SHRINK_BACKUPS {
                deferred_count += 1;
                continue;
            }
        }
        if let Err(error) = fs::remove_file(&backup) {
            crate::diag_warn!(
                "storage",
                "failed to remove old pre-replace backup: {:?}",
                error.kind()
            );
        }
    }
}

fn layout_file_name(path: &Path) -> &str {
    path.file_name().and_then(|name| name.to_str()).unwrap_or("data.json")
}

fn quarantine_data_file(path: &Path, reason: &str) -> Result<PathBuf, String> {
    let backup_path = backup_path_for(path, reason);
    fs::rename(path, &backup_path).map_err(|error| {
        format!(
            "Failed to quarantine {} to {}: {error}",
            layout_file_name(path),
            layout_file_name(&backup_path)
        )
    })?;
    Ok(backup_path)
}

#[cfg(test)]
fn read_data_file(path: &Path) -> std::io::Result<String> {
    let mut contents = fs::read_to_string(path)?;
    if contents.starts_with('\u{feff}') {
        contents.drain(..'\u{feff}'.len_utf8());
    }
    Ok(contents)
}

fn schema_version_from_contents(path: &Path, contents: &str) -> Result<u32, String> {
    let value = serde_json::from_str::<serde_json::Value>(contents)
        .map_err(|error| format!("Failed to parse {}: {error}", layout_file_name(path)))?;
    let Some(schema_version) = value.get("schema_version") else {
        return Ok(CURRENT_SCHEMA_VERSION);
    };
    let version = schema_version.as_u64().ok_or_else(|| {
        format!(
            "Failed to parse {}: schema_version must be an unsigned integer",
            layout_file_name(path)
        )
    })?;
    u32::try_from(version).map_err(|_| {
        format!(
            "Failed to parse {}: schema_version is out of range",
            layout_file_name(path)
        )
    })
}

#[cfg(test)]
fn schema_version_from_path(path: &Path) -> Result<Option<u32>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let contents = read_data_file(path)
        .map_err(|error| format!("Failed to read {}: {error}", layout_file_name(path)))?;
    if contents.trim().is_empty() {
        return Ok(None);
    }
    schema_version_from_contents(path, &contents).map(Some)
}

#[cfg(test)]
fn ensure_existing_schema_supported(path: &Path) -> Result<(), PersistentStorageError> {
    if let Some(schema_version) =
        schema_version_from_path(path).map_err(PersistentStorageError::from)?
    {
        if schema_version != CURRENT_SCHEMA_VERSION {
            return Err(PersistentStorageError::unsupported_schema(schema_version));
        }
    }
    Ok(())
}

#[cfg(test)]
type MirrorLayoutReadHook = Box<dyn FnMut(&Path)>;

#[cfg(test)]
thread_local! {
    static FAIL_NEXT_LAYOUT_COPY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static BLOCK_LAYOUT_ARCHIVE_FOR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
    static AFTER_MIRROR_LAYOUT_READ: std::cell::RefCell<Option<MirrorLayoutReadHook>> = const { std::cell::RefCell::new(None) };
    pub(crate) static FAIL_MIRROR_REPLACE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static MIRROR_SPLICE_BYTES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn fail_layout_copy_partway(source: &Path, file: &mut File) -> Result<(), String> {
    use std::io::Read;
    let mut prefix = File::open(source).unwrap().take(1);
    assert_eq!(std::io::copy(&mut prefix, file).unwrap(), 1);
    Err("injected partial layout copy failure".into())
}

fn copy_layout_file(source: &Path, target: &Path) -> Result<(), String> {
    crate::util::atomic_write::AtomicWrite::new("layout backup", "Failed to install layout backup")
        .create_parents()
        .temp_prefix(".mycmux-layout-copy-")
        .write_with(target, |file| {
            #[cfg(test)]
            if FAIL_NEXT_LAYOUT_COPY.with(|failure| failure.replace(false)) {
                return fail_layout_copy_partway(source, file);
            }
            let mut started = false;
            read_layout_io(|| {
                use std::io::Seek;
                let mut source_file = File::open(source)?;
                // A byte-range lock can interrupt a copy after its first write.
                if started {
                    file.set_len(0)?;
                    file.rewind()?;
                }
                started = true;
                std::io::copy(&mut source_file, file)
            }).map_err(|error| format!("Failed to copy {}: {error}", layout_file_name(source)))?;
            Ok(())
        })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BackupKind {
    Generation,
    Shrink,
}

impl BackupKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Generation => "data",
            Self::Shrink => "shrink",
        }
    }
}

#[derive(Clone, Copy, Default, Ord, PartialOrd, Eq, PartialEq)]
struct BackupStamp {
    order: u128,
    timestamp: u128,
}

struct LayoutBackup {
    path: PathBuf,
    timestamp: u128,
    order: u128,
    kind: BackupKind,
}

fn next_backup_order(path: &Path) -> Result<u128, String> {
    let generations = layout_backup_list(path)
        .map_err(|error| format!("cannot determine layout backup order: {:?}", error.kind()))?;
    let pre_replace = pre_replace_backup_list(path)
        .map_err(|error| format!("cannot determine pre-replace backup order: {:?}", error.kind()))?;
    generations.into_iter().map(|backup| backup.order)
        .chain(pre_replace.iter().map(|backup| pre_replace_stamp(path, backup).order))
        .max().unwrap_or_default().checked_add(1)
        .ok_or_else(|| "layout backup order is exhausted".into())
}

fn archive_layout(path: &Path, kind: BackupKind, now: SystemTime) -> Result<PathBuf, String> {
    archive_layout_from(path, path, kind, timestamp_nanos(now), None)
}

fn archive_layout_from(
    source: &Path, path: &Path, kind: BackupKind, mut timestamp: u128, snapshot: Option<&str>,
) -> Result<PathBuf, String> {
    #[cfg(test)]
    if BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.borrow().as_deref() == Some(path)) {
        return Err("injected archive publication failure".into());
    }
    let directory = path.with_file_name("data-backups");
    let kind = kind.prefix();
    let pid = std::process::id();
    let order = if source == path { next_backup_order(path)? } else { pre_replace_stamp(path, source).order };
    let mut target = directory.join(format!("{kind}-{timestamp}-{pid}-{order}.json"));
    while target.exists() {
        timestamp += 1;
        target = directory.join(format!("{kind}-{timestamp}-{pid}-{order}.json"));
    }
    if let Some(json) = snapshot {
        crate::util::atomic_write::AtomicWrite::new("layout backup", "Failed to install layout backup")
            .create_parents().temp_prefix(".mycmux-layout-copy-").write_bytes(&target, json.as_bytes())?;
    } else {
        copy_layout_file(source, &target)?;
    }
    Ok(target)
}

fn parse_backup_stamp(name: &str) -> Option<BackupStamp> {
    let mut parts = name.split('-');
    let timestamp = parts.next()?.parse().ok()?;
    parts.next()?.parse::<u32>().ok()?;
    let order = parts.next().map(str::parse).transpose().ok()?.unwrap_or_default();
    if parts.next().is_some() {
        return None;
    }
    Some(BackupStamp { order, timestamp })
}

fn parse_backup_timestamp(name: &str) -> Option<u128> {
    parse_backup_stamp(name).map(|stamp| stamp.timestamp)
}

fn pre_replace_stamp(path: &Path, backup: &Path) -> BackupStamp {
    pre_replace_backup_stamp(path, backup)
        .map(|stamp| stamp.strip_prefix("shrink-").unwrap_or(stamp))
        .and_then(parse_backup_stamp)
        .unwrap_or_else(|| BackupStamp {
            order: 0,
            timestamp: backup.metadata().and_then(|metadata| metadata.modified()).ok()
                .map(timestamp_nanos).unwrap_or_default(),
        })
}

fn layout_backup_list(path: &Path) -> std::io::Result<Vec<LayoutBackup>> {
    let directory = path.with_file_name("data-backups");
    let mut backups = Vec::new();
    for entry in backup_entries(&directory)? {
        let name = entry.file_name();
        let Some((prefix, name)) = name.to_str().and_then(|name| name.strip_suffix(".json"))
            .and_then(|name| name.split_once('-')) else { continue; };
        let kind = match prefix {
            "data" => BackupKind::Generation,
            "shrink" => BackupKind::Shrink,
            _ => continue,
        };
        let Some(BackupStamp { timestamp, order }) = parse_backup_stamp(name) else { continue; };
        if entry.file_type()?.is_file() {
            backups.push(LayoutBackup { path: entry.path(), timestamp, order, kind });
        }
    }
    backups.sort_unstable_by(|a, b| {
        (b.order, b.timestamp, &b.path).cmp(&(a.order, a.timestamp, &a.path))
    });
    Ok(backups)
}

fn layout_backups(path: &Path) -> Vec<LayoutBackup> {
    layout_backup_list(path).unwrap_or_default()
}

const MIN_RECENT_GENERATIONS: usize = 20;
const BACKUP_HOUR_NS: u128 = 3_600_000_000_000;
const BACKUP_DAY_NS: u128 = 24 * BACKUP_HOUR_NS;

#[derive(Default, Deserialize, Serialize)]
struct BackupClock {
    previous_save: u128,
    protected_through: u128,
    protect_legacy: bool,
}

impl BackupClock {
    fn load(path: &Path) -> Self {
        let read = match fs::read(path.with_file_name("layout-backup-clock.json")) {
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(_) => return Self::untrusted(),
        };
        serde_json::from_slice(&read).unwrap_or_else(|_| Self::untrusted())
    }

    fn untrusted() -> Self {
        Self { previous_save: 0, protected_through: u128::MAX, protect_legacy: true }
    }

    fn before_save(path: &Path) -> Self {
        let mut clock = Self::load(path);
        if clock.previous_save == 0 && !clock.protect_legacy {
            clock.previous_save = layout_backups(path).iter().map(|backup| backup.timestamp)
                .chain(pre_replace_backups(path).iter().map(|backup| pre_replace_stamp(path, backup).timestamp))
                .max().unwrap_or_default();
        }
        clock
    }

    fn observe_save(mut self, path: &Path, now: SystemTime, prior_order: u128) -> Self {
        let stamp = timestamp_nanos(now);
        if self.previous_save != 0 && (stamp < self.previous_save
            || stamp - self.previous_save > BACKUP_DAY_NS)
        {
            self.protected_through = self.protected_through.max(prior_order);
            self.protect_legacy = true;
        }
        self.previous_save = stamp;
        let bytes = serde_json::to_vec(&self).expect("backup clock contains only numbers and flags");
        let written = crate::util::atomic_write::AtomicWrite::new("backup clock", "Failed to install backup clock")
            .write_bytes(&path.with_file_name("layout-backup-clock.json"), &bytes);
        if written.is_err() {
            crate::diag_warn!("storage", "backup clock could not be recorded; preserving backups by age");
            return Self::untrusted();
        }
        self
    }

    fn protects_age(&self, order: u128) -> bool {
        if order == 0 { self.protect_legacy } else { order <= self.protected_through }
    }
}

fn prune_layout_backups_with_clock(
    path: &Path, now: SystemTime, clock: &BackupClock, recovered: Option<&RecoveryBackupSource>,
    offered: &HashSet<String>,
) {
    let now = timestamp_nanos(now);
    let mut generations = 0;
    let mut shrinks = 0;
    let mut hours = HashSet::new();
    let mut days = HashSet::new();
    let backups = layout_backups(path);
    let future_date_present = backups.iter().any(|backup| backup.timestamp > now);
    for backup in backups {
        let Some(age) = now.checked_sub(backup.timestamp) else { continue; };
        let keep = match backup.kind {
            BackupKind::Shrink => {
                shrinks += 1;
                shrinks <= 50 && (age <= 30 * BACKUP_DAY_NS || clock.protects_age(backup.order))
            }
            BackupKind::Generation => {
                generations += 1;
                let hourly = age <= 48 * BACKUP_HOUR_NS && hours.insert(backup.timestamp / BACKUP_HOUR_NS);
                let daily = age <= 14 * BACKUP_DAY_NS && days.insert(backup.timestamp / BACKUP_DAY_NS);
                generations <= MIN_RECENT_GENERATIONS || hourly || daily
            }
        };
        let used_for_recovery = recovered.is_some_and(|source| {
            source.path == backup.path && source.stamp.order == backup.order
        });
        if keep || used_for_recovery { continue; }
        let stamp = BackupStamp { order: backup.order, timestamp: backup.timestamp };
        if offered.contains(&recovery_id(stamp)) { continue; }
        let outcome = if future_date_present {
            crate::util::atomic_write::preserve_in_old(&backup.path).map(|_| ())
        } else {
            fs::remove_file(&backup.path)
        };
        if outcome.is_err() {
            crate::diag_warn!("storage", "could not rotate an old layout backup");
        }
    }
}

#[cfg(test)]
fn prune_layout_backups(path: &Path, now: SystemTime) {
    prune_layout_backups_with_clock(path, now, &BackupClock::load(path), None, &offered_backup_ids(path).unwrap());
}

pub(crate) fn scan_recovery_backups(path: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut backups: Vec<_> = recovery_backup_candidates(path)?.into_iter().map(|(_, backup)| backup).collect();
    // Startup retention may run before the first window loads the final layout.
    let pending = quit_layout_path(path);
    if pending.is_file() { backups.push(pending); }
    Ok(backups)
}

fn recovery_backup_candidates(path: &Path) -> std::io::Result<Vec<(BackupStamp, PathBuf)>> {
    let legacy = pre_replace_backup_list(path)?.into_iter()
        .map(|backup| (pre_replace_stamp(path, &backup), backup));
    let mut backups: Vec<_> = layout_backup_list(path)?.into_iter()
        .map(|backup| (BackupStamp { order: backup.order, timestamp: backup.timestamp }, backup.path))
        .chain(legacy)
        .collect();
    backups.sort_unstable_by(|a, b| b.cmp(a));
    Ok(backups)
}

pub(crate) fn parse_layout_bytes(contents: &[u8]) -> Result<PersistentDataEnvelope, String> {
    let text = std::str::from_utf8(contents).map_err(|_| "invalid UTF-8 layout")?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let schema = schema_version_from_contents(Path::new("layout"), text)?;
    if schema != CURRENT_SCHEMA_VERSION {
        return Ok(PersistentDataEnvelope::unsupported(schema));
    }
    serde_json::from_str::<PersistentData>(text).map(PersistentDataEnvelope::supported)
        .map_err(|error| error.to_string())
}

struct RecoveryBackupSource {
    path: PathBuf,
    stamp: BackupStamp,
}

struct LayoutRecoveryBackup {
    source: RecoveryBackupSource,
    bytes: Vec<u8>,
    envelope: PersistentDataEnvelope,
}

const MIN_LOST_AI_TABS: usize = 5;
const RECENT_CLOSE: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LayoutCloseTabs {
    Window(HashSet<String>),
    Workspace(HashSet<String>),
}

#[derive(Default)]
struct RestoreTurn(Option<(String, String, Instant)>);

impl RestoreTurn {
    fn update(&mut self, window: &str, operation: &str, release: bool, now: Instant) -> bool {
        if let Some((owner, id, at)) = &self.0 {
            if owner == window && id == operation {
                self.0 = (!release).then(|| (window.into(), operation.into(), now));
                return true;
            }
            // A destroyed webview may never send its release.
            if now.saturating_duration_since(*at) < Duration::from_secs(30) { return false; }
        }
        if release { return false; }
        self.0 = Some((window.into(), operation.into(), now));
        true
    }
}

#[tauri::command]
pub async fn layout_restore_turn(
    _trusted: crate::ipc_caller::TrustedAppCaller, window: tauri::Window, operation: String, release: bool,
) -> bool {
    static TURN: OnceLock<Mutex<RestoreTurn>> = OnceLock::new();
    TURN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
        .update(window.label(), &operation, release, Instant::now())
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LayoutTrialTab {
    pub tab_id: String,
    pub order: String,
    pub workspace_id: String,
    pub pane_id: String,
}

type LayoutTrials = HashMap<String, Vec<LayoutTrialTab>>;

fn read_layout_trials(path: &Path) -> LayoutTrials {
    fs::read(path.with_file_name("layout-restore-trials.json")).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

// A place alone is not an identity: the same pane may have hosted earlier, unrelated conversations.
fn keep_layout_trials(path: &Path, id: &str, tabs: &[LayoutTrialTab]) -> Result<(), String> {
    if tabs.is_empty() { return Ok(()); }
    let mut trials = read_layout_trials(path);
    let retained: HashSet<_> = shrink_candidates(path)?.map(|(stamp, _)| recovery_id(stamp)).collect();
    trials.retain(|key, _| retained.contains(key));
    trials.insert(id.into(), tabs.to_vec());
    let bytes = serde_json::to_vec(&trials).map_err(|_| "Could not encode closed conversation positions")?;
    crate::util::atomic_write::AtomicWrite::new("layout trials", "Could not keep closed conversation positions")
        .write_bytes(&path.with_file_name("layout-restore-trials.json"), &bytes)
}

pub(crate) fn trial_positions(app: &tauri::AppHandle, id: &str) -> Result<Vec<LayoutTrialTab>, String> {
    saved_trial_positions(&data_path(app)?, id)
}

fn saved_trial_positions(path: &Path, id: &str) -> Result<Vec<LayoutTrialTab>, String> {
    let retained: HashSet<_> = shrink_candidates(path)?.map(|(stamp, _)| recovery_id(stamp)).collect();
    let mut trials = read_layout_trials(path);
    trials.retain(|key, _| retained.contains(key));
    let offers = startup_layout(path)?;
    if offers.len() > 1 && startup_id(&offers) == id {
        return Ok(startup_trials(&offers, &trials));
    }
    if !retained.contains(id) { return Err("Layout backup not found".into()); }
    trials.remove(id).ok_or_else(|| "trial_closed_tab_changed".into())
}

fn current_layout_trials(path: &Path, app: &tauri::AppHandle) -> LayoutTrials {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let Some(wire) = state.window_registry.agent_wire() else { return HashMap::new(); };
    let mut trials = read_layout_trials(path);
    let closed = wire.closed_layout_tabs();
    trials.retain(|_, tabs| {
        tabs.retain(|tab| closed.get(&tab.tab_id) == Some(tab));
        !tabs.is_empty()
    });
    trials
}

#[derive(Clone)]
struct LayoutClose {
    trials: Vec<LayoutTrialTab>,
    snapshot: Vec<WorkspaceConfig>,
    at: Instant,
    workspaces: HashSet<String>,
    tabs: LayoutCloseTabs,
}

#[derive(Clone, Serialize, Deserialize)]
struct StartupLayout {
    id: String,
    tabs: HashSet<String>,
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    other_tabs: HashSet<String>,
}

#[derive(Default)]
struct LayoutCloses {
    pending: Vec<LayoutClose>,
    offers: Vec<(Instant, StartupLayout)>,
}

fn layout_closes() -> &'static Mutex<HashMap<PathBuf, LayoutCloses>> {
    static CLOSES: OnceLock<Mutex<HashMap<PathBuf, LayoutCloses>>> = OnceLock::new();
    CLOSES.get_or_init(Default::default)
}

// Losing a workspace alone is ambiguous: closing its last tab or sweeping it
// also removes the row. Only a whole-window or whole-workspace gesture arms a prompt.
#[cfg(test)]
fn remember_layout_close(path: &Path, ids: Vec<String>, tabs: LayoutCloseTabs, at: Instant) {
    remember_layout_close_with_trials(path, ids, tabs, at, Vec::new(), Vec::new());
}

fn remember_layout_close_with_trials(
    path: &Path, ids: Vec<String>, tabs: LayoutCloseTabs, at: Instant, trials: Vec<LayoutTrialTab>,
    mut snapshot: Vec<WorkspaceConfig>,
) {
    if ids.is_empty() { return; }
    let mut closes = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
    let state = closes.entry(path.to_owned()).or_default();
    state.offers.retain(|(closed_at, _)| at.saturating_duration_since(*closed_at) < RECENT_CLOSE);
    let workspaces: HashSet<_> = ids.into_iter().collect();
    state.pending.retain(|close| close.workspaces != workspaces
        && at.saturating_duration_since(close.at) < RECENT_CLOSE);
    // A failed window destruction withdraws that window's uncommitted close.
    if trials.is_empty() && matches!(&tabs, LayoutCloseTabs::Window(ids) if ids.is_empty()) { return; }
    snapshot.retain(|row| workspaces.contains(&row.id));
    state.pending.push(LayoutClose { at, workspaces, tabs, trials, snapshot });
}

#[tauri::command(async)]
pub async fn note_layout_close(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app_handle: tauri::AppHandle,
    workspace_ids: Vec<String>,
    tabs: LayoutCloseTabs,
    trial_tab_ids: Option<HashSet<String>>,
    snapshot: Option<Vec<WorkspaceConfig>>,
) -> Result<(), String> {
    use tauri::Manager;
    let path = data_path(&app_handle)?;
    let at = Instant::now();
    let trials = if let Some(ids) = trial_tab_ids.filter(|ids| !ids.is_empty()) {
        let state = app_handle.state::<crate::AppState>();
        state.window_registry.agent_wire().map(|wire| wire.closed_layout_tabs().into_values()
            .filter(|tab| ids.contains(&tab.tab_id) && workspace_ids.contains(&tab.workspace_id)).collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    remember_layout_close_with_trials(&path, workspace_ids, tabs, at, trials, snapshot.unwrap_or_default());
    Ok(())
}

struct ClosingTabs {
    close: LayoutClose,
    tabs: HashSet<String>,
    other_tabs: HashSet<String>,
}

fn ai_kind(tab: &PaneTabConfig) -> Option<&str> {
    if !matches!(tab.r#type.as_deref(), None | Some("terminal")) { return None; }
    if let Some(kind @ ("claude" | "codex" | "claude-codex" | "grok" | "agy" | "gemini")) = tab.agent_kind.as_deref() {
        return Some(kind);
    }
    if tab.claude_session_id.is_some() { return Some("claude"); }
    if tab.last_process.as_deref() == Some("agy") { return Some("agy"); }
    match tab.agent_id.as_str() {
        "claude-code" | "claude" => Some("claude"),
        "codex" | "grok" | "claude-codex" | "agy" | "gemini" => Some(&tab.agent_id),
        _ => None,
    }
}

fn closing_tabs(path: &Path, before: &PersistentData) -> Vec<ClosingTabs> {
    let pending = layout_closes().lock().unwrap_or_else(|e| e.into_inner())
        .get(path).map(|state| state.pending.clone()).unwrap_or_default();
    pending.into_iter().filter_map(|close| {
        let rows = if close.snapshot.is_empty() { &before.workspaces } else { &close.snapshot };
        if !rows.iter().any(|ws| close.workspaces.contains(&ws.id)) { return None; }
        let mut tabs = HashSet::new();
        let mut other_tabs = HashSet::new();
        for tab in rows.iter().filter(|ws| close.workspaces.contains(&ws.id))
            .flat_map(|ws| &ws.panes).flat_map(|p| p.tabs.iter().flatten())
        {
            let Some(id) = &tab.tab_id else { continue; };
            let included = match &close.tabs {
                LayoutCloseTabs::Window(ids) => ids.contains(id),
                LayoutCloseTabs::Workspace(ids) => !close.snapshot.is_empty()
                    || tab.session_id.as_ref().is_some_and(|id| ids.contains(id)),
            };
            if !included { continue; }
            if ai_kind(tab).is_some() { tabs.insert(id.clone()); }
            else { other_tabs.insert(id.clone()); }
        }
        tabs.extend(close.trials.iter().filter(|trial| rows.iter().any(|ws|
            ws.id == trial.workspace_id && ws.panes.iter().any(|pane| pane.pane_id.as_ref() == Some(&trial.pane_id))))
            .map(|trial| trial.tab_id.clone()));
        Some(ClosingTabs { close, tabs, other_tabs })
    }).collect()
}

fn committed_closes(path: &Path, closed: Vec<ClosingTabs>, shrink: bool) {
    if closed.is_empty() { return; }
    let mut entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
    let Some(state) = entries.get_mut(path) else { return; };
    state.pending.retain(|pending| !closed.iter().any(|entry|
        entry.close.at == pending.at && entry.close.workspaces == pending.workspaces));
    let trials: Vec<_> = closed.iter().flat_map(|c| c.close.trials.iter().cloned()).collect();
    if trials.is_empty() && closed.iter().all(|c| c.tabs.is_empty()) { return; }
    // Single-tab closes already have a normal generation. Don't use a previous
    // large shrink as their source or displace it from the settings list.
    let latest = if shrink {
        shrink_candidates(path).ok().and_then(|mut entries| entries.next())
    } else {
        recovery_backup_candidates(path).ok().and_then(|entries| entries.into_iter().next())
    };
    if let Some((stamp, _)) = latest {
        let id = recovery_id(stamp);
        if keep_layout_trials(path, &id, &trials).is_err() {
            crate::diag::log("[persist] could not save the closed conversation positions");
        }
        for entry in closed.into_iter().filter(|entry| !entry.tabs.is_empty()) {
            state.offers.push((entry.close.at, StartupLayout {
                id: id.clone(), tabs: entry.tabs, other_tabs: entry.other_tabs,
            }));
        }
    }
}

// Only time spent using the app after closing counts. Waiting overnight to
// restart, or exiting again before answering, must not invalidate the offer.
fn record_layout_exit(path: &Path, exit: Instant) -> Result<(), String> {
    // Rotation must see the IDs either here or on disk throughout the handoff.
    let mut entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
    let Some(state) = entries.get(path) else { return Ok(()); };
    let _ = save_exit_offer(path, &state.offers, exit)?;
    entries.remove(path);
    Ok(())
}

fn layout_offer_bytes(path: &Path) -> Result<Vec<u8>, String> {
    match fs::read(path.with_file_name("layout-restore-offer.json")) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(b"[]".to_vec()),
        Err(_) => Err("Could not read the previous layout offer".into()),
    }
}

fn parse_layout_offer(bytes: &[u8]) -> Vec<StartupLayout> {
    serde_json::from_slice(bytes).unwrap_or_default()
}

// The caller holds the close lock. Keep an unanswered offer even if a later
// run also qualifies. Windows needs the original bytes if installation returns.
fn save_exit_offer(
    path: &Path, closes: &[(Instant, StartupLayout)], exit: Instant,
) -> Result<Option<Vec<u8>>, String> {
    let recent = closes.iter().filter(|(at, _)| exit.saturating_duration_since(*at) < RECENT_CLOSE);
    let ids: HashSet<_> = recent.clone().flat_map(|(_, entry)| &entry.tabs).collect();
    if ids.len() < MIN_LOST_AI_TABS { return Ok(None); }
    let previous = layout_offer_bytes(path)?;
    let mut offers = parse_layout_offer(&previous);
    for (_, entry) in recent {
        // One save may have removed several rows. Filter by time before merging.
        if let Some(saved) = offers.iter_mut().find(|saved| saved.id == entry.id) {
            saved.tabs.extend(entry.tabs.iter().cloned());
            saved.other_tabs.extend(entry.other_tabs.iter().cloned());
        } else {
            offers.push(entry.clone());
        }
    }
    let bytes = serde_json::to_vec(&offers).map_err(|_| "Could not encode the layout offer")?;
    write_layout_offer(path, &bytes)?;
    Ok(Some(previous))
}

fn write_layout_offer(path: &Path, bytes: &[u8]) -> Result<(), String> {
    crate::util::atomic_write::AtomicWrite::new("layout offer", "Could not keep the layout offer")
        .write_bytes(&path.with_file_name("layout-restore-offer.json"), bytes)
}

// Windows exits inside install on success. If control returns, the elapsed
// time for the next quit must still be measured from the original closes.
#[cfg(any(windows, test))]
pub(crate) struct UpdateExit {
    path: PathBuf,
    previous_offer: Option<Vec<u8>>,
}

#[cfg(any(windows, test))]
impl UpdateExit {
    pub(crate) fn stage(path: &Path, exit: Instant, saved: bool) -> Result<Self, String> {
        let previous_offer = {
            let entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
            let closes = entries.get(path).map(|state| state.offers.as_slice()).unwrap_or_default();
            save_exit_offer(path, closes, exit)?
        };
        let guard = Self { path: path.to_owned(), previous_offer };
        write_run_marker(&path.with_file_name("persist-run"), if saved { COORDINATED_QUIT } else { CLOSED })?;
        Ok(guard)
    }
}

#[cfg(any(windows, test))]
impl Drop for UpdateExit {
    fn drop(&mut self) {
        if write_run_marker(&self.path.with_file_name("persist-run"), RUN_IN_PROGRESS).is_err() {
            crate::diag_warn!("persist", "could not resume the run marker after update");
        }
        if let Some(previous) = &self.previous_offer {
            let _entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
            if write_layout_offer(&self.path, previous).is_err() {
                crate::diag_warn!("persist", "could not restore the previous layout offer after update");
            }
        }
    }
}

fn startup_layout(path: &Path) -> Result<Vec<StartupLayout>, String> {
    Ok(parse_layout_offer(&layout_offer_bytes(path)?))
}

fn offered_backup_ids(path: &Path) -> Result<HashSet<String>, String> {
    let entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
    let mut ids: HashSet<_> = startup_layout(path)?.into_iter().map(|entry| entry.id).collect();
    if let Some(state) = entries.get(path) {
        // Even a single small close can become part of a qualifying group.
        let now = Instant::now();
        ids.extend(state.offers.iter().filter(|(at, _)| now.saturating_duration_since(*at) < RECENT_CLOSE)
            .map(|(_, entry)| entry.id.clone()));
    }
    Ok(ids)
}

fn answer_offer(path: &Path, id: &str) -> Result<(), String> {
    let _entries = layout_closes().lock().unwrap_or_else(|e| e.into_inner());
    // A late answer from another window must not retire a newer offer.
    if !id.is_empty() && startup_id(&startup_layout(path)?) == id {
        write_layout_offer(path, b"[]")?;
    }
    Ok(())
}

#[tauri::command(async)]
pub async fn answer_layout_offer(
    _trusted: crate::ipc_caller::TrustedAppCaller, app_handle: tauri::AppHandle, id: String,
) -> Result<(), String> {
    crate::util::task::run_blocking("answer_layout_offer", move || {
        answer_offer(&data_path(&app_handle)?, &id)
    }).await
}

fn startup_id(offers: &[StartupLayout]) -> String {
    offers.iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>().join(".")
}

fn startup_trials(offers: &[StartupLayout], trials: &LayoutTrials) -> Vec<LayoutTrialTab> {
    offers.iter().flat_map(|entry| trials.get(&entry.id).into_iter().flatten()
        .filter(move |tab| entry.tabs.contains(&tab.tab_id)).cloned()).collect()
}

fn shrink_candidates(path: &Path) -> Result<impl Iterator<Item = (BackupStamp, PathBuf)>, String> {
    let mut candidates = recovery_backup_candidates(path).map_err(|_| "Could not list layout backups")?;
    candidates.retain(|(stamp, file)| {
        // Only expose dates representable by the renderer's Date.
        stamp.timestamp / 1_000_000 <= 8_640_000_000_000_000 && (
            file.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("shrink-"))
                || deferred_shrink_backup_timestamp(path, file).is_some()
        )
    });
    Ok(candidates.into_iter())
}

fn recovery_id(stamp: BackupStamp) -> String {
    format!("{}-{}", stamp.order, stamp.timestamp)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutBackupSummary {
    id: String,
    timestamp_ms: u64,
    tab_count: usize,
    workspace_names: Vec<String>,
    has_gemini: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    trial_tabs: Vec<LayoutTrialTab>,
}

#[derive(Serialize)]
pub struct LayoutRecoveryList {
    startup: Option<LayoutBackupSummary>,
    #[serde(rename = "startupUnavailable", skip_serializing_if = "Option::is_none")]
    startup_unavailable: Option<String>,
    backups: Vec<LayoutBackupSummary>,
}

#[derive(Clone, Default)]
struct OpenLayoutTabs {
    ids: HashSet<String>,
    conversations: HashSet<(String, Option<String>, String)>,
}

impl OpenLayoutTabs {
    fn include(&mut self, tab: &PaneTabConfig) -> bool {
        let fresh_id = tab.tab_id.as_ref().is_none_or(|id| self.ids.insert(id.clone()));
        let session = tab.agent_session_id.as_ref().or(tab.claude_session_id.as_ref());
        let fresh_session = match (ai_kind(tab), session.filter(|id| !id.is_empty())) {
            (Some(kind), Some(id)) => self.conversations.insert((kind.into(), tab.agent_account_id.clone(), id.clone())),
            _ => true,
        };
        fresh_id && fresh_session
    }

    fn current(path: &Path, live: &[WorkspaceConfig]) -> Result<Self, String> {
        let saved = if let Some(pending) = read_quit_layout(path)? {
            pending.workspaces
        } else {
            match read_primary_bytes(path) {
                Ok(bytes) => parse_layout_bytes(&bytes)?.data.ok_or("Unsupported layout")?.workspaces,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(_) => return Err("Could not check the saved tabs".into()),
            }
        };
        let mut open = Self::default();
        for tab in saved.iter().chain(live).flat_map(|ws| &ws.panes).flat_map(|p| p.tabs.iter().flatten()) {
            open.include(tab);
        }
        Ok(open)
    }
}

fn missing_workspaces(
    mut rows: Vec<WorkspaceConfig>, seen: &mut OpenLayoutTabs, only: Option<&HashSet<String>>, trials: &[LayoutTrialTab],
) -> Vec<WorkspaceConfig> {
    rows.retain_mut(|row| {
        let mut remaining = false;
        for pane in &mut row.panes {
            // Keep pane indices until the renderer can rebuild the split columns.
            let tabs = pane.tabs.get_or_insert_with(Vec::new);
            let previous_count = tabs.len();
            tabs.retain(|tab| {
                (only.is_some() || tab.r#type.as_deref() != Some("launcher"))
                    && matches!(tab.lifecycle.as_deref(), None | Some("declared"))
                    && only.is_none_or(|ids| tab.tab_id.as_ref().is_some_and(|id| ids.contains(id)))
                    && seen.include(tab)
            });
            if previous_count != tabs.len() {
                if !tabs.iter().any(|tab| tab.tab_id == pane.pinned_tab_id) {
                    pane.pinned_tab_id = None;
                }
                if !tabs.iter().any(|tab| tab.tab_id == pane.active_tab_id) {
                    let first = tabs.first();
                    pane.active_tab_id = first.and_then(|tab| tab.tab_id.clone());
                    pane.agent_kind = first.and_then(|tab| tab.agent_kind.clone());
                    pane.agent_session_id = first.and_then(|tab| tab.agent_session_id.clone());
                    pane.claude_session_id = first.and_then(|tab| tab.claude_session_id.clone());
                    pane.launch_env = first.and_then(|tab| tab.launch_env.clone());
                    if let Some(first) = first { pane.agent_id.clone_from(&first.agent_id); }
                }
            }
            remaining |= !tabs.is_empty() || trials.iter().any(|trial| trial.workspace_id == row.id
                && pane.pane_id.as_ref() == Some(&trial.pane_id)
                && only.is_none_or(|ids| ids.contains(&trial.tab_id)));
        }
        remaining
    });
    rows
}

fn backup_summary(
    stamp: BackupStamp, rows: &[WorkspaceConfig], trials: &[LayoutTrialTab], startup: bool,
) -> LayoutBackupSummary {
    let trial_tabs: Vec<_> = trials.iter().filter(|trial| rows.iter().any(|row| row.id == trial.workspace_id
            && row.panes.iter().any(|pane| pane.pane_id.as_ref() == Some(&trial.pane_id)))).cloned().collect();
    LayoutBackupSummary {
        id: recovery_id(stamp),
        timestamp_ms: (stamp.timestamp / 1_000_000) as u64,
        has_gemini: rows.iter().flat_map(|ws| &ws.panes).flat_map(|pane| pane.tabs.iter().flatten())
            .any(|tab| matches!(ai_kind(tab), Some("agy" | "gemini"))),
        tab_count: trial_tabs.len() + rows.iter().flat_map(|ws| &ws.panes).flat_map(|pane| pane.tabs.iter().flatten())
            .filter(|tab| !startup || ai_kind(tab).is_some()).count(),
        trial_tabs,
        workspace_names: rows.iter().map(|ws| ws.name.clone()).collect(),
    }
}

fn backup_rows(file: &Path) -> Option<Vec<WorkspaceConfig>> {
    let bytes = fs::read(file).ok()?;
    Some(parse_layout_bytes(&bytes).ok()?.data?.workspaces)
}

fn startup_rows(
    path: &Path, offers: &[StartupLayout], mut seen: OpenLayoutTabs, trials: &[LayoutTrialTab],
) -> Result<(BackupStamp, Vec<WorkspaceConfig>), String> {
    let candidates = recovery_backup_candidates(path).map_err(|_| "Could not list layout backups")?;
    let mut latest = BackupStamp::default();
    let mut rows = Vec::new();
    for entry in offers {
        let (stamp, file) = candidates.iter().find(|(stamp, _)| recovery_id(*stamp) == entry.id)
            .ok_or("Layout backup not found")?;
        let saved = backup_rows(file).ok_or("Could not read layout backup")?;
        latest = latest.max(*stamp);
        let keep = entry.tabs.union(&entry.other_tabs).cloned().collect();
        rows.extend(missing_workspaces(saved, &mut seen, Some(&keep), trials));
    }
    Ok((latest, rows))
}

#[cfg(test)]
fn layout_recovery_list(path: &Path, live: &[WorkspaceConfig]) -> Result<LayoutRecoveryList, String> {
    list_with_trials(path, live, &LayoutTrials::new())
}

fn list_with_trials(path: &Path, live: &[WorkspaceConfig], trials: &LayoutTrials) -> Result<LayoutRecoveryList, String> {
    let open = OpenLayoutTabs::current(path, live)?;
    let offers = startup_layout(path).unwrap_or_default();
    let mut startup = None;
    let mut startup_unavailable = None;
    if !offers.is_empty() {
        let tabs = startup_trials(&offers, trials);
        match startup_rows(path, &offers, open.clone(), &tabs) {
            Ok((stamp, rows)) => {
                let mut summary = backup_summary(stamp, &rows, &tabs, true);
                summary.id = startup_id(&offers);
                if summary.tab_count >= MIN_LOST_AI_TABS { startup = Some(summary); }
            }
            // A broken offer must not hide the other backups in settings.
            Err(_) => startup_unavailable = Some(startup_id(&offers)),
        }
    }
    let mut backups = Vec::new();
    let mut seen = HashSet::new();
    for (stamp, file) in shrink_candidates(path)? {
        let id = recovery_id(stamp);
        let tabs = trials.get(&id).map(Vec::as_slice).unwrap_or_default();
        let Some(rows) = backup_rows(&file) else { continue; };
        let missing = missing_workspaces(rows, &mut open.clone(), None, tabs);
        if missing.is_empty() { continue; }
        let mut ids: Vec<_> = missing.iter().flat_map(|ws| &ws.panes)
            .flat_map(|pane| pane.tabs.iter().flatten())
            .map(|tab| tab.tab_id.clone().or_else(|| tab.session_id.clone())).collect();
        let summary = backup_summary(stamp, &missing, tabs, false);
        ids.extend(summary.trial_tabs.iter().map(|trial| Some(trial.tab_id.clone())));
        ids.sort_unstable();
        if seen.insert(ids) {
            backups.push(summary);
        }
        if backups.len() == 5 { break; }
    }
    Ok(LayoutRecoveryList { startup, startup_unavailable, backups })
}

#[cfg(test)]
fn read_recovery_rows(
    path: &Path, live: &[WorkspaceConfig], id: &str, startup: bool,
) -> Result<Vec<WorkspaceConfig>, String> {
    read_with_trials(path, live, id, startup, &[])
}

fn read_with_trials(
    path: &Path, live: &[WorkspaceConfig], id: &str, startup: bool, trials: &[LayoutTrialTab],
) -> Result<Vec<WorkspaceConfig>, String> {
    let mut open = OpenLayoutTabs::current(path, live)?;
    if startup {
        let offers = startup_layout(path)?;
        if offers.is_empty() || startup_id(&offers) != id { return Err("Layout offer changed".into()); }
        return startup_rows(path, &offers, open, trials).map(|(_, rows)| rows);
    }
    // Resolve the opaque ID only against enumerated regular files. Never join a caller-supplied path.
    let (_, file) = shrink_candidates(path)?.find(|(stamp, _)| recovery_id(*stamp) == id)
        .ok_or("Layout backup not found")?;
    let rows = backup_rows(&file).ok_or("Could not read layout backup")?;
    Ok(missing_workspaces(rows, &mut open, None, trials))
}

fn live_workspaces(app: &tauri::AppHandle) -> Result<Vec<WorkspaceConfig>, String> {
    use tauri::Manager;
    app.state::<crate::AppState>().window_registry.fragments().into_iter()
        .flat_map(|fragment| fragment.workspaces)
        .map(|row| serde_json::from_value(row).map_err(|_| "Could not check the open tabs".to_owned()))
        .collect()
}

#[tauri::command(async)]
pub async fn list_layout_backups(
    _trusted: crate::ipc_caller::TrustedAppCaller, app_handle: tauri::AppHandle,
) -> Result<LayoutRecoveryList, String> {
    crate::util::task::run_blocking("list_layout_backups", move || {
        let path = data_path(&app_handle)?;
        list_with_trials(&path, &live_workspaces(&app_handle)?, &current_layout_trials(&path, &app_handle))
    }).await
}

#[tauri::command(async)]
pub async fn read_layout_backup(
    _trusted: crate::ipc_caller::TrustedAppCaller, app_handle: tauri::AppHandle,
    id: String, startup: Option<bool>,
) -> Result<Vec<WorkspaceConfig>, String> {
    crate::util::task::run_blocking("read_layout_backup", move || {
        let path = data_path(&app_handle)?;
        let trials = current_layout_trials(&path, &app_handle);
        let tabs = if startup == Some(true) {
            startup_trials(&startup_layout(&path)?, &trials)
        } else {
            trials.get(&id).cloned().unwrap_or_default()
        };
        read_with_trials(&path, &live_workspaces(&app_handle)?, &id, startup == Some(true), &tabs)
    }).await
}

fn select_layout_recovery_backup(path: &Path) -> Result<Option<LayoutRecoveryBackup>, String> {
    let candidates = recovery_backup_candidates(path)
        .map_err(|error| format!("layout recovery deferred: could not list backups ({:?})", error.kind()))?;
    for (stamp, path) in candidates {
        let bytes = fs::read(&path)
            .map_err(|error| format!("layout recovery deferred: could not read a backup ({:?})", error.kind()))?;
        let Ok(envelope) = parse_layout_bytes(&bytes) else { continue; };
        return Ok(Some(LayoutRecoveryBackup {
            source: RecoveryBackupSource { path, stamp },
            bytes,
            envelope,
        }));
    }
    Ok(None)
}

fn recover_from_pre_replace_backup(
    path: &Path,
    reason: &str,
) -> Result<Option<PersistentDataEnvelope>, String> {
    let Some(backup) = select_layout_recovery_backup(path)? else {
        return Ok(None);
    };
    if path.exists() {
        quarantine_data_file(path, reason)?;
    }
    copy_layout_file(&backup.source.path, path)?;
    crate::diag_warn!("storage", "restored layout from recovery backup ({reason})");
    Ok(Some(backup.envelope))
}

fn recover_unusable_data(path: &Path, reason: &str) -> Result<PersistentDataEnvelope, String> {
    if let Some(envelope) = recover_from_pre_replace_backup(path, reason)? {
        return Ok(envelope);
    }
    let unreadable = if reason != "missing" {
        quarantine_data_file(path, reason)?;
        true
    } else {
        // After quarantine the next reader sees a missing file, just like a first run.
        let name = layout_file_name(path);
        let corrupt = format!("{name}.corrupt-");
        let empty = format!("{name}.empty-");
        backup_entries(path.parent().unwrap_or(Path::new(".")))
            .map_err(|error| error.to_string())?
            .iter().any(|entry| {
                let file = entry.file_name();
                let file = file.to_string_lossy();
                file.ends_with(".bak") && (file.starts_with(&corrupt) || file.starts_with(&empty))
            }) || !scan_recovery_backups(path).map_err(|error| error.to_string())?.is_empty()
    };
    let mut data = PersistentData::default();
    if unreadable {
        data.settings.ai_enabled = false;
        data.settings.ai_link_enabled = Some(false);
    }
    let mut envelope = PersistentDataEnvelope::supported(data);
    envelope.settings_unreadable = unreadable;
    Ok(envelope)
}

#[derive(Serialize, Deserialize)]
struct QuitLayout {
    #[serde(rename = "quit_base_sha256")]
    primary: Option<[u8; 32]>,
    #[serde(flatten)]
    data: PersistentData,
}

fn quit_layout_path(path: &Path) -> PathBuf {
    path.with_file_name("data-quit.json")
}

fn layout_digest(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).into()
}

// Tie the recovery copy to the exact primary we could not replace. An older
// application or an explicit restore can write a different layout between runs.
fn save_quit_layout(path: &Path, data: &PersistentData) -> Result<(), PersistentStorageError> {
    ensure_payload_schema_supported(data)?;
    let primary = match read_primary_bytes(path) {
        Ok(bytes) => {
            let envelope = parse_layout_bytes(&bytes)?;
            if !envelope.supported {
                return Err(PersistentStorageError::unsupported_schema(envelope.schema_version));
            }
            Some(layout_digest(&bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(PersistentStorageError::storage("Could not verify the layout at quit")),
    };
    let bytes = serde_json::to_vec(&QuitLayout { primary, data: data.clone() })
        .map_err(|_| PersistentStorageError::storage("Could not encode the quit layout"))?;
    let writer = crate::util::atomic_write::AtomicWrite::new("quit layout", "Could not keep the quit layout");
    #[cfg(windows)]
    let writer = writer.write_through();
    writer.write_bytes(&quit_layout_path(path), &bytes)?;
    #[cfg(unix)]
    File::open(path.parent().unwrap_or(Path::new("."))).and_then(|dir| dir.sync_all())
        .map_err(|_| PersistentStorageError::storage("Could not sync the quit layout directory"))?;
    crate::diag::log("[persist] kept the final layout separately");
    Ok(())
}

fn pending_quit_layout(path: &Path, primary: Option<&[u8]>) -> Result<Option<PersistentData>, String> {
    let copy = quit_layout_path(path);
    if !copy.is_file() { return Ok(None); }
    let bytes = fs::read(copy).map_err(|_| "Could not read the quit layout")?;
    let Ok(layout) = serde_json::from_slice::<QuitLayout>(&bytes) else {
        crate::diag_warn!("persist", "ignored an unreadable quit layout");
        return Ok(None);
    };
    Ok((layout.primary == primary.map(layout_digest) && layout.data.schema_version == CURRENT_SCHEMA_VERSION)
        .then_some(layout.data))
}

fn load_envelope_from_path(path: &Path) -> Result<PersistentDataEnvelope, String> {
    if let Some(data) = read_quit_layout(path)? {
        return Ok(PersistentDataEnvelope::supported(data));
    }
    load_primary_layout(path)
}

fn read_quit_layout(path: &Path) -> Result<Option<PersistentData>, String> {
    if !quit_layout_path(path).is_file() { return Ok(None); }
    match read_primary_bytes(path) {
        Ok(bytes) => pending_quit_layout(path, Some(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => pending_quit_layout(path, None),
        Err(_) => Err("Could not compare the primary and quit layouts".into()),
    }
}

fn load_primary_layout(path: &Path) -> Result<PersistentDataEnvelope, String> {
    let contents = match read_primary_bytes(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return recover_unusable_data(path, "missing");
        }
        Err(error) => return Err(format!("Failed to read layout file: {error}")),
    };
    let text = std::str::from_utf8(&contents).ok();
    if text.is_some_and(|text| text.trim_start_matches('\u{feff}').trim().is_empty()) {
        return recover_unusable_data(path, "empty");
    }
    match parse_layout_bytes(&contents) {
        Ok(envelope) => Ok(envelope),
        Err(_) => recover_unusable_data(path, "corrupt"),
    }
}

#[cfg(test)]
fn load_from_path(path: &Path) -> Result<PersistentData, String> {
    let envelope = load_envelope_from_path(path)?;
    envelope
        .data
        .ok_or_else(|| unsupported_schema_error(envelope.schema_version))
}

/// Write the serialized data file and fsync it.
///
/// Deliberately not the atomic helper: `save_to_path` writes to its own named
/// tmp path so `replace_data_file` can take a pre-replace backup of the live
/// file between the write and the rename.
fn write_json_file(path: &Path, json: &str) -> Result<(), String> {
    crate::util::atomic_write::write_synced(path, json.as_bytes())
}

#[cfg(any(windows, test))]
fn retry_layout_io<T>(
    mut operation: impl FnMut() -> std::io::Result<T>,
    replacing: bool,
    short_retry: Option<&dyn Fn() -> bool>,
    mut sleep: impl FnMut(Duration),
) -> std::io::Result<T> {
    // A final save queues behind any autosave already retrying the same rename.
    let extra = [200; 9].into_iter().take_while(|_| !short_retry.is_some_and(|short| short()));
    for wait in [10, 20, 40, 80, 100, 100].into_iter().chain(extra) {
        match operation() {
            Err(error) if matches!(error.raw_os_error(), Some(32 | 33))
                || (replacing && error.raw_os_error() == Some(5)) => {
                sleep(Duration::from_millis(wait));
            }
            result => return result,
        }
    }
    operation()
}

fn read_layout_io<T>(mut read: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    #[cfg(windows)]
    return retry_layout_io(&mut read, false, None, std::thread::sleep);
    #[cfg(not(windows))]
    read()
}

fn read_primary_bytes(path: &Path) -> std::io::Result<Vec<u8>> {
    read_layout_io(|| fs::read(path))
}

fn rename_layout(tmp: &Path, path: &Path, _short_retry: Option<&dyn Fn() -> bool>) -> std::io::Result<()> {
    #[cfg(windows)]
    return retry_layout_io(|| fs::rename(tmp, path), true, _short_retry, std::thread::sleep);
    #[cfg(not(windows))]
    fs::rename(tmp, path)
}

// A failed replace leaves its pre-replace copy ahead of the last committed save.
// Reuse it only while the live bytes still match, including across process restarts.
fn uncommitted_copy(path: &Path) -> Option<(PathBuf, Vec<u8>)> {
    let copy = pre_replace_backups(path).into_iter().next()?;
    if pre_replace_stamp(path, &copy).timestamp == BackupClock::load(path).previous_save {
        return None;
    }
    let live = read_primary_bytes(path).ok()?;
    (fs::read(&copy).ok()? == live).then_some((copy, live))
}

#[derive(Default)]
struct LayoutBackupPlan<'a> {
    short_retry: Option<&'a dyn Fn() -> bool>,
    reduced: bool,
    shrink: Option<(LayoutCounts, LayoutCounts)>,
    // The pre-replace copy must still be byte-for-byte identical to the live file.
    close_snapshot: Option<String>,
}

fn replace_data_file(
    path: &Path,
    tmp_path: &Path,
    now: SystemTime,
    plan: LayoutBackupPlan<'_>,
    recovered: Option<&RecoveryBackupSource>,
) -> Result<(), String> {
    let LayoutBackupPlan { reduced: layout_reduced, shrink, close_snapshot, short_retry } = plan;
    let prior_order = next_backup_order(path)?.saturating_sub(1);
    let backup_clock = BackupClock::before_save(path);
    let retry = uncommitted_copy(path);
    let archive = |kind| {
        let snapshot = close_snapshot.as_deref().filter(|_| (kind == BackupKind::Shrink) == shrink.is_some());
        // The shrink archive can succeed even when the following pre-replace copy fails.
        if retry.is_some() || kind == BackupKind::Shrink {
            if let Some(previous) = layout_backups(path).into_iter().find(|b| b.kind == kind) {
                let same = fs::read(&previous.path).is_ok_and(|contents| {
                    if let Some(json) = snapshot {
                        return (retry.is_some() || previous.order == prior_order) && contents == json.as_bytes();
                    }
                    match &retry {
                        Some((_, bytes)) => contents == *bytes,
                        None => previous.order == prior_order && read_primary_bytes(path).is_ok_and(|live| live == contents),
                    }
                });
                if same { return Ok(previous.path); }
            }
        }
        match snapshot {
            Some(_) => archive_layout_from(path, path, kind, timestamp_nanos(now), snapshot),
            None => archive_layout(path, kind, now),
        }
    };
    let shrink_backup = shrink.and_then(|(before, after)| {
        match archive(BackupKind::Shrink) {
            Ok(backup) => Some((before, after, backup)),
            Err(_) => {
                crate::diag_warn!("persist", "could not keep the pre-shrink layout backup");
                None
            }
        }
    });
    let mut archive_available = shrink_backup.is_some();
    let backup_path = if path.exists() {
        let reason = if shrink.is_some() && shrink_backup.is_none() {
            "pre-replace-shrink"
        } else {
            "pre-replace"
        };
        let timestamp = timestamp_nanos(now);
        let order = next_backup_order(path)?;
        let pid = std::process::id();
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("data.json");
        let reusable = retry.as_ref().map(|(copy, _)| copy)
            .filter(|copy| deferred_shrink_backup_timestamp(path, copy).is_some() == (reason == "pre-replace-shrink"));
        let backup_path = if let Some(copy) = reusable {
            copy.clone()
        } else {
            let copy = path.with_file_name(format!("{name}.{reason}-{timestamp}-{pid}-{order}.bak"));
            copy_layout_file(path, &copy)?;
            copy
        };
        let save_stamp = timestamp_nanos(now);
        let backups = layout_backups(path);
        let normal_generations = backups.iter()
            .filter(|backup| backup.kind == BackupKind::Generation && backup.timestamp <= save_stamp);
        // With a future-dated backup, overflow is preserved on disk. At the
        // normal retention floor keep rotating the pre-replace copy, but do
        // not generate more optional copies that would only grow that overflow.
        let clock_overflow = backups.iter().any(|backup| backup.timestamp > save_stamp)
            && normal_generations.clone().count() >= MIN_RECENT_GENERATIONS;
        let keep_generation = !clock_overflow && (layout_reduced
            || normal_generations.into_iter().next()
                .is_none_or(|backup| save_stamp - backup.timestamp >= Duration::from_secs(60).as_nanos()));
        if keep_generation {
            match archive(BackupKind::Generation) {
                Ok(_) => archive_available = true,
                Err(_) => crate::diag_warn!("persist", "could not keep layout backup generation"),
            }
        }
        Some(backup_path)
    } else {
        if close_snapshot.is_some() && shrink.is_none() {
            archive(BackupKind::Generation)?;
        }
        None
    };

    #[cfg(test)]
    if FAIL_MIRROR_REPLACE.with(|fault| fault.get()) {
        return Err("injected mirror Replace failure".into());
    }
    rename_layout(tmp_path, path, short_retry).map_err(|error| {
        format!(
            "Failed to replace {} with {}: {error}",
            layout_file_name(path),
            layout_file_name(tmp_path)
        )
    })?;

    let pending = quit_layout_path(path);
    if pending.is_file() && fs::remove_file(pending).is_err() {
        crate::diag_warn!("persist", "could not retire the quit layout");
    }
    let clock = backup_clock.observe_save(path, now, prior_order);
    // A transient read failure must not release the only copy of an offer.
    if let Ok(offered) = offered_backup_ids(path) {
        if let Some(backup_path) = backup_path.as_deref() {
            cleanup_old_pre_replace_backups(path, backup_path, archive_available, recovered, &offered);
        }
        prune_layout_backups_with_clock(path, now, &clock, recovered, &offered);
    }
    if let Some((before, after, _)) = shrink_backup {
        crate::diag::log(&format!(
            "[persist] shrink tabs {}->{} workspaces {}->{} kept pre-shrink layout backup",
            before.tabs, after.tabs, before.workspaces, after.workspaces
        ));
    }

    Ok(())
}

fn ensure_payload_schema_supported(data: &PersistentData) -> Result<(), PersistentStorageError> {
    if data.schema_version != CURRENT_SCHEMA_VERSION {
        return Err(PersistentStorageError::invalid_payload_schema(
            data.schema_version,
        ));
    }
    Ok(())
}

#[cfg(test)]
fn save_to_path(path: &Path, data: &PersistentData) -> Result<(), PersistentStorageError> {
    ensure_existing_schema_supported(path)?;
    save_preflighted_to_path(path, data, SystemTime::now(), LayoutBackupPlan::default())
}

fn save_preflighted_to_path(
    path: &Path,
    data: &PersistentData,
    now: SystemTime,
    plan: LayoutBackupPlan<'_>,
) -> Result<(), PersistentStorageError> {
    let json = serialize_layout(data)?;
    save_layout_json(path, &json, now, plan, None)
}

fn serialize_layout(data: &PersistentData) -> Result<String, PersistentStorageError> {
    ensure_payload_schema_supported(data)?;
    serde_json::to_string(data).map_err(|error| {
        PersistentStorageError::storage(format!("Failed to serialize data: {error}"))
    })
}

fn save_layout_json(
    path: &Path,
    json: &str,
    now: SystemTime,
    plan: LayoutBackupPlan<'_>,
    recovered: Option<&RecoveryBackupSource>,
) -> Result<(), PersistentStorageError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            PersistentStorageError::storage(format!("Failed to create layout directory: {error}"))
        })?;
    }

    let file_name = layout_file_name(path);
    let timestamp = timestamp_nanos(now);
    let tmp_path = path.with_file_name(format!(
        "{file_name}.tmp-{}-{timestamp}",
        std::process::id()
    ));
    write_json_file(&tmp_path, json).map_err(PersistentStorageError::from)?;
    replace_data_file(path, &tmp_path, now, plan, recovered)
        .map_err(PersistentStorageError::from)
        .inspect_err(|replace_error| {
            crate::diag_warn!("storage", "failed to save {file_name}: {replace_error}");
            if let Err(error) = fs::remove_file(&tmp_path) {
                crate::diag_warn!(
                    "storage",
                    "failed to remove temporary data file {}: {:?}",
                    layout_file_name(&tmp_path), error.kind()
                );
            }
        })
}

// Only these storage-owned patterns are safe to move. Older generic scratch
// files beside data.json could belong to other AtomicWrite callers.
fn retain_interrupted_writes(path: &Path) {
    let Some(parent) = path.parent() else { return; };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return; };
    let prefix = format!("{name}.tmp-");
    let backups = path.with_file_name("data-backups");
    for directory in [parent, backups.as_path()] {
        if !fs::symlink_metadata(directory).is_ok_and(|metadata| metadata.is_dir()) {
            continue;
        }
        let Ok(entries) = fs::read_dir(directory) else { continue; };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue; };
            let main_temp = directory == parent && name.strip_prefix(&prefix)
                .and_then(|stamp| stamp.split_once('-')).is_some_and(|(pid, nanos)| {
                    pid.parse::<u32>().is_ok() && nanos.parse::<u128>().is_ok()
                });
            let backup_temp = name.strip_prefix(".mycmux-layout-copy-")
                .or_else(|| (directory == backups).then(|| name.strip_prefix(".tmp")).flatten())
                .is_some_and(|random| random.len() == 6 && random.bytes().all(|byte| byte.is_ascii_alphanumeric()));
            if (main_temp || backup_temp) && entry.file_type().is_ok_and(|kind| kind.is_file()) {
                if let Err(error) = crate::util::atomic_write::preserve_in_old(&entry.path()) {
                    crate::diag_warn!("storage", "could not preserve interrupted layout file: {:?}", error.kind());
                }
            }
        }
    }
}

fn read_ailog_mirror_layout_json(
    path: &Path,
) -> Result<Option<Vec<u8>>, PersistentStorageError> {
    if let Some(pending) = read_quit_layout(path)? {
        return Ok(Some(serialize_layout(&pending)?.into_bytes()));
    }
    match read_primary_bytes(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(PersistentStorageError::storage(format!(
            "Could not read data.json for mirror settings: {:?}", error.kind()
        ))),
    }
}

fn mirror_layout_text(bytes: &[u8]) -> Result<&str, PersistentStorageError> {
    std::str::from_utf8(bytes)
        .map_err(|_| PersistentStorageError::storage("Invalid UTF-8 in data.json"))
}

fn mirror_layout_body(wire: &str) -> Range<usize> {
    let bom_len = wire.len() - wire.strip_prefix('\u{feff}').unwrap_or(wire).len();
    bom_len..wire.len()
}

fn layout_member_range(
    wire: &str, object: Range<usize>, member: &str,
) -> Result<Option<Range<usize>>, SpliceError> {
    let offset = object.start;
    Ok(find_top_level_member(&wire[object], member)?
        .map(|(start, end)| offset + start..offset + end))
}

fn layout_array_member_ranges(
    wire: &str, object: Range<usize>, member: &str,
) -> Result<Vec<Range<usize>>, SpliceError> {
    let Some(range) = layout_member_range(wire, object, member)? else {
        return Ok(Vec::new());
    };
    let offset = range.start;
    let value = &wire[range];
    if !value.starts_with('[') {
        return Ok(Vec::new());
    }
    Ok(array_element_ranges(value)?.into_iter()
        .map(|element| offset + element.start..offset + element.end)
        .collect())
}

type LayoutReplacement = (Range<usize>, String);

fn named_mirror_config(wire: &str) -> Result<bool, PersistentStorageError> {
    if wire.starts_with('[') {
        return Err(PersistentStorageError::storage("Positional layout cannot be edited for mirror settings"));
    }
    Ok(wire.starts_with('{'))
}

// Detect positional records before a type error elsewhere can select recovery.
fn mirror_launch_env_replacements(
    wire: &str, body: Range<usize>,
) -> Result<Vec<LayoutReplacement>, PersistentStorageError> {
    let mut replacements = Vec::new();
    for workspace in layout_array_member_ranges(wire, body, "workspaces").map_err(mirror_splice_error)? {
        if !named_mirror_config(&wire[workspace.clone()])? {
            continue;
        }
        for pane in layout_array_member_ranges(wire, workspace, "panes").map_err(mirror_splice_error)? {
            if !named_mirror_config(&wire[pane.clone()])? {
                continue;
            }
            let tabs = layout_array_member_ranges(wire, pane.clone(), "tabs").map_err(mirror_splice_error)?;
            for config in tabs.into_iter().chain([pane]) {
                if !named_mirror_config(&wire[config.clone()])? {
                    continue;
                }
                let Some(range) = layout_member_range(wire, config, "launch_env").map_err(mirror_splice_error)? else {
                    continue;
                };
                let env = &wire[range.clone()];
                if !env.starts_with('{') {
                    continue;
                }
                if let Some(cleaned) = without_top_level_members(env, is_blocked_launch_env_key).map_err(mirror_splice_error)? {
                    replacements.push((range, cleaned));
                }
            }
        }
    }
    Ok(replacements)
}

fn apply_layout_replacements(wire: &str, mut replacements: Vec<LayoutReplacement>) -> String {
    replacements.sort_unstable_by_key(|(range, _)| range.start);
    let output_len = replacements.iter()
        .fold(wire.len(), |len, (range, value)| len - range.len() + value.len());
    let mut edited = String::with_capacity(output_len);
    let mut cursor = 0;
    for (range, replacement) in replacements {
        let unchanged = &wire[cursor..range.start];
        #[cfg(test)]
        MIRROR_SPLICE_BYTES.with(|bytes| bytes.set(bytes.get() + unchanged.len() + replacement.len()));
        edited.push_str(unchanged);
        edited.push_str(&replacement);
        cursor = range.end;
    }
    let unchanged = &wire[cursor..];
    #[cfg(test)]
    MIRROR_SPLICE_BYTES.with(|bytes| bytes.set(bytes.get() + unchanged.len()));
    edited.push_str(unchanged);
    edited
}

const MIRROR_ROOT_SETTING: &str = "ailog_mirror_full_text_root";
const MIRROR_MIGRATED_SETTING: &str = "ailog_mirror_full_text_root_migrated";

enum MirrorRootEdit<'a> {
    Set(Option<&'a str>),
    Keep,
}

fn mirror_splice_error(error: SpliceError) -> PersistentStorageError {
    PersistentStorageError::storage(format!("Could not splice data.json mirror settings: {error}"))
}

fn mirror_settings_range(path: &Path, wire: &str) -> Result<Range<usize>, PersistentStorageError> {
    let body = mirror_layout_body(wire);
    let json = &wire[body.clone()];
    // Latch a uniquely identified future schema before checking unrelated keys.
    ensure_unique_top_level_member(json, "schema_version").map_err(mirror_splice_error)?;
    let schema = schema_version_from_contents(path, json)
        .map_err(|_| PersistentStorageError::storage("Invalid data.json for mirror settings"))?;
    if schema != CURRENT_SCHEMA_VERSION {
        latch_unsupported_schema(schema);
        return Err(PersistentStorageError::unsupported_schema(schema));
    }

    ensure_unique_top_level_members(json).map_err(mirror_splice_error)?;
    let settings_range = layout_member_range(wire, body, "settings").map_err(mirror_splice_error)?
        .ok_or_else(|| PersistentStorageError::storage("data.json settings are missing"))?;
    let settings = &wire[settings_range.clone()];
    ensure_unique_top_level_members(settings).map_err(mirror_splice_error)?;
    if let Some((start, end)) = find_top_level_member(settings, MIRROR_ROOT_SETTING).map_err(mirror_splice_error)? {
        let _ = serde_json::from_str::<Option<String>>(&settings[start..end])
            .map_err(|_| PersistentStorageError::storage("Invalid data.json mirror root"))?;
    }
    if let Some((start, end)) = find_top_level_member(settings, MIRROR_MIGRATED_SETTING).map_err(mirror_splice_error)? {
        serde_json::from_str::<bool>(&settings[start..end])
            .map_err(|_| PersistentStorageError::storage("Invalid data.json mirror migration marker"))?;
    }
    Ok(settings_range)
}

fn edited_mirror_layout(
    wire: &str,
    settings_range: Range<usize>,
    data: &PersistentData,
    root_edit: MirrorRootEdit<'_>,
    mut replacements: Vec<LayoutReplacement>,
) -> Result<String, PersistentStorageError> {
    let expected_root = match root_edit {
        MirrorRootEdit::Set(root) => root.map(str::to_owned),
        MirrorRootEdit::Keep => data.settings.ailog_mirror_full_text_root.clone(),
    };
    let settings = &wire[settings_range.clone()];
    let replace_root = matches!(root_edit, MirrorRootEdit::Set(_))
        || find_top_level_member(settings, MIRROR_ROOT_SETTING).map_err(mirror_splice_error)?.is_none();
    let settings = if replace_root {
        let value = serde_json::to_string(&expected_root)
            .map_err(|_| PersistentStorageError::storage("Could not serialize the mirror root"))?;
        std::borrow::Cow::Owned(
            replace_top_level_member(settings, MIRROR_ROOT_SETTING, &value).map_err(mirror_splice_error)?
        )
    } else {
        std::borrow::Cow::Borrowed(settings)
    };
    let settings = replace_top_level_member(&settings, MIRROR_MIGRATED_SETTING, "true")
        .map_err(mirror_splice_error)?;
    replacements.push((settings_range, settings));
    let edited = apply_layout_replacements(wire, replacements);
    let verified: PersistentData = serde_json::from_str(&edited[mirror_layout_body(&edited)])
        .map_err(|_| PersistentStorageError::storage("Could not verify edited mirror settings"))?;
    if !verified.settings.ailog_mirror_full_text_root_migrated
        || verified.settings.ailog_mirror_full_text_root != expected_root
    {
        return Err(PersistentStorageError::storage("Edited mirror settings do not match"));
    }
    Ok(edited)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MirrorRecoveryReason {
    Missing,
    InvalidLayoutType,
}

impl MirrorRecoveryReason {
    fn diagnostic(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::InvalidLayoutType => "invalid layout type",
        }
    }
}

struct MirrorRecovery {
    reason: MirrorRecoveryReason,
    source: Option<RecoveryBackupSource>,
}

struct PreparedMirrorSave {
    json: String,
    recovery: Option<MirrorRecovery>,
}

fn prepare_ailog_mirror_save(
    path: &Path, original: Option<&[u8]>, root: Option<&str>,
) -> Result<PreparedMirrorSave, PersistentStorageError> {
    if let Some(bytes) = original {
        let wire = mirror_layout_text(bytes)?;
        let settings = mirror_settings_range(path, wire)?;
        let replacements = mirror_launch_env_replacements(wire, mirror_layout_body(wire))?;
        if let Ok(data) = serde_json::from_str::<PersistentData>(&wire[mirror_layout_body(wire)]) {
            let json = edited_mirror_layout(wire, settings, &data, MirrorRootEdit::Set(root), replacements)?;
            return Ok(PreparedMirrorSave { json, recovery: None });
        }
        // The mirror fields are readable. Recover the layout as an ordinary
        // save would, keeping the candidate in memory until it is edited.
    }
    let (json, source) = if let Some(backup) = select_layout_recovery_backup(path)? {
        let wire = mirror_layout_text(&backup.bytes)?;
        let settings = mirror_settings_range(path, wire)?;
        let data = supported_data_for_write(backup.envelope)?;
        let replacements = mirror_launch_env_replacements(wire, mirror_layout_body(wire))?;
        let json = edited_mirror_layout(wire, settings, &data, MirrorRootEdit::Set(root), replacements)?;
        (json, Some(backup.source))
    } else {
        let mut data = PersistentData::default();
        data.settings.ailog_mirror_full_text_root = root.map(str::to_owned);
        data.settings.ailog_mirror_full_text_root_migrated = true;
        (serialize_layout(&data)?, None)
    };
    let recovery = if original.is_some() {
        Some(MirrorRecovery { reason: MirrorRecoveryReason::InvalidLayoutType, source })
    } else {
        source.map(|source| MirrorRecovery { reason: MirrorRecoveryReason::Missing, source: Some(source) })
    };
    Ok(PreparedMirrorSave { json, recovery })
}

fn persist_ailog_mirror_migration(path: &Path, cleared: bool) -> Result<(), PersistentStorageError> {
    let bytes = read_ailog_mirror_layout_json(path)?
        .ok_or_else(|| PersistentStorageError::storage("data.json vanished during settings migration"))?;
    let wire = mirror_layout_text(&bytes)?;
    let settings = mirror_settings_range(path, wire)?;
    let replacements = mirror_launch_env_replacements(wire, mirror_layout_body(wire))?;
    let data = serde_json::from_str::<PersistentData>(&wire[mirror_layout_body(wire)])
        .map_err(|_| PersistentStorageError::storage("Invalid data.json for mirror settings"))?;
    let root_edit = if cleared { MirrorRootEdit::Set(None) } else { MirrorRootEdit::Keep };
    let edited = edited_mirror_layout(wire, settings, &data, root_edit, replacements)?;
    if let Some(schema_version) = quarantined_schema_version() {
        return Err(PersistentStorageError::unsupported_schema(schema_version));
    }
    save_layout_json(path, &edited, layout_write_time(), LayoutBackupPlan::default(), None)
}

pub(crate) fn load_envelope<T: PersistentDataTarget + ?Sized>(
    target: &T,
) -> Result<PersistentDataEnvelope, String> {
    let _process_guard = interprocess_data_lock::acquire()?;
    let path = target.persistent_data_path()?;
    let _activity = lock_layout_directory(path.parent().unwrap_or(Path::new(".")), Duration::from_secs(30))?;
    if let Some(schema_version) = quarantined_schema_version() {
        return Ok(PersistentDataEnvelope::unsupported(schema_version));
    }
    let mut envelope = if let Some(data) = read_quit_layout(&path)? {
        // Keep reading the newer copy even when the other reader is still holding data.json.
        if save_preflighted_to_path(&path, &data, layout_write_time(), LayoutBackupPlan::default()).is_ok() {
            crate::diag::log("[persist] restored the final layout");
        }
        PersistentDataEnvelope::supported(data)
    } else {
        load_primary_layout(&path)?
    };
    if !envelope.supported {
        latch_unsupported_schema(envelope.schema_version);
    } else {
        retain_interrupted_writes(&path);
        if let Some(cleared) = envelope.data.as_mut().and_then(|data| data.settings.migrate_ailog_mirror_full_text_root()) {
            // Use the safe in-memory value even if the locked write fails.
            // A later load retries the migration until the marker is durable.
            if let Err(error) = persist_ailog_mirror_migration(&path, cleared) {
                crate::diag_warn!("persist", "could not persist the AI log mirror settings migration: {error}");
            }
        }
    }
    Ok(envelope)
}

// A live switch may still say "on" when the saved destination could not be recovered.
pub(crate) fn load_for_ai<T: PersistentDataTarget + ?Sized>(target: &T) -> Result<PersistentData, String> {
    let envelope = load_envelope(target)?;
    if envelope.settings_unreadable {
        return Err("AI settings unavailable".into());
    }
    envelope.data.ok_or_else(|| unsupported_schema_error(envelope.schema_version))
}

pub(crate) fn load<T: PersistentDataTarget + ?Sized>(target: &T) -> Result<PersistentData, String> {
    let envelope = load_envelope(target)?;
    envelope
        .data
        .ok_or_else(|| unsupported_schema_error(envelope.schema_version))
}

fn ensure_persistence_write_platform_supported() -> Result<(), PersistentStorageError> {
    Ok(())
}

pub(crate) fn update<T, F>(target: &T, updater: F) -> Result<(), PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData),
{
    update_if_changed(target, |disk| {
        updater(disk);
        true
    }).map(|_| ())
}

pub(crate) fn save_ailog_mirror_full_text_root<T: PersistentDataTarget + ?Sized>(
    target: &T,
    root: Option<&str>,
) -> Result<(), PersistentStorageError> {
    with_save_locks(|| {
        let now = layout_write_time();
        if let Some(schema_version) = quarantined_schema_version() {
            return Err(PersistentStorageError::unsupported_schema(schema_version));
        }
        let path = target.persistent_data_path()?;
        let _activity = lock_layout_directory(
            path.parent().unwrap_or(Path::new(".")), Duration::from_secs(30),
        )?;
        const MAX_REREADS: usize = 3;
        let mut original = read_ailog_mirror_layout_json(&path)?;
        for _ in 0..=MAX_REREADS {
            #[cfg(test)]
            AFTER_MIRROR_LAYOUT_READ.with(|slot| {
                if let Some(hook) = slot.borrow_mut().as_mut() {
                    hook(&path);
                }
            });
            let prepared = prepare_ailog_mirror_save(&path, original.as_deref(), root)?;
            if let Some(schema_version) = quarantined_schema_version() {
                return Err(PersistentStorageError::unsupported_schema(schema_version));
            }
            // Compare the live snapshot before quarantine or the save path.
            let live = read_ailog_mirror_layout_json(&path)?;
            if live != original {
                original = live;
                continue;
            }
            let recovery = prepared.recovery.as_ref();
            if recovery.is_some_and(|value| value.reason == MirrorRecoveryReason::InvalidLayoutType) {
                quarantine_data_file(&path, "corrupt")?;
            }
            let recovered = recovery.and_then(|value| value.source.as_ref());
            save_layout_json(&path, &prepared.json, now, LayoutBackupPlan::default(), recovered)?;
            if let Some(recovery) = recovery.filter(|value| value.source.is_some()) {
                crate::diag_warn!(
                    "storage", "restored layout from recovery backup for mirror settings ({})",
                    recovery.reason.diagnostic()
                );
            }
            return Ok(());
        }
        Err(PersistentStorageError::storage("data.json changed during mirror settings save"))
    })
}

#[derive(Default)]
struct SaveFailures {
    first: Option<Instant>,
    count: u64,
}

impl SaveFailures {
    fn observe(&mut self, saved: bool, now: Instant) -> Option<(u64, u64)> {
        if !saved {
            self.first.get_or_insert(now);
            self.count += 1;
            return None;
        }
        let first = self.first.take()?;
        Some((std::mem::take(&mut self.count), now.saturating_duration_since(first).as_secs()))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSave {
    #[serde(skip)]
    counts: LayoutCounts,
    saved_separately: bool,
}

pub(crate) fn update_reporting_layout<T, F>(
    target: &T,
    final_save: bool,
    updater: F,
    report: impl FnOnce(LayoutCounts),
) -> Result<LayoutSave, PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData),
{
    let result = with_save_locks(|| {
        update_if_changed_while_locked(target, layout_write_time(), None, final_save, |disk| {
            updater(disk);
            true
        })
    });
    static FAILURES: Mutex<SaveFailures> = Mutex::new(SaveFailures { first: None, count: 0 });
    let primary_saved = result.as_ref().is_ok_and(|save| !save.saved_separately);
    let recovered = FAILURES.lock().unwrap_or_else(|e| e.into_inner()).observe(primary_saved, Instant::now());
    if let Some((count, seconds)) = recovered {
        crate::diag::log(&format!("[persist] layout save recovered failures={count} elapsed_seconds={seconds}"));
    }
    let save = result?;
    report(save.counts);
    Ok(save)
}

pub(crate) fn update_if_changed<T, F>(target: &T, updater: F) -> Result<LayoutCounts, PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData) -> bool,
{
    with_save_locks(|| update_if_changed_while_locked(target, layout_write_time(), None, false, updater))
        .map(|save| save.counts)
}

fn with_save_locks<R>(
    operation: impl FnOnce() -> Result<R, PersistentStorageError>,
) -> Result<R, PersistentStorageError> {
    ensure_persistence_write_platform_supported()?;
    let _guard = save_lock().lock().map_err(|error| {
        PersistentStorageError::storage(format!("Failed to lock data file: {error}"))
    })?;
    let _process_guard = interprocess_data_lock::acquire()?;
    operation()
}

fn save_lock_until(lock: &Mutex<()>, deadline: Instant) -> Result<std::sync::MutexGuard<'_, ()>, PersistentStorageError> {
    loop {
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(error)) => return Err(PersistentStorageError::storage(format!("Failed to lock data file: {error}"))),
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { return Err(PersistentStorageError::storage("Timed out waiting for shutdown data-file lock")); }
        std::thread::sleep(Duration::from_millis(5).min(remaining));
    }
}

/// Bound lock acquisition independently of an autosave's I/O retries.
pub(crate) fn update_for_shutdown<T, F>(target: &T, deadline: Instant, updater: F) -> Result<(), PersistentStorageError>
where T: PersistentDataTarget + ?Sized, F: FnOnce(&mut PersistentData) -> bool,
{
    ensure_persistence_write_platform_supported()?;
    let lock_deadline = deadline.min(Instant::now() + Duration::from_millis(500));
    let _guard = save_lock_until(save_lock(), lock_deadline)?;
    let _process_guard = interprocess_data_lock::acquire_with_timeout(lock_deadline.saturating_duration_since(Instant::now()))
        .map_err(PersistentStorageError::from)?;
    if Instant::now() >= deadline { return Err(PersistentStorageError::storage("Shutdown save budget expired")); }
    update_if_changed_while_locked(target, layout_write_time(), Some(lock_deadline), true, updater).map(|_| ())
}

#[cfg(test)]
fn update_while_locked<T, F>(target: &T, now: SystemTime, updater: F) -> Result<LayoutCounts, PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData),
{
    update_if_changed_while_locked(target, now, None, false, |data| {
        updater(data);
        true
    }).map(|save| save.counts)
}

fn load_supported_data_for_write(path: &Path) -> Result<PersistentData, PersistentStorageError> {
    supported_data_for_write(load_envelope_from_path(path)?)
}

fn supported_data_for_write(envelope: PersistentDataEnvelope) -> Result<PersistentData, PersistentStorageError> {
    if !envelope.supported {
        latch_unsupported_schema(envelope.schema_version);
        return Err(PersistentStorageError::unsupported_schema(envelope.schema_version));
    }
    envelope.data.ok_or_else(|| {
        PersistentStorageError::storage("supported data.json load returned no data")
    })
}

fn update_if_changed_while_locked<T, F>(
    target: &T, now: SystemTime, deadline: Option<Instant>, final_save: bool, updater: F,
) -> Result<LayoutSave, PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData) -> bool,
{
    if let Some(schema_version) = quarantined_schema_version() {
        return Err(PersistentStorageError::unsupported_schema(schema_version));
    }
    let path = target
        .persistent_data_path()
        .map_err(PersistentStorageError::from)?;
    let timeout = deadline.map_or(Duration::from_secs(30), |at| at.saturating_duration_since(Instant::now()));
    let _activity = lock_layout_directory(path.parent().unwrap_or(Path::new(".")), timeout)
        .map_err(PersistentStorageError::from)?;
    if deadline.is_some_and(|at| Instant::now() > at) {
        return Err(PersistentStorageError::storage("Shutdown layout activity lock budget expired"));
    }
    // This locked read is also the writer preflight. Reuse the parsed payload
    // rather than reopening and reparsing the same bytes in save_to_path.
    let mut data = load_supported_data_for_write(&path)?;
    let _ = data.settings.migrate_ailog_mirror_full_text_root();
    let before = data.layout_counts();
    let mut closed = closing_tabs(&path, &data);
    let prior = closed.iter().any(|c| !c.close.snapshot.is_empty()).then(|| data.clone());
    if !updater(&mut data) {
        return Ok(LayoutSave { counts: before, saved_separately: false });
    }
    let after = data.layout_counts();
    let layout_reduced = after.tabs < before.tabs || after.workspaces < before.workspaces;
    closed.retain(|entry| !data.workspaces.iter().any(|ws| entry.close.workspaces.contains(&ws.id)));
    let keep_close = closed.iter().any(|entry| matches!(&entry.close.tabs, LayoutCloseTabs::Window(ids) if ids.len() > 1)
        || !entry.close.trials.is_empty() || entry.tabs.len() >= MIN_LOST_AI_TABS);
    let shrink = (before.shrank_to(after) || keep_close).then_some((before, after));
    if let Some(schema_version) = quarantined_schema_version() {
        return Err(PersistentStorageError::unsupported_schema(schema_version));
    }
    // A close can beat the debounced save. Overlay only rows actually removed by this write.
    let close_snapshot = if let Some(mut prior) = prior.filter(|_| closed.iter().any(|c| !c.close.snapshot.is_empty())) {
        for row in closed.iter_mut().flat_map(|c| c.close.snapshot.drain(..)) {
            if let Some(old) = prior.workspaces.iter_mut().find(|old| old.id == row.id) {
                *old = row;
            } else {
                prior.workspaces.push(row);
            }
        }
        Some(serialize_layout(&prior)?)
    } else {
        None
    };
    let short_retry = || final_save || target.is_quitting();
    let plan = LayoutBackupPlan {
        reduced: layout_reduced || close_snapshot.is_some(), shrink, close_snapshot,
        short_retry: Some(&short_retry),
    };
    let saved_separately = match save_preflighted_to_path(&path, &data, now, plan) {
        Err(PersistentStorageError::Storage { .. }) if final_save => {
            save_quit_layout(&path, &data)?;
            true
        }
        Ok(()) => false,
        Err(error) => return Err(error),
    };
    committed_closes(&path, closed, shrink.is_some());
    Ok(LayoutSave { counts: after, saved_separately })
}

#[cfg(all(test, unix))]
fn update_for_runtime_dir<T, F>(
    target: &T,
    runtime_dir: &Path,
    updater: F,
) -> Result<(), PersistentStorageError>
where
    T: PersistentDataTarget + ?Sized,
    F: FnOnce(&mut PersistentData),
{
    ensure_persistence_write_platform_supported()?;
    let _guard = save_lock().lock().map_err(|error| {
        PersistentStorageError::storage(format!("Failed to lock data file: {error}"))
    })?;
    let _process_guard = interprocess_data_lock::acquire_for_runtime_dir(runtime_dir)
        .map_err(PersistentStorageError::from)?;
    update_while_locked(target, SystemTime::now(), updater).map(|_| ())
}

#[cfg(test)]
mod tests {
    #[test]
    fn h7_invalid_auxiliary_delegation_fields_do_not_quarantine_a_valid_layout() {
        use super::*;
        let original: serde_json::Value = serde_json::from_str(include_str!("../../../tests/fixtures/livebrief_autonomy/delegation-layout.json")).unwrap();
        let baseline: PersistentData = serde_json::from_value(original.clone()).unwrap();
        let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../tests/fixtures/livebrief_autonomy/delegation-invalid-values.json")).unwrap();
        for row in rows {
            let mut input = original.clone();
            let target = &mut input["workspaces"][0]["panes"][0]["tabs"][0];
            if row["name"] == "missing" {
                for field in row["remove"].as_array().unwrap() { target.as_object_mut().unwrap().remove(field.as_str().unwrap()); }
            }
            if let Some(patch) = row["patch"].as_object() {
                for (field, value) in patch { target[field] = value.clone(); }
            }
            let mut expected = serde_json::to_value(&baseline).unwrap();
            for field in row["remove"].as_array().unwrap() {
                expected["workspaces"][0]["panes"][0]["tabs"][0].as_object_mut().unwrap().remove(field.as_str().unwrap());
            }
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let bytes = serde_json::to_vec(&input).unwrap();
            fs::write(&path, &bytes).unwrap();
            // Actual file loader, no valid backup: one bad fact must not default
            // the layout, quarantine the file, or restore an older whole layout.
            let loaded = load_envelope_from_path(&path).unwrap();
            assert!(loaded.supported);
            assert_eq!(serde_json::to_value(loaded.data.unwrap()).unwrap(), expected, "{}", row["name"]);
            assert_eq!(fs::read(&path).unwrap(), bytes);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
        let mut invalid_required = original;
        invalid_required["workspaces"][0]["panes"][0]["tabs"][0]["agent_id"] = serde_json::json!(7);
        assert!(serde_json::from_value::<PersistentData>(invalid_required).is_err(), "only delegation metadata is tolerant");
    }

    #[test]
    fn profile_mutex_names_are_distinct_and_case_equivalent_windows_paths_share_a_lock() {
        use super::*;
        let names: std::collections::HashSet<_> = [None, Some("default"), Some("one"), Some("two")]
            .into_iter().map(|profile| data_mutex_name(profile, None)).collect();
        assert_eq!(names.len(), 4);
        assert_eq!(data_mutex_name(Some("Test"), None), data_mutex_name(Some("test"), None));
        assert_ne!(data_mutex_name(Some("test"), None), data_mutex_name(Some("test"), Some(123)));
    }

    #[test]
    fn l3_fix2_23_windows_instance_guard_uses_the_same_profile_scope_as_data_writes() {
        const WINDOWS_MODULE: &str = "#[cfg(target_os = \"windows\")]\nmod single_instance {";
        let lib = include_str!("../lib.rs").replace("\r\n", "\n");
        let windows = lib.split_once(WINDOWS_MODULE).unwrap().1
            .split_once("#[cfg(unix)]").unwrap().0;

        let crlf = lib.replace('\n', "\r\n");
        assert!(crlf.split_once(WINDOWS_MODULE).is_none());
        let normalized = crlf.replace("\r\n", "\n");
        assert_eq!(
            normalized.split_once(WINDOWS_MODULE).unwrap().1.split_once("#[cfg(unix)]").unwrap().0,
            windows,
        );
        assert_eq!(normalize_windows_profile_name("Demo"), normalize_windows_profile_name("demo"));
        assert!(windows.contains("normalize_windows_profile_name(name)"),
            "Demo and demo name the same saved data but take different instance mutexes");
    }

    #[test]
    fn shutdown_save_abandons_an_inprocess_mutex_held_by_another_thread_without_writing() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let original = br#"{"schema_version":999,"canary":"unchanged"}"#;
        fs::write(&path, original).unwrap();
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let owner = std::thread::spawn(move || {
            let _guard = save_lock().lock().unwrap();
            held_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        });
        held_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let started = Instant::now();
        let result = update_for_shutdown(path.as_path(), started + Duration::from_millis(60), |_| panic!("must not update"));
        release_tx.send(()).unwrap();
        owner.join().unwrap();
        assert!(result.unwrap_err().to_string().contains("Timed out"));
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_interprocess_lock_uses_a_short_timeout_while_normal_acquire_remains_available() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let root = dir.path();
            let owner = scope.spawn(move || {
                let _guard = interprocess_data_lock::acquire_for_runtime_dir(root).unwrap();
                held_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            });
            held_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            let started = Instant::now();
            assert!(interprocess_data_lock::acquire_at_with_timeout(root, Duration::from_millis(35)).is_err());
            assert!(started.elapsed() < Duration::from_millis(500));
            release_tx.send(()).unwrap();
            owner.join().unwrap();
            assert!(interprocess_data_lock::acquire_for_runtime_dir(root).is_ok());
        });
    }
    use super::*;

    #[test]
    fn unsupported_platform_error_has_a_terminal_wire_kind() {
        let error = PersistentStorageError::unsupported_platform(
            "data.json writes require the Windows persistence binding",
        );
        assert_eq!(error.kind(), "unsupportedPlatform");
        assert_eq!(error.schema_version(), None);
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({
                "kind": "unsupportedPlatform",
                "message": "data.json writes require the Windows persistence binding",
            })
        );
    }

    #[cfg(windows)]
    #[test]
    fn test_data_mutex_name_is_process_scoped() {
        let name = interprocess_data_lock::mutex_name();
        assert!(name.starts_with(&format!(
            "Local\\miyazaki-{}-data-json-test-",
            env!("CARGO_PKG_NAME")
        )));
        assert!(name.ends_with(&std::process::id().to_string()));
    }

    #[cfg(not(windows))]
    #[test]
    fn update_persists_data_on_non_windows_using_a_temporary_runtime_directory() {
        let runtime_dir = tempfile::tempdir().unwrap();
        let path = runtime_dir.path().join("data.json");

        update_for_runtime_dir(path.as_path(), runtime_dir.path(), |data| {
            data.active_workspace_id = Some("restored-workspace".to_string());
        })
        .unwrap();

        assert_eq!(
            load_from_path(&path)
                .unwrap()
                .active_workspace_id
                .as_deref(),
            Some("restored-workspace")
        );
        assert!(runtime_dir.path().join("data.json").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn data_lock_is_created_in_the_runtime_directory() {
        let runtime_dir = tempfile::tempdir().unwrap();
        let _first = interprocess_data_lock::acquire_for_runtime_dir(runtime_dir.path()).unwrap();
        let lock_path = runtime_dir.path().join("data.json.lock");

        assert!(lock_path.is_file());
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};

        hex::encode(Sha256::digest(bytes))
    }

    #[test]
    fn future_schema_load_returns_unsupported_without_corrupt_quarantine() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        let original = include_bytes!("../../../tests/fixtures/data_json_schema_999_canary.json");
        fs::write(&path, original).unwrap();
        let original_hash = sha256_hex(original);

        let envelope = load_envelope_from_path(&path).unwrap();

        assert!(!envelope.supported);
        assert_eq!(envelope.schema_version, 999);
        assert!(envelope.data.is_none());
        let final_bytes = fs::read(&path).unwrap();
        assert_eq!(sha256_hex(&final_bytes), original_hash);
        assert_eq!(final_bytes.as_slice(), original);
        assert_eq!(pre_replace_backups(&path), Vec::<PathBuf>::new());
        assert!(!fs::read_dir(temp_dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".tmp-")
        }));
    }

    #[test]
    fn writer_rejects_a_future_schema_payload_before_creating_a_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        let mut payload = PersistentData::default();
        payload.schema_version = 999;

        let error = save_to_path(&path, &payload).unwrap_err();

        assert_eq!(error.kind(), "invalidPayloadSchema");
        assert_eq!(error.schema_version(), Some(999));
        assert_eq!(
            serde_json::to_value(&error).unwrap()["kind"],
            "invalidPayloadSchema"
        );
        assert!(error.to_string().contains("payload schema version 999"));
        assert!(!path.exists());
    }

    #[test]
    fn unsupported_schema_error_serializes_with_kind_and_version() {
        let error = PersistentStorageError::unsupported_schema(999);

        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({
                "kind": "unsupportedSchema",
                "schemaVersion": 999,
                "message": "data.json schema version 999 is not supported by this mycmux build",
            }),
        );
    }

    #[test]
    fn app_settings_missing_line_height_uses_default() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.line_height, 1.35);
    }

    #[test]
    fn app_settings_missing_ai_settings_use_defaults() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();
        assert_eq!(
            settings.ai_provider,
            crate::ai::AiConfig::default().provider.as_storage()
        );
        assert_eq!(settings.ai_model, crate::ai::AiConfig::default().model);
        assert!(settings.ai_enabled);
    }

    #[test]
    fn app_settings_new_items_default_for_an_older_file_and_round_trip() {
        let old: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();
        assert_eq!(old.ai_link_enabled, None);
        assert_eq!(old.ai_model_family, None);
        assert_eq!(old.ai_effort, None);
        assert!(old.ai_feature_sets.is_empty());
        assert_eq!(old.chat_font_size, None);
        assert_eq!(old.ailog_auto_summary_enabled, None);
        assert_eq!(old.tab_naming_ai_enabled, None);
        assert_eq!(old.tab_name_version, 0);
        assert_eq!(PersistentData::default().settings.tab_name_version, 1);
        // Only a data.json made by this build starts with the summary off.
        assert_eq!(AppSettings::default().ailog_auto_summary_enabled, Some(false));

        let saved = serde_json::json!({
            "font_size": 14, "theme_id": "yoru-cafe",
            "ai_link_enabled": false, "ai_model_family": "terra", "ai_effort": "high",
            "ai_feature_sets": { "presend": {
                "provider": "claude-code", "model": "haiku", "family": "haiku", "effort": "low"
            } },
            "chat_font_size": 18, "ailog_auto_summary_enabled": true, "tab_naming_ai_enabled": false, "tab_name_version": 1,
        });
        let settings: AppSettings = serde_json::from_value(saved.clone()).unwrap();
        let written = serde_json::to_value(&settings).unwrap();
        for (key, value) in saved.as_object().unwrap() {
            assert_eq!(&written[key], value, "{key}");
        }
    }

    #[test]
    fn app_settings_missing_ui_density_uses_default() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.ui_density, "standard");
    }

    #[test]
    fn app_settings_missing_sidebar_width_uses_default() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.sidebar_width, 280);
    }

    #[test]
    fn app_settings_unselected_ui_font_source_is_omitted() {
        for json in [
            r#"{"font_size":14,"theme_id":"yoru-cafe"}"#,
            r#"{"font_size":14,"theme_id":"yoru-cafe","ui_font_source":null}"#,
        ] {
            let settings: AppSettings = serde_json::from_str(json).unwrap();
            assert!(settings.ui_font_source.is_none());
            assert!(serde_json::to_value(settings).unwrap().get("ui_font_source").is_none());
        }
    }

    #[test]
    fn app_settings_ui_font_source_round_trips_known_and_unknown_values() {
        for source in ["system", "terminal", "future-source"] {
            let settings: AppSettings = serde_json::from_value(serde_json::json!({
                "font_size": 14,
                "theme_id": "yoru-cafe",
                "ui_font_source": source,
            }))
            .unwrap();
            assert_eq!(settings.ui_font_source.as_deref(), Some(source));
            let encoded = serde_json::to_value(settings).unwrap();
            assert_eq!(encoded["ui_font_source"].as_str(), Some(source));
            let loaded: AppSettings = serde_json::from_value(encoded).unwrap();
            assert_eq!(loaded.ui_font_source.as_deref(), Some(source));
        }
    }

    #[test]
    fn app_settings_missing_ui_font_scale_uses_default() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.ui_font_scale, 1.0);
    }

    #[test]
    fn app_settings_preserve_saved_pet_display_modes() {
        for mode in ["ws", "both", "none"] {
            let settings: AppSettings = serde_json::from_value(serde_json::json!({
                "font_size": 14, "theme_id": "yoru-cafe", "pet_display_mode": mode
            }))
            .unwrap();
            assert_eq!(settings.pet_display_mode, mode);
        }
    }

    #[test]
    fn app_settings_missing_pet_settings_use_defaults() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.pet_display_mode, "none");
        assert_eq!(AppSettings::default().pet_display_mode, "none");
        assert_eq!(settings.pet_new_ws_mode, "random");
        assert!(settings.pet_disabled.is_empty());
        assert!(settings.pet_fixed_id.is_none());
        assert!(settings.pet_random_bag.is_none());
    }

    #[test]
    fn pet_random_bag_and_legacy_random_mode_round_trip() {
        let value = serde_json::json!({
            "font_size": 14, "theme_id": "yoru-cafe", "pet_new_ws_mode": "random-repeat",
            "pet_random_bag": {"version": 1, "candidates": ["clawd", "external:sample"], "remaining": ["external:sample"]}
        });
        let settings: AppSettings = serde_json::from_value(value.clone()).unwrap();
        let saved = serde_json::to_value(settings).unwrap();
        assert_eq!(saved["pet_new_ws_mode"], value["pet_new_ws_mode"]);
        assert_eq!(saved["pet_random_bag"], value["pet_random_bag"]);
    }

    #[test]
    fn unknown_pet_random_bag_does_not_block_settings_restore() {
        let settings: AppSettings = serde_json::from_value(serde_json::json!({
            "font_size": 14, "theme_id": "yoru-cafe", "pet_random_bag": {"version": 99}
        })).unwrap();
        assert_eq!(settings.pet_random_bag.unwrap()["version"], 99);
        assert_eq!(settings.pet_new_ws_mode, "random");
    }

    #[test]
    fn app_settings_missing_ailog_usd_jpy_rate_uses_default() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"font_size":14,"theme_id":"yoru-cafe"}"#).unwrap();

        assert_eq!(settings.ailog_usd_jpy_rate, DEFAULT_AILOG_USD_JPY_RATE);
        assert_eq!(settings.ailog_claude_fallback_root,None);
    }

    #[test]
    fn sanitize_ailog_usd_jpy_rate_rejects_non_positive_and_non_finite() {
        assert_eq!(sanitize_ailog_usd_jpy_rate(155.5), 155.5);
        assert_eq!(
            sanitize_ailog_usd_jpy_rate(0.0),
            DEFAULT_AILOG_USD_JPY_RATE
        );
        assert_eq!(
            sanitize_ailog_usd_jpy_rate(-1.0),
            DEFAULT_AILOG_USD_JPY_RATE
        );
        assert_eq!(
            sanitize_ailog_usd_jpy_rate(f64::NAN),
            DEFAULT_AILOG_USD_JPY_RATE
        );
        assert_eq!(
            sanitize_ailog_usd_jpy_rate(f64::INFINITY),
            DEFAULT_AILOG_USD_JPY_RATE
        );
    }

    /// Every install that ran the built-in phone server still has its two
    /// keys in data.json. They were dropped from `AppSettings` in 2026-09, so
    /// the load must ignore them instead of failing the whole file.
    #[test]
    fn retired_remote_keys_do_not_fail_the_load() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");

        fs::write(
            &path,
            r#"{"schema_version":1,"workspaces":[],"settings":{"font_size":17,"theme_id":"yoru-cafe","remote_enabled":true,"remote_bind_all":true}}"#,
        )
        .unwrap();

        let loaded = load_from_path(&path).unwrap();
        assert_eq!(loaded.settings.font_size, 17);
    }

    #[test]
    fn failed_layout_recovery_keeps_ai_off_even_on_the_next_read() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let _enabled = crate::ai::shared_settings::ChangeForTest::new(serde_json::json!({
            "ai_link_enabled": true, "ailog_auto_summary_enabled": true
        }));
        for broken in ["{broken", "   "] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            assert!(crate::ai::link_enabled(&load_from_path(&path).unwrap().settings));
            fs::write(&path, broken).unwrap();
            for _ in 0..2 {
                let settings = load_from_path(&path).unwrap().settings;
                assert!(!settings.ai_enabled);
                assert!(crate::ai::feature_config(&settings, crate::ai::AiFeature::ReplyDraft).is_none());
                let loaded = load_for_ai(path.as_path());
                assert!(crate::ai::resolve_loaded(loaded, crate::ai::AiFeature::SessionSummary).is_none());
                assert!(crate::commands::ailog::load_auto_summary_config(path.as_path()).is_none());
            }
        }
    }

    #[test]
    fn load_from_path_corrupt_json_quarantines_file_and_returns_default() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        fs::write(&path, "{not valid json").unwrap();

        let data = load_from_path(&path).unwrap();

        assert!(data.workspaces.is_empty());
        assert!(!path.exists());
        assert!(fs::read_dir(temp_dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains("corrupt")
        }));
    }

    #[test]
    fn load_from_path_empty_file_quarantines_file_and_returns_default() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        fs::write(&path, "   ").unwrap();

        let data = load_from_path(&path).unwrap();

        assert!(data.workspaces.is_empty());
        assert!(!path.exists());
        assert!(fs::read_dir(temp_dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains("empty")
        }));
    }

    #[test]
    fn load_from_path_accepts_utf8_bom_without_quarantining_clone_data() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        // Windows PowerShell 5.1 clones write UTF-8 with a BOM; build a
        // schema-valid file the normal way, then prepend that BOM.
        let cloned = PersistentData {
            active_workspace_id: Some("cloned".to_string()),
            ..Default::default()
        };
        save_to_path(&path, &cloned).unwrap();
        let json = fs::read(&path).unwrap();
        let mut with_bom = b"\xEF\xBB\xBF".to_vec();
        with_bom.extend_from_slice(&json);
        fs::write(&path, with_bom).unwrap();

        let data = load_from_path(&path).unwrap();

        assert_eq!(data.active_workspace_id.as_deref(), Some("cloned"));
        assert!(path.exists());
    }

    #[test]
    fn run_marker_distinguishes_a_coordinated_quit_from_an_unfinished_run() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("persist-run");
        assert!(!start_run_marker(&marker).unwrap());
        assert!(start_run_marker(&marker).unwrap());
        write_run_marker(&marker, COORDINATED_QUIT).unwrap();
        assert!(!start_run_marker(&marker).unwrap());
        assert_eq!(fs::read(marker).unwrap(), RUN_IN_PROGRESS);
    }

    #[test]
    fn startup_offers_use_an_array_even_for_one_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        write_layout_offer(&path, br#"{"id":"one","tabs":["tab"]}"#).unwrap();
        assert!(startup_layout(&path).unwrap().is_empty());
        write_layout_offer(&path, br#"[{"id":"one","tabs":["tab"]}]"#).unwrap();
        assert_eq!(startup_id(&startup_layout(&path).unwrap()), "one");
    }

    #[test]
    fn windows_update_marks_a_clean_exit_but_a_return_restores_the_run_and_unanswered_offer() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let marker = path.with_file_name("persist-run");
        assert!(!start_run_marker(&marker).unwrap());
        let layout = PersistentData { workspaces: many_ai_tabs(&[40, 5, 6]), ..Default::default() };
        save_to_path(&path, &layout).unwrap();
        let start = Instant::now();
        remember_layout_close(&path, vec!["workspace-2".into()],
            LayoutCloseTabs::Window((0..6).map(|n| format!("tab-2-{n}")).collect()), start);
        update(path.as_path(), |data| data.workspaces.truncate(2)).unwrap();
        record_layout_exit(&path, start).unwrap();
        let previous = layout_offer_bytes(&path).unwrap();
        let previous_id = layout_recovery_list(&path, &[]).unwrap().startup.unwrap().id;
        assert_eq!(parse_layout_offer(&previous).len(), 1);
        remember_layout_close(&path, vec!["workspace-1".into()],
            LayoutCloseTabs::Window((0..5).map(|n| format!("tab-1-{n}")).collect()), start);
        update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
        {
            let _install = UpdateExit::stage(&path, start + Duration::from_secs(1), true).unwrap();
            assert_eq!(fs::read(&marker).unwrap(), COORDINATED_QUIT);
            assert_eq!(layout_recovery_list(&path, &[]).unwrap().startup.unwrap().tab_count, 11);
        }
        assert_eq!(fs::read(&marker).unwrap(), RUN_IN_PROGRESS);
        assert_eq!(fs::read(path.with_file_name("layout-restore-offer.json")).unwrap(), previous);
        assert_eq!(startup_id(&startup_layout(&path).unwrap()), previous_id);
        {
            let _install = UpdateExit::stage(&path, start + RECENT_CLOSE, false).unwrap();
            assert_eq!(fs::read(&marker).unwrap(), CLOSED);
            assert_eq!(startup_id(&startup_layout(&path).unwrap()), previous_id);
        }
        record_layout_exit(&path, start + Duration::from_secs(599)).unwrap();
        answer_offer(&path, &previous_id).unwrap();
        assert_eq!(layout_recovery_list(&path, &[]).unwrap().startup.unwrap().tab_count, 11);
    }

    #[test]
    fn update_restart_reads_the_last_tab_and_moved_window_from_either_save_location() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for blocked in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let marker = path.with_file_name("persist-run");
            assert!(!start_run_marker(&marker).unwrap());
            save_to_path(&path, &PersistentData {
                workspaces: many_ai_tabs(&[40, 4]), ..Default::default()
            }).unwrap();
            let frame = WindowFrameConfig { x: -920.0, y: 80.0, width: 880.0, height: 640.0 };
            FAIL_MIRROR_REPLACE.with(|fault| fault.set(blocked));
            let save = update_reporting_layout(path.as_path(), true, |data| {
                data.workspaces = many_ai_tabs(&[40, 5]);
                data.workspaces[1].window_group = Some(serde_json::from_value(serde_json::json!({
                    "label": "mycmux-w1", "frame": frame, "active_tab_id": "tab-1-4"
                })).unwrap());
            }, |counts| assert_eq!(counts.tabs, 45));
            FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
            assert_eq!(save.unwrap().saved_separately, blocked);
            let _install = UpdateExit::stage(&path, Instant::now(), true).unwrap();
            assert!(!start_run_marker(&marker).unwrap());
            let restored = load(path.as_path()).unwrap();
            assert_eq!(restored.layout_counts().tabs, 45);
            let child = &restored.workspaces[1];
            assert_eq!(child.panes[0].tabs.as_ref().unwrap()[4].tab_id.as_deref(), Some("tab-1-4"));
            let group = child.window_group.as_ref().unwrap();
            assert_eq!(group.active_tab_id.as_deref(), Some("tab-1-4"));
            assert_eq!(group.frame.as_ref(), Some(&frame));
        }
    }

    #[test]
    fn closing_the_last_window_ends_the_run_and_keeps_a_coordinated_quit() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("persist-run");
        close_run_marker(&marker).unwrap();
        assert!(!marker.exists());
        start_run_marker(&marker).unwrap();
        close_run_marker(&marker).unwrap();
        assert!(!start_run_marker(&marker).unwrap());
        write_run_marker(&marker, COORDINATED_QUIT).unwrap();
        close_run_marker(&marker).unwrap();
        assert_eq!(fs::read(marker).unwrap(), COORDINATED_QUIT);
    }

    fn layout_with_tab_counts(counts: &[usize]) -> Vec<WorkspaceConfig> {
        counts.iter().enumerate().map(|(workspace, count)| {
            let tabs: Vec<_> = (0..*count).map(|tab| serde_json::json!({
                "agent_id": "shell", "tab_id": format!("tab-{workspace}-{tab}"),
            })).collect();
            serde_json::from_value(serde_json::json!({
                "id": format!("workspace-{workspace}"), "name": "Workspace",
                "grid_template_id": "1x1", "created_at": 0,
                "panes": [{"agent_id": "shell", "tabs": tabs}],
            })).unwrap()
        }).collect()
    }

    fn sample_layout() -> PersistentData {
        serde_json::from_str(include_str!("../../../tests/fixtures/layout-shrink.json")).unwrap()
    }

    fn many_ai_tabs(counts: &[usize]) -> Vec<WorkspaceConfig> {
        let mut rows = layout_with_tab_counts(counts);
        for row in &mut rows {
            for tab in row.panes[0].tabs.as_mut().unwrap() {
                tab.agent_id = "codex".into();
                tab.agent_kind = Some("codex".into());
                tab.agent_session_id = tab.tab_id.clone();
                tab.session_id = tab.tab_id.clone();
            }
        }
        rows
    }

    #[test]
    fn layout_restore_turn_covers_read_through_publication_across_windows() {
        let mut turn = RestoreTurn::default();
        let now = Instant::now();
        assert!(turn.update("main", "one", false, now));
        assert!(!turn.update("main", "two", false, now));
        assert!(!turn.update("peer", "one", true, now));
        assert!(!turn.update("peer", "three", false, now));
        assert!(turn.update("main", "one", true, now));
        assert!(turn.update("peer", "three", false, now));
        let later = now + Duration::from_secs(31);
        assert!(turn.update("main", "four", false, later));
        assert!(!turn.update("peer", "three", true, later));
        assert!(!turn.update("peer", "five", false, later));
    }

    #[test]
    fn layout_offer_counts_closed_trial_places_only_when_enabled_and_still_closed() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let mut layout = PersistentData { workspaces: many_ai_tabs(&[40, 4, 1]), ..Default::default() };
        let trial = LayoutTrialTab {
            tab_id: "private".into(), order: "3".into(), workspace_id: "workspace-2".into(), pane_id: "pane".into(),
        };
        let pane = &mut layout.workspaces[2].panes[0];
        pane.pane_id = Some(trial.pane_id.clone());
        pane.tabs.as_mut().unwrap()[0].r#type = Some("launcher".into());
        let tabs = layout.workspaces[1].panes[0].tabs.as_mut().unwrap();
        tabs[0].agent_kind = Some("agy".into());
        let ids = tabs.iter().filter_map(|tab| tab.tab_id.clone()).collect();
        save_to_path(&path, &layout).unwrap();
        remember_layout_close_with_trials(&path, vec!["workspace-1".into(), "workspace-2".into()],
            LayoutCloseTabs::Window(ids), Instant::now(), vec![trial.clone()], vec![]);
        update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
        record_layout_exit(&path, Instant::now()).unwrap();
        let trials = read_layout_trials(&path);
        let list = list_with_trials(&path, &[], &trials).unwrap();
        let offer = list.startup.unwrap();
        assert_eq!(offer.tab_count, 5);
        assert!(offer.has_gemini);
        assert_eq!(offer.trial_tabs, vec![trial]);
        let rows = read_with_trials(&path, &[], &offer.id, true, &offer.trial_tabs).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[1].panes[0].tabs.as_ref().unwrap().is_empty());
        let off = layout_recovery_list(&path, &[]).unwrap();
        assert!(off.startup.is_none());
        assert_eq!(off.backups[0].tab_count, 4);
        assert!(off.backups[0].trial_tabs.is_empty());
        assert!(!fs::read_to_string(path).unwrap().contains("private"));
    }

    #[test]
    fn startup_can_restore_trial_positions_from_both_closes_only_for_the_listed_offer() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let mut rows = many_ai_tabs(&[15, 2, 2]);
        for row in &mut rows[1..] { row.panes[0].pane_id = Some(format!("pane-{}", row.id)); }
        save_to_path(&path, &PersistentData { workspaces: rows, ..Default::default() }).unwrap();
        let mut expected = Vec::new();
        for i in 1..=2 {
            let trial = LayoutTrialTab {
                tab_id: format!("private-{i}"), order: i.to_string(),
                workspace_id: format!("workspace-{i}"), pane_id: format!("pane-workspace-{i}"),
            };
            let ids = (0..2).map(|t| format!("tab-{i}-{t}")).collect();
            remember_layout_close_with_trials(&path, vec![trial.workspace_id.clone()],
                LayoutCloseTabs::Workspace(ids), Instant::now(), vec![trial.clone()], vec![]);
            update(path.as_path(), |data| { data.workspaces.remove(1); }).unwrap();
            expected.push(trial);
        }
        record_layout_exit(&path, Instant::now()).unwrap();
        let offer = list_with_trials(&path, &[], &read_layout_trials(&path)).unwrap().startup.unwrap();
        assert_eq!(offer.tab_count, 6);
        assert_eq!(offer.trial_tabs, expected);
        assert_eq!(saved_trial_positions(&path, &offer.id).unwrap(), expected);
        assert!(saved_trial_positions(&path, &format!("{}.other", offer.id)).is_err());
        assert!(layout_recovery_list(&path, &[]).unwrap().startup.is_none());
    }

    #[test]
    fn layout_summary_ignores_a_launcher_and_reports_only_missing_gemini_tabs() {
        let mut rows = many_ai_tabs(&[2]);
        let tabs = rows[0].panes[0].tabs.as_mut().unwrap();
        tabs[0].agent_kind = None;
        tabs[0].agent_id = "shell-starter".into();
        tabs[0].last_process = Some("agy".into());
        tabs[1].r#type = Some("launcher".into());
        let filtered = missing_workspaces(rows, &mut OpenLayoutTabs::default(), None, &[]);
        let summary = backup_summary(BackupStamp::default(), &filtered, &[], false);
        assert_eq!(summary.tab_count, 1);
        assert!(summary.has_gemini);
    }

    #[test]
    fn a_closed_main_window_offers_only_its_missing_conversations_even_after_a_late_restart() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let path = path.as_path();
        let layout = sample_layout();
        assert_eq!(layout.layout_counts(), LayoutCounts { tabs: 32, workspaces: 8 });
        save_to_path(path, &layout).unwrap();
        let closed = Instant::now();
        remember_layout_close(path, layout.workspaces[..7].iter().map(|ws| ws.id.clone()).collect(),
            LayoutCloseTabs::Window((1..=29).map(|n| format!("tab-{n}")).collect()), closed);
        update(path, |data| data.workspaces = data.workspaces.split_off(7)).unwrap();
        record_layout_exit(path, closed + Duration::from_secs(599)).unwrap();
        for minutes in [1, 30] {
            let previous = SystemTime::now() - Duration::from_secs(60 * minutes);
            File::options().write(true).open(path).unwrap().set_modified(previous).unwrap();
            let list = layout_recovery_list(path, &[]).unwrap();
            let startup = list.startup.unwrap();
            assert_eq!(startup.tab_count, 24);
            assert_eq!(startup.workspace_names.len(), 7);
            assert_eq!(list.backups.len(), 1);
            assert_eq!(list.backups[0].id, startup.id);
            let rows = read_recovery_rows(path, &[], &startup.id, true).unwrap();
            let tabs: Vec<_> = rows.iter().flat_map(|ws| &ws.panes)
                .flat_map(|pane| pane.tabs.iter().flatten()).collect();
            assert_eq!(tabs.len(), 29);
            assert_eq!(tabs.iter().filter(|tab| ai_kind(tab).is_some()).count(), 24);
            assert_eq!(rows[0].split_columns, layout.workspaces[0].split_columns);
        }
    }

    #[test]
    fn individual_tabs_and_sweeps_never_request_a_layout_prompt_even_when_the_workspace_empties() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for sweep in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            save_to_path(&path, &PersistentData {
                workspaces: many_ai_tabs(&[20, 1]), ..Default::default()
            }).unwrap();
            if !sweep {
                for left in (1..20).rev() {
                    update(path.as_path(), |d| d.workspaces[0].panes[0].tabs.as_mut().unwrap().truncate(left)).unwrap();
                }
            }
            update(path.as_path(), |d| { d.workspaces.remove(0); }).unwrap();
            record_layout_exit(&path, Instant::now()).unwrap();
            let list = layout_recovery_list(&path, &[]).unwrap();
            assert!(list.startup.is_none());
            assert_eq!(list.backups.len(), usize::from(sweep));
        }
    }

    #[test]
    fn startup_counts_only_ai_but_restores_the_web_column() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for count in [4, 5] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let mut rows = many_ai_tabs(&[40, count, 1]);
            let mut web = rows.pop().unwrap().panes.remove(0);
            let tab = &mut web.tabs.as_mut().unwrap()[0];
            tab.r#type = Some("web".into());
            tab.preset_id = Some("sample".into());
            rows[1].panes.push(web);
            rows[1].split_columns = Some(vec![vec![0], vec![1]]);
            rows[1].column_widths = Some(vec![0.6, 0.4]);
            let ids = rows[1].panes.iter().flat_map(|p| p.tabs.iter().flatten())
                .filter_map(|t| t.tab_id.clone()).collect();
            save_to_path(&path, &PersistentData { workspaces: rows, ..Default::default() }).unwrap();
            remember_layout_close(&path, vec!["workspace-1".into()], LayoutCloseTabs::Window(ids), Instant::now());
            update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
            record_layout_exit(&path, Instant::now()).unwrap();
            let offer = layout_recovery_list(&path, &[]).unwrap().startup;
            assert_eq!(offer.as_ref().map(|item| item.tab_count), (count == 5).then_some(5));
            if let Some(offer) = offer {
                let restored = read_recovery_rows(&path, &[], &offer.id, true).unwrap();
                assert_eq!(restored.len(), 1);
                assert_eq!(restored[0].column_widths, Some(vec![0.6, 0.4]));
                assert_eq!(restored[0].split_columns, Some(vec![vec![0], vec![1]]));
                let right = restored[0].panes[1].tabs.as_ref().unwrap();
                assert_eq!(right.len(), 1);
                assert_eq!(right[0].preset_id.as_deref(), Some("sample"));
            }
        }
    }

    #[test]
    fn closing_before_autosave_archives_the_fifth_tab_without_reopening_it() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for saved in [vec![40, 4], vec![40]] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            save_to_path(&path, &PersistentData { workspaces: many_ai_tabs(&saved), ..Default::default() }).unwrap();
            let mut row = many_ai_tabs(&[40, 5]).pop().unwrap();
            row.name = "At close".into();
            let ids = row.panes[0].tabs.as_ref().unwrap().iter().filter_map(|tab| tab.session_id.clone()).collect();
            let at = Instant::now();
            remember_layout_close_with_trials(&path, vec![row.id.clone()], LayoutCloseTabs::Workspace(ids),
                at, vec![], vec![row]);
            update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
            assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 40);
            record_layout_exit(&path, at + Duration::from_secs(599)).unwrap();
            let list = layout_recovery_list(&path, &[]).unwrap();
            let offer = list.startup.unwrap();
            assert_eq!(offer.tab_count, 5);
            assert_eq!(list.backups[0].tab_count, 5);
            let rows = read_recovery_rows(&path, &[], &offer.id, true).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].name, "At close");
            let tabs = rows[0].panes[0].tabs.as_ref().unwrap();
            assert_eq!(tabs[4].agent_session_id.as_deref(), Some("tab-1-4"));
        }
    }

    #[test]
    fn a_small_window_or_workspace_uses_the_five_ai_tab_and_ten_minute_boundaries() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for (window, count, elapsed, prompt) in [
            (true, 5, 599, true), (false, 5, 599, true), (true, 4, 1, false),
            (true, 5, 600, false), (false, 5, 601, false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let before = PersistentData {
                workspaces: many_ai_tabs(&[40, 5]), ..Default::default()
            };
            save_to_path(&path, &before).unwrap();
            let tabs = before.workspaces[1].panes[0].tabs.as_ref().unwrap();
            let sessions = if window {
                LayoutCloseTabs::Window(tabs.iter().filter_map(|t| t.tab_id.clone()).collect())
            } else {
                LayoutCloseTabs::Workspace(tabs.iter().take(count).filter_map(|t| t.session_id.clone()).collect())
            };
            let closed = Instant::now();
            if window && count < 5 {
                update(path.as_path(), |data| data.workspaces[1].panes[0].tabs.as_mut().unwrap()[4].r#type = Some("launcher".into())).unwrap();
            }
            remember_layout_close(&path, vec!["workspace-1".into()], sessions, closed);
            update(path.as_path(), |d| d.workspaces.truncate(1)).unwrap();
            for n in 0..25 {
                update(path.as_path(), |d| d.workspaces[0].name = format!("Edit {n}")).unwrap();
            }
            record_layout_exit(&path, closed + Duration::from_secs(elapsed)).unwrap();
            let list = layout_recovery_list(&path, &[]).unwrap();
            assert_eq!(list.startup.as_ref().map(|row| row.tab_count), prompt.then_some(5));
            assert_eq!(list.backups.len(), 1);
            assert_eq!(list.backups[0].tab_count, count);
        }
    }

    #[test]
    fn consecutive_closes_offer_both_windows_or_two_small_workspaces_even_after_a_failed_save() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for (window, first, second) in [(true, 24, 6), (false, 3, 3)] {
            for blocked in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let path = dir.path().join("data.json");
                let path = path.as_path();
                let layout = PersistentData { workspaces: many_ai_tabs(&[15, first, second]), ..Default::default() };
                save_to_path(path, &layout).unwrap();
                let start = Instant::now();
                for i in 1..=2 {
                    let row = &layout.workspaces[i];
                    let tabs = row.panes[0].tabs.as_ref().unwrap();
                    let close = if window {
                        LayoutCloseTabs::Window(tabs.iter().filter_map(|tab| tab.tab_id.clone()).collect())
                    } else {
                        LayoutCloseTabs::Workspace(tabs.iter().filter_map(|tab| tab.session_id.clone()).collect())
                    };
                    remember_layout_close(path, vec![row.id.clone()], close, start + Duration::from_secs(i as u64));
                    let fail = blocked && i == 1;
                    FAIL_MIRROR_REPLACE.with(|fault| fault.set(fail));
                    let saved = update(path, |data| data.workspaces.retain(|ws|
                        ws.id == "workspace-0" || (i == 1 && ws.id == "workspace-2")));
                    FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
                    assert_eq!(saved.is_err(), fail);
                }
                record_layout_exit(path, start + Duration::from_secs(600)).unwrap();
                let offer = layout_recovery_list(path, &[]).unwrap().startup.unwrap();
                assert_eq!(offer.tab_count, first + second);
                let rows = read_recovery_rows(path, &[], &offer.id, true).unwrap();
                assert_eq!(rows.len(), 2);
                for row in &layout.workspaces[1..] {
                    let found = rows.iter().find(|ws| ws.id == row.id).unwrap();
                    assert_eq!(found.panes[0].tabs.as_ref().unwrap().len(), row.panes[0].tabs.as_ref().unwrap().len());
                }
                let live = &layout.workspaces[1..2];
                let remaining = layout_recovery_list(path, live).unwrap().startup;
                assert_eq!(remaining.map(|row| row.tab_count), (second >= 5).then_some(second));
                assert_eq!(read_recovery_rows(path, live, &offer.id, true).unwrap().len(), 1);
                assert!(read_recovery_rows(path, &[], "different", true).is_err());
            }
        }
    }

    #[test]
    fn small_closes_survive_rotation_before_exit_and_until_the_same_offer_is_answered() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for window in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let path = path.as_path();
            let counts: &[usize] = if window { &[40, 1, 1, 1, 1, 1] } else { &[40, 3, 3] };
            let mut rows = many_ai_tabs(counts);
            if window {
                for row in &mut rows[1..] { row.detached = Some(true); }
            }
            save_to_path(path, &PersistentData { workspaces: rows, ..Default::default() }).unwrap();
            let closed = Instant::now();
            // Keep all the generations in one hourly bucket. The close deadline
            // uses a monotonic clock, independent of these simulated file dates.
            let mut now = UNIX_EPOCH + Duration::from_secs(32 * 86400);
            for (i, count) in counts.iter().enumerate().skip(1) {
                let ids = (0..*count).map(|n| format!("tab-{i}-{n}")).collect();
                let tabs = if window { LayoutCloseTabs::Window(ids) } else { LayoutCloseTabs::Workspace(ids) };
                remember_layout_close(path, vec![format!("workspace-{i}")], tabs, closed);
                now += Duration::from_secs(1);
                update_while_locked(path, now, |data| { data.workspaces.remove(1); }).unwrap();
            }
            let expected = offered_backup_ids(path).unwrap();
            assert_eq!(expected.len(), counts.len() - 1);
            assert_eq!(shrink_candidates(path).unwrap().count(), 0);
            for n in 1..=25 {
                now += Duration::from_secs(if window { 1 } else { 61 });
                update_while_locked(path, now, |data| {
                    if window {
                        let _ = data.workspaces[0].panes[0].tabs.as_mut().unwrap().pop();
                    } else {
                        data.workspaces[0].name = format!("Before exit {n}");
                    }
                }).unwrap();
            }
            assert_eq!(layout_backups(path).len(), MIN_RECENT_GENERATIONS + expected.len());
            record_layout_exit(path, closed + Duration::from_secs(100)).unwrap();
            let id = startup_id(&startup_layout(path).unwrap());
            let check = || {
                let list = layout_recovery_list(path, &[]).unwrap();
                assert!(list.backups.is_empty());
                let offer = list.startup.unwrap();
                assert_eq!(offer.id, id);
                assert_eq!(offer.tab_count, counts[1..].iter().sum::<usize>());
                let restored = read_recovery_rows(path, &[], &id, true).unwrap();
                assert_eq!(restored.len(), counts.len() - 1);
                for (row, count) in restored.iter().zip(&counts[1..]) {
                    assert_eq!(row.panes[0].tabs.as_ref().unwrap().len(), *count);
                }
            };
            check();
            for n in 1..=25 {
                now += Duration::from_secs(61);
                update_while_locked(path, now, |data| data.workspaces[0].name = format!("After restart {n}")).unwrap();
            }
            check();
            record_layout_exit(path, closed + Duration::from_secs(3600)).unwrap();
            answer_offer(path, "old-answer").unwrap();
            check();
            answer_offer(path, &id).unwrap();
            assert!(layout_recovery_list(path, &[]).unwrap().startup.is_none());
            prune_layout_backups(path, now);
            assert_eq!(layout_backups(path).len(), MIN_RECENT_GENERATIONS);
            assert!(recovery_backup_candidates(path).unwrap().iter()
                .all(|(stamp, _)| !expected.contains(&recovery_id(*stamp))));
        }
    }

    #[test]
    fn an_offer_can_keep_pre_replace_copies_when_the_generation_archive_was_unavailable() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData { workspaces: many_ai_tabs(&[40, 3, 3]), ..Default::default() }).unwrap();
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(Some(path.clone())));
        for i in 1..=2 {
            let ids = (0..3).map(|n| format!("tab-{i}-{n}")).collect();
            remember_layout_close(&path, vec![format!("workspace-{i}")], LayoutCloseTabs::Workspace(ids), Instant::now());
            update(path.as_path(), |data| { data.workspaces.remove(1); }).unwrap();
        }
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(None));
        record_layout_exit(&path, Instant::now()).unwrap();
        // Make the offer temporarily unreadable, not absent. The next save
        // cannot tell which pre-replace copies can safely rotate.
        let manifest = path.with_file_name("layout-restore-offer.json");
        let held = dir.path().join("held");
        fs::rename(&manifest, &held).unwrap();
        fs::create_dir(&manifest).unwrap();
        update(path.as_path(), |data| data.workspaces[0].name = "While unavailable".into()).unwrap();
        fs::rename(&manifest, dir.path().join("empty")).unwrap();
        fs::rename(&held, &manifest).unwrap();
        update(path.as_path(), |data| data.workspaces[0].name = "After restart".into()).unwrap();
        let offer = layout_recovery_list(&path, &[]).unwrap().startup.unwrap();
        assert_eq!(offer.tab_count, 6);
        assert_eq!(read_recovery_rows(&path, &[], &offer.id, true).unwrap().len(), 2);
        answer_offer(&path, &offer.id).unwrap();
        update(path.as_path(), |_| {}).unwrap();
        assert_eq!(pre_replace_backups(&path).len(), 1);
    }

    #[test]
    fn missing_or_corrupt_member_fails_the_whole_offer_without_hiding_other_backups() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData { workspaces: many_ai_tabs(&[15, 6, 6]), ..Default::default() }).unwrap();
        for i in 1..=2 {
            let ids = (0..6).map(|n| format!("tab-{i}-{n}")).collect();
            remember_layout_close(&path, vec![format!("workspace-{i}")], LayoutCloseTabs::Window(ids), Instant::now());
            update(path.as_path(), |data| { data.workspaces.remove(1); }).unwrap();
        }
        record_layout_exit(&path, Instant::now()).unwrap();
        let offer = layout_recovery_list(&path, &[]).unwrap().startup.unwrap();
        assert_eq!(offer.tab_count, 12);
        let (_, file) = shrink_candidates(&path).unwrap().next().unwrap();
        let bytes = fs::read(&file).unwrap();
        fs::rename(&file, dir.path().join("unavailable")).unwrap();
        for corrupt in [false, true] {
            if corrupt { fs::write(&file, b"{broken").unwrap(); }
            assert!(read_recovery_rows(&path, &[], &offer.id, true).is_err());
            let list = layout_recovery_list(&path, &[]).unwrap();
            assert!(list.startup.is_none());
            assert_eq!(list.backups.len(), 1);
            assert_eq!(serde_json::to_value(&list).unwrap()["startupUnavailable"], offer.id);
        }
        fs::write(&file, bytes).unwrap();
        assert_eq!(read_recovery_rows(&path, &[], &offer.id, true).unwrap().len(), 2);
    }

    #[test]
    fn a_shared_backup_counts_only_closes_younger_than_ten_minutes_and_distinct_conversations() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let mut rows = many_ai_tabs(&[15, 24, 3, 3]);
        rows[3].panes[0].tabs.as_mut().unwrap()[0].agent_session_id = Some("tab-2-1".into());
        save_to_path(&path, &PersistentData { workspaces: rows, ..Default::default() }).unwrap();
        let at = Instant::now();
        for (i, count) in [(1, 24), (2, 3), (3, 3)] {
            let ids = (0..count).map(|t| format!("tab-{i}-{t}")).collect();
            remember_layout_close(&path, vec![format!("workspace-{i}")], LayoutCloseTabs::Window(ids),
                at + Duration::from_secs(i - 1));
        }
        update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
        record_layout_exit(&path, at + RECENT_CLOSE).unwrap();
        let offer = layout_recovery_list(&path, &[]).unwrap().startup.unwrap();
        assert_eq!(offer.tab_count, 5);
        let rows = read_recovery_rows(&path, &[], &offer.id, true).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|ws| ws.id != "workspace-1"));
    }

    #[test]
    fn single_tab_tearouts_do_not_push_the_large_window_out_of_settings() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let mut rows = many_ai_tabs(&[16, 24, 1, 1, 1, 1, 1]);
        for row in &mut rows[2..] { row.detached = Some(true); }
        save_to_path(&path, &PersistentData { workspaces: rows, ..Default::default() }).unwrap();
        let at = Instant::now();
        let mut original = None;
        for i in 1..=6 {
            let count = if i == 1 { 24 } else { 1 };
            let ids = (0..count).map(|t| format!("tab-{i}-{t}")).collect();
            remember_layout_close(&path, vec![format!("workspace-{i}")], LayoutCloseTabs::Window(ids),
                at + Duration::from_secs(i - 1));
            update(path.as_path(), |data| { data.workspaces.remove(1); }).unwrap();
            let list = layout_recovery_list(&path, &[]).unwrap();
            assert_eq!(list.backups.len(), 1);
            assert_eq!(&list.backups[0].id, original.get_or_insert_with(|| list.backups[0].id.clone()));
        }
        assert_eq!(shrink_candidates(&path).unwrap().count(), 1);
        record_layout_exit(&path, at + RECENT_CLOSE).unwrap();
        let offer = layout_recovery_list(&path, &[]).unwrap().startup.unwrap();
        assert_eq!(offer.tab_count, 5);
        assert_eq!(read_recovery_rows(&path, &[], &offer.id, true).unwrap().len(), 5);
    }

    #[test]
    fn closing_a_workspace_does_not_count_individual_tabs_removed_before_the_same_save() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData {
            workspaces: many_ai_tabs(&[1, 8]), ..Default::default()
        }).unwrap();
        let sessions = (0..4).map(|i| format!("tab-1-{i}")).collect();
        remember_layout_close(&path, vec!["workspace-1".into()], LayoutCloseTabs::Workspace(sessions), Instant::now());
        update(path.as_path(), |d| d.workspaces.truncate(1)).unwrap();
        record_layout_exit(&path, Instant::now()).unwrap();
        assert!(layout_recovery_list(&path, &[]).unwrap().startup.is_none());
    }

    #[test]
    fn a_cancelled_or_partly_swept_window_never_counts_its_old_tab_total() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for cancelled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            save_to_path(&path, &PersistentData {
                workspaces: many_ai_tabs(&[40, 8]), ..Default::default()
            }).unwrap();
            let remaining = if cancelled { 8 } else { 4 };
            let ids = (0..remaining).map(|i| format!("tab-1-{i}")).collect();
            remember_layout_close(&path, vec!["workspace-1".into()], LayoutCloseTabs::Window(ids), Instant::now());
            if cancelled {
                remember_layout_close(&path, vec!["workspace-1".into()], LayoutCloseTabs::Window(HashSet::new()), Instant::now());
            }
            update(path.as_path(), |data| data.workspaces.truncate(1)).unwrap();
            record_layout_exit(&path, Instant::now()).unwrap();
            let list = layout_recovery_list(&path, &[]).unwrap();
            assert!(list.startup.is_none());
            assert_eq!(list.backups.len(), usize::from(!cancelled));
        }
    }

    #[test]
    fn old_shrink_backups_survive_normal_generations_and_ignore_open_tabs_and_conversations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let backups = dir.path().join("data-backups");
        fs::create_dir(&backups).unwrap();
        let bytes = include_bytes!("../../../tests/fixtures/layout-shrink.json");
        fs::write(backups.join("shrink-1000000000-2-1.json"), bytes).unwrap();
        for order in 2..=30 {
            fs::write(backups.join(format!("data-{order}000000000-2-{order}.json")), bytes).unwrap();
        }
        fs::write(backups.join("shrink-31000000000-2-31.json"), b"{").unwrap();
        fs::write(backups.join("shrink-32000000000-2-32.json"), br#"{"schema_version":88}"#).unwrap();
        let mut layout = sample_layout();
        let mut open = layout.workspaces.remove(0);
        let mut live = open.panes.remove(0);
        live.tabs.as_mut().unwrap()[0].tab_id = Some("new-id".into());
        open.panes = vec![live];
        let disk = PersistentData { workspaces: vec![layout.workspaces.pop().unwrap()], ..Default::default() };
        fs::write(&path, serde_json::to_vec(&disk).unwrap()).unwrap();
        let list = layout_recovery_list(&path, std::slice::from_ref(&open)).unwrap();
        assert_eq!(list.backups.len(), 1);
        assert_eq!(list.backups[0].tab_count, 23);
        assert_eq!(list.backups[0].timestamp_ms, 1000);
        assert!(list.startup.is_none());
        assert!(read_recovery_rows(&path, &[], "../data.json", false).is_err());
        let restored = read_recovery_rows(&path, &[open], &list.backups[0].id, false).unwrap();
        assert_eq!(restored.len(), 7);
        assert!(restored[0].panes[0].tabs.as_ref().unwrap().is_empty());
    }

    #[test]
    fn recovery_list_has_only_the_five_latest_distinct_readable_shrinks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let backups = dir.path().join("data-backups");
        fs::create_dir(&backups).unwrap();
        for n in 1..=8 {
            let count = n.min(7);
            let mut data = PersistentData { workspaces: many_ai_tabs(&[count]), ..Default::default() };
            data.workspaces[0].name = format!("Layout {n}");
            fs::write(backups.join(format!("shrink-{n}000000000-2-{n}.json")), serde_json::to_vec(&data).unwrap()).unwrap();
        }
        fs::write(backups.join(format!("shrink-{}-2-9.json", u128::MAX)),
            include_bytes!("../../../tests/fixtures/layout-shrink.json")).unwrap();
        fs::write(&path, serde_json::to_vec(&PersistentData::default()).unwrap()).unwrap();
        let list = layout_recovery_list(&path, &[]).unwrap();
        assert_eq!(list.backups.iter().map(|row| row.tab_count).collect::<Vec<_>>(), [7, 6, 5, 4, 3]);
        assert_eq!(list.backups[0].workspace_names, ["Layout 8"]);
        assert_eq!(list.backups[0].timestamp_ms, 8000);
    }

    #[test]
    fn layout_io_retries_only_transient_windows_errors_through_two_seconds() {
        let mut waits = Vec::new();
        let mut errors = [5, 32, 33, 5, 32, 33].into_iter();
        retry_layout_io(
            || errors.next().map_or(Ok(()), |code| Err(std::io::Error::from_raw_os_error(code))),
            true, None, |wait| waits.push(wait.as_millis()),
        ).unwrap();
        assert_eq!(waits, [10, 20, 40, 80, 100, 100]);
        for replacing in [false, true] {
            let mut elapsed = Duration::ZERO;
            let mut calls = 0;
            retry_layout_io(|| {
                calls += 1;
                if calls <= 15 { Err(std::io::Error::from_raw_os_error(32)) } else { Ok(()) }
            }, replacing, None, |wait| elapsed += wait).unwrap();
            assert_eq!(elapsed, Duration::from_millis(2150));
        }
        for (code, attempts) in [(5, 16), (32, 16), (33, 16), (2, 1), (112, 1)] {
            let mut calls = 0;
            let error = retry_layout_io::<()>(|| {
                calls += 1;
                Err(std::io::Error::from_raw_os_error(code))
            }, true, None, |_| {}).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(code));
            assert_eq!(calls, attempts);
        }
    }

    #[test]
    fn quit_shortens_a_blocked_autosave_and_leaves_time_for_the_separate_layout() {
        for (final_save, interrupt, expected) in [(false, false, 2150), (false, true, 550), (true, false, 350)] {
            let quitting = std::cell::Cell::new(false);
            let mut elapsed = Duration::ZERO;
            let error = retry_layout_io::<()>(
                || Err(std::io::Error::from_raw_os_error(5)),
                true, Some(&|| final_save || quitting.get()),
                |wait| {
                    elapsed += wait;
                    // Quit reaches the autosave during its first long retry.
                    if interrupt && wait == Duration::from_millis(200) { quitting.set(true); }
                },
            ).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(5));
            assert_eq!(elapsed, Duration::from_millis(expected));
        }
    }

    #[test]
    fn layout_reads_retry_share_and_lock_violations_but_not_access_denied() {
        let mut errors = [32, 33].into_iter();
        let mut waits = Vec::new();
        let contents = retry_layout_io(
            || errors.next().map_or(Ok(b"layout"), |code| Err(std::io::Error::from_raw_os_error(code))),
            false, None, |wait| waits.push(wait.as_millis()),
        ).unwrap();
        assert_eq!(contents, b"layout");
        assert_eq!(waits, [10, 20]);
        let error = retry_layout_io::<()>(|| Err(std::io::Error::from_raw_os_error(5)),
            false, None, |_| panic!("read permission was denied")).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(5));
    }

    #[cfg(windows)]
    #[test]
    fn layout_reader_holds_the_file_for_200_ms() {
        use std::os::windows::fs::OpenOptionsExt;
        let Ok(mode) = std::env::var("MYCMUX_TEST_LAYOUT_READER") else { return; };
        let share = if mode == "exclusive" { 0 } else { 0x1 | 0x2 };
        let _reader = fs::OpenOptions::new().read(true).share_mode(share).open("data.json").unwrap();
        fs::write("reader-ready", []).unwrap();
        std::thread::sleep(Duration::from_millis(200));
    }

    #[cfg(windows)]
    #[test]
    fn a_single_save_outlasts_a_short_read_by_another_process() {
        save_during_short_read("shared");
    }

    #[cfg(windows)]
    #[test]
    fn a_single_save_outlasts_a_short_exclusive_read_by_another_process() {
        save_during_short_read("exclusive");
    }

    #[cfg(windows)]
    fn save_during_short_read(mode: &str) {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let mut reader = std::process::Command::new(std::env::current_exe().unwrap())
            .current_dir(dir.path()).env("MYCMUX_TEST_LAYOUT_READER", mode)
            .arg("layout_reader_holds_the_file_for_200_ms")
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !dir.path().join("reader-ready").exists() {
            assert!(Instant::now() < deadline && reader.try_wait().unwrap().is_none());
            std::thread::sleep(Duration::from_millis(2));
        }
        update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[40, 5])).unwrap();
        assert!(reader.wait().unwrap().success());
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 45);
        assert_eq!(pre_replace_backups(&path).len(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_single_save_outlasts_an_exclusive_read_started_after_preflight() {
        use std::os::windows::fs::OpenOptionsExt;
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let original = fs::read(&path).unwrap();
        let mut holder = None;
        update(path.as_path(), |data| {
            let reader = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
            holder = Some(std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                drop(reader);
            }));
            data.workspaces = layout_with_tab_counts(&[5]);
        }).unwrap();
        holder.unwrap().join().unwrap();
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 5);
        let copies = pre_replace_backups(&path);
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(&copies[0]).unwrap(), original);
    }

    #[cfg(windows)]
    #[test]
    fn a_persistent_windows_share_lock_preserves_the_primary_and_recovers_both_windows() {
        use std::os::windows::fs::OpenOptionsExt;
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData {
            workspaces: many_ai_tabs(&[1, 1]), ..Default::default()
        }).unwrap();
        let original = fs::read(&path).unwrap();
        let reader = fs::OpenOptions::new().read(true).share_mode(0x1 | 0x2).open(&path).unwrap();
        let change = |data: &mut PersistentData| { data.workspaces = many_ai_tabs(&[40, 5]); };
        assert!(update_reporting_layout(path.as_path(), false, change, |_| {}).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        let start = Instant::now();
        update_reporting_layout(path.as_path(), true, change, |_| {}).unwrap();
        assert!(start.elapsed() < Duration::from_millis(2150), "final save used the full autosave retry budget");
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(quit_layout_path(&path).is_file());
        assert_eq!(pre_replace_backups(&path).len(), 1);
        drop(reader);
        assert_eq!(load(path.as_path()).unwrap().layout_counts(), LayoutCounts { tabs: 45, workspaces: 2 });
        assert!(!quit_layout_path(&path).exists());
    }

    #[test]
    fn a_retry_reuses_the_shrink_archive_even_if_the_pre_replace_copy_was_interrupted() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData {
            workspaces: many_ai_tabs(&[29, 3]), ..Default::default()
        }).unwrap();
        let archived = archive_layout(&path, BackupKind::Shrink, SystemTime::now()).unwrap();
        assert!(pre_replace_backups(&path).is_empty());
        update(path.as_path(), |data| { data.workspaces.remove(0); }).unwrap();
        let copies: Vec<_> = layout_backups(&path).into_iter().filter(|b| b.kind == BackupKind::Shrink)
            .map(|b| b.path).collect();
        assert_eq!(copies, [archived]);
    }

    #[test]
    fn repeated_replace_failures_preserve_the_live_bytes_and_one_copy_of_each_kind() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let previous = archive_layout(&path, BackupKind::Shrink, SystemTime::now()).unwrap();
        update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[29, 3])).unwrap();
        let original = fs::read(&path).unwrap();
        let reduce = |data: &mut PersistentData| { data.workspaces.remove(0); };
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(true));
        for _ in 0..40 {
            assert!(update(path.as_path(), reduce).is_err());
            assert_eq!(fs::read(&path).unwrap(), original);
        }
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
        let count = |kind| layout_backups(&path).iter()
            .filter(|b| b.kind == kind && fs::read(&b.path).unwrap() == original).count();
        assert_eq!((count(BackupKind::Shrink), count(BackupKind::Generation)), (1, 1));
        assert_eq!(pre_replace_backups(&path).iter().filter(|p| fs::read(p).unwrap() == original).count(), 1);
        assert!(!fs::read_dir(dir.path()).unwrap().flatten()
            .any(|entry| entry.file_name().to_string_lossy().starts_with("data.json.tmp-")));
        update(path.as_path(), reduce).unwrap();
        assert_eq!((count(BackupKind::Shrink), count(BackupKind::Generation)), (1, 1));
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 3);
        assert!(previous.is_file());
    }

    #[test]
    fn quit_keeps_the_latest_layout_of_both_windows_until_the_primary_is_writable() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let path = path.as_path();
        save_to_path(path, &PersistentData {
            workspaces: layout_with_tab_counts(&[1, 1]), ..Default::default()
        }).unwrap();
        let original = fs::read(path).unwrap();
        let latest = |data: &mut PersistentData| {
            data.workspaces = layout_with_tab_counts(&[40, 5]);
            data.workspaces[1].window_group = Some(serde_json::from_value(serde_json::json!({
                "label": "mycmux-w1"
            })).unwrap());
            data.active_tab_id = Some("tab-0-39".into());
        };
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(true));
        assert!(update_reporting_layout(path, false, latest, |_| {}).is_err());
        assert!(!quit_layout_path(path).exists());
        assert_eq!(load_from_path(path).unwrap().layout_counts().tabs, 2);
        update_reporting_layout(path, true, latest, |counts| assert_eq!(counts.tabs, 45)).unwrap();
        assert_eq!(fs::read(path).unwrap(), original);
        assert!(scan_recovery_backups(path).unwrap().contains(&quit_layout_path(path)));
        let copy = fs::read(quit_layout_path(path)).unwrap();
        assert_eq!(parse_layout_bytes(&copy).unwrap().data.unwrap().layout_counts().tabs, 45);
        let pending = load(path).unwrap();
        assert_eq!(pending.layout_counts().tabs, 45);
        assert_eq!(pending.workspaces[1].window_group.as_ref().unwrap().label, "mycmux-w1");
        assert_eq!(pending.active_tab_id.as_deref(), Some("tab-0-39"));
        assert_eq!(fs::read(path).unwrap(), original);
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
        assert_eq!(load(path).unwrap().layout_counts().tabs, 45);
        assert!(!quit_layout_path(path).exists());
        assert_eq!(parse_layout_bytes(&fs::read(path).unwrap()).unwrap().data.unwrap().layout_counts().tabs, 45);
        update(path, |data| data.workspaces = layout_with_tab_counts(&[7])).unwrap();
        assert_eq!(load(path).unwrap().layout_counts().tabs, 7);
    }

    #[test]
    fn a_quit_copy_cannot_mask_a_new_primary_or_an_unsupported_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        save_quit_layout(&path, &PersistentData {
            workspaces: layout_with_tab_counts(&[40, 5]), ..Default::default()
        }).unwrap();
        fs::write(&path, serde_json::to_vec(&PersistentData {
            workspaces: layout_with_tab_counts(&[3]), ..Default::default()
        }).unwrap()).unwrap();
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 3);
        fs::write(&path, br#"{"schema_version":999}"#).unwrap();
        assert!(!load_envelope_from_path(&path).unwrap().supported);
    }

    #[test]
    fn a_failed_quit_copy_never_acknowledges_the_save() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let original = fs::read(&path).unwrap();
        fs::create_dir(quit_layout_path(&path)).unwrap();
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(true));
        let result = update_reporting_layout(path.as_path(), true, |data| {
            data.workspaces = layout_with_tab_counts(&[40, 5]);
        }, |_| panic!("quit must not acknowledge a failed write"));
        FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn shutdown_waits_for_the_short_rename_retry_and_keeps_the_other_window() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData {
            workspaces: layout_with_tab_counts(&[40]), ..Default::default()
        }).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let owner = std::thread::spawn(move || {
            let _guard = save_lock().lock().unwrap();
            tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(350));
        });
        rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let deadline = Instant::now() + Duration::from_millis(2500);
        update_for_shutdown(path.as_path(), deadline, |data| {
            data.workspaces.push(layout_with_tab_counts(&[40, 5]).pop().unwrap());
            true
        }).unwrap();
        owner.join().unwrap();
        assert!(Instant::now() < deadline);
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 45);
    }

    #[tokio::test]
    async fn a_separate_quit_copy_is_durable_but_only_a_primary_save_reports_recovery() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let path = path.as_path();
        let log = dir.path().join("diag.log");
        let latest = |data: &mut PersistentData| data.workspaces = layout_with_tab_counts(&[40, 5]);
        update_reporting_layout(path, false, |_| {}, |_| {}).unwrap();
        crate::diag::with_test_dir(dir.path().to_owned(), async {
            FAIL_MIRROR_REPLACE.with(|fault| fault.set(true));
            let blocked = update_reporting_layout(path, false, latest, |_| {});
            let copy = update_reporting_layout(path, true, latest, |_| {});
            FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
            assert!(blocked.is_err());
            assert_eq!(serde_json::to_value(copy.unwrap()).unwrap(), serde_json::json!({"savedSeparately": true}));
            assert!(quit_layout_path(path).exists());
            assert!(!fs::read_to_string(&log).unwrap().contains("layout save recovered"));

            let primary = update_reporting_layout(path, false, latest, |_| {}).unwrap();
            assert_eq!(serde_json::to_value(primary).unwrap(), serde_json::json!({"savedSeparately": false}));
            assert!(!quit_layout_path(path).exists());
            assert_eq!(load_from_path(path).unwrap().layout_counts().tabs, 45);
            let saved = fs::read_to_string(&log).unwrap();
            assert_eq!(saved.matches("layout save recovered").count(), 1);
            assert!(saved.contains("layout save recovered failures=2 elapsed_seconds="));
        }).await;
    }

    #[test]
    fn save_recovery_reports_only_the_completed_streak() {
        let mut streak = SaveFailures::default();
        let start = Instant::now();
        assert_eq!(streak.observe(true, start), None);
        for elapsed in [0, 5, 35, 65] {
            assert_eq!(streak.observe(false, start + Duration::from_secs(elapsed)), None);
        }
        assert_eq!(streak.observe(true, start + Duration::from_secs(95)), Some((4, 95)));
        assert_eq!(streak.observe(true, start + Duration::from_secs(125)), None);
    }

    #[test]
    fn shrink_save_preserves_the_previous_bytes_and_continues_saving() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        for (before, after, expected_backups) in [
            (&[5][..], &[2][..], 1),
            (&[1, 1, 1][..], &[1][..], 1),
            (&[4][..], &[2][..], 0),
            (&[3][..], &[1][..], 0),
            (&[1, 1, 1][..], &[1, 1][..], 0),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            save_to_path(&path, &PersistentData {
                workspaces: layout_with_tab_counts(before),
                ..Default::default()
            }).unwrap();
            let original = fs::read(&path).unwrap();

            update(path.as_path(), |data| {
                data.workspaces = layout_with_tab_counts(after);
            }).unwrap();

            let current = load_from_path(&path).unwrap();
            let counts: Vec<_> = current.workspaces.iter().map(|workspace| {
                workspace.panes[0].tabs.as_ref().unwrap().len()
            }).collect();
            assert_eq!(counts, after);
            let shrink: Vec<_> = fs::read_dir(dir.path().join("data-backups"))
                .into_iter().flatten().flatten()
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("shrink-"))
                .collect();
            assert_eq!(shrink.len(), expected_backups, "{before:?} -> {after:?}");
            if let Some(backup) = shrink.first() {
                assert_eq!(fs::read(backup.path()).unwrap(), original);
            }
            assert_eq!(pre_replace_backups(&path).len(), 1);
        }
    }

    #[test]
    fn shrink_backup_failure_keeps_the_pre_replace_copy_across_saves() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(Some(path.clone())));
        save_to_path(&path, &PersistentData {
            workspaces: layout_with_tab_counts(&[5]),
            ..Default::default()
        }).unwrap();
        let original = fs::read(&path).unwrap();

        update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[2])).unwrap();
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 2);
        assert_eq!(pre_replace_backups(&path).len(), 1);

        update(path.as_path(), |data| data.active_workspace_id = Some("workspace-0".into())).unwrap();
        let current = load_from_path(&path).unwrap();
        assert_eq!(current.active_workspace_id.as_deref(), Some("workspace-0"));
        assert!(pre_replace_backups(&path).iter().any(|backup| {
            fs::read(backup).unwrap() == original
        }), "the next save removed the only copy of the five-tab layout");

        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(None));
        update(path.as_path(), |data| data.active_workspace_id = None).unwrap();
        assert_eq!(pre_replace_backups(&path).len(), 1);
        assert!(layout_backups(&path).iter().any(|backup| {
            backup.kind == BackupKind::Shrink && fs::read(&backup.path).unwrap() == original
        }), "reopening the archive directory must retain the five-tab copy");
    }

    #[test]
    fn failed_shrink_archives_keep_the_twenty_newest_pre_replace_backups() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(Some(path.clone())));

        let mut originals = Vec::new();
        for generation in 0..22 {
            update(path.as_path(), |data| {
                data.workspaces = layout_with_tab_counts(&[5]);
                data.workspaces[0].name = format!("Before shrink {generation}");
            }).unwrap();
            originals.push(fs::read(&path).unwrap());
            update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[2])).unwrap();
        }
        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 2);

        let retained: HashSet<_> = pre_replace_backups(&path)
            .into_iter()
            .filter(|backup| pre_replace_backup_stamp(&path, backup).unwrap().starts_with("shrink-"))
            .map(|backup| fs::read(backup).unwrap())
            .collect();
        assert_eq!(retained.len(), 20);
        assert_eq!(retained, originals.into_iter().skip(2).collect());
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(None));
    }

    #[test]
    fn partial_shrink_copy_cannot_displace_twenty_valid_backups() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(Some(path.clone())));

        let mut originals = HashSet::new();
        for generation in 0..20 {
            update(path.as_path(), |data| {
                data.workspaces = layout_with_tab_counts(&[5]);
                data.workspaces[0].name = format!("Before shrink {generation}");
            }).unwrap();
            originals.insert(fs::read(&path).unwrap());
            update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[2])).unwrap();
        }
        assert_eq!(originals.len(), 20);
        assert_eq!(pre_replace_backups(&path).len(), 20);

        update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[5])).unwrap();
        let live = fs::read(&path).unwrap();
        let files_before: HashSet<_> = fs::read_dir(dir.path()).unwrap()
            .map(|entry| entry.unwrap().file_name()).collect();
        let candidates_before = scan_recovery_backups(&path).unwrap();
        FAIL_NEXT_LAYOUT_COPY.with(|failure| failure.set(true));
        let error = update(path.as_path(), |data| data.workspaces = layout_with_tab_counts(&[2]))
            .unwrap_err();
        assert!(error.to_string().contains("injected partial layout copy failure"));
        assert_eq!(fs::read(&path).unwrap(), live);
        let files_after: HashSet<_> = fs::read_dir(dir.path()).unwrap()
            .map(|entry| entry.unwrap().file_name()).collect();
        let candidates_after = scan_recovery_backups(&path).unwrap();

        update(path.as_path(), |data| data.active_workspace_id = Some("workspace-0".into())).unwrap();
        let retained: HashSet<_> = pre_replace_backups(&path).into_iter()
            .filter(|backup| deferred_shrink_backup_timestamp(&path, backup).is_some())
            .map(|backup| fs::read(backup).unwrap()).collect();

        BLOCK_LAYOUT_ARCHIVE_FOR.with(|blocked| blocked.replace(None));
        update(path.as_path(), |data| data.active_workspace_id = None).unwrap();
        let archived: HashSet<_> = layout_backups(&path).into_iter()
            .filter(|backup| backup.kind == BackupKind::Shrink)
            .map(|backup| fs::read(backup.path).unwrap()).collect();

        assert_eq!(
            (files_after == files_before, candidates_after == candidates_before,
                retained.len(), retained.intersection(&originals).count(),
                archived.len(), archived.intersection(&originals).count()),
            (true, true, 20, 20, 20, 20),
            "a failed copy must leave no file or recovery candidate and all twenty valid backups must survive both saves",
        );
    }

    #[test]
    fn save_to_path_replaces_existing_json() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        fs::write(&path, r#"{"active_workspace_id":"old"}"#).unwrap();
        let data = PersistentData {
            active_workspace_id: Some("next".to_string()),
            ..Default::default()
        };

        save_to_path(&path, &data).unwrap();
        let loaded = load_from_path(&path).unwrap();

        assert_eq!(loaded.active_workspace_id.as_deref(), Some("next"));
    }

    #[test]
    fn save_to_path_removes_tmp_file_when_replace_fails() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        fs::create_dir(&path).unwrap();
        let data = PersistentData::default();

        let result = save_to_path(&path, &data);

        assert!(result.is_err());
        assert!(!fs::read_dir(temp_dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".tmp-")
        }));
    }

    #[test]
    fn replace_data_file_copies_backup_and_keeps_data_json_path() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        let tmp_path = temp_dir.path().join("data.json.tmp-test");
        let old = PersistentData {
            active_workspace_id: Some("old".to_string()),
            ..Default::default()
        };
        let next = PersistentData {
            active_workspace_id: Some("next".to_string()),
            ..Default::default()
        };
        let old_json = serde_json::to_string_pretty(&old).unwrap();
        let next_json = serde_json::to_string_pretty(&next).unwrap();
        write_json_file(&path, &old_json).unwrap();
        write_json_file(&tmp_path, &next_json).unwrap();

        replace_data_file(&path, &tmp_path, SystemTime::now(), LayoutBackupPlan::default(), None).unwrap();

        assert!(path.exists());
        assert!(!tmp_path.exists());
        assert_eq!(
            load_from_path(&path)
                .unwrap()
                .active_workspace_id
                .as_deref(),
            Some("next")
        );
        let backups = pre_replace_backups(&path);
        assert_eq!(backups.len(), 1);
        assert_eq!(
            load_from_path(&backups[0])
                .unwrap()
                .active_workspace_id
                .as_deref(),
            Some("old")
        );
    }

    #[test]
    fn l3_77_shutdown_with_nothing_to_fill_does_not_rotate_the_backup() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let original = PersistentData {
            workspaces: layout_with_tab_counts(&[3]),
            ..Default::default()
        };
        let edited = PersistentData {
            workspaces: layout_with_tab_counts(&[2]),
            ..Default::default()
        };
        save_to_path(&path, &original).unwrap();
        save_to_path(&path, &edited).unwrap();
        let before = pre_replace_backups(&path);
        let bytes = fs::read(&before[0]).unwrap();
        update_for_shutdown(path.as_path(), Instant::now() + Duration::from_secs(1), |_| false).unwrap();
        assert_eq!(pre_replace_backups(&path), before);
        assert_eq!(fs::read(&before[0]).unwrap(), bytes);
    }

    #[test]
    fn l3_96_recovers_identifiable_interrupted_backup_copy_into_old() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let backups = path.with_file_name("data-backups");
        fs::create_dir_all(&backups).unwrap();
        let partial = backups.join(".tmpAbC123");
        fs::write(&partial, b"interrupted").unwrap();
        let unrelated = dir.path().join(".tmpXyz123");
        fs::write(&unrelated, b"other writer").unwrap();

        assert!(load_envelope(path.as_path()).unwrap().supported);
        assert!(!partial.exists());
        assert_eq!(fs::read(backups.join("_old").join(".tmpAbC123")).unwrap(), b"interrupted");
        assert_eq!(fs::read(unrelated).unwrap(), b"other writer");
    }

    #[test]
    fn l3_100_a_future_generation_does_not_suppress_new_generations() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(100);
        let future = archive_layout(&path, BackupKind::Generation, now + Duration::from_secs(7200)).unwrap();
        for elapsed in [0, 59, 60] {
            update_while_locked(path.as_path(), now + Duration::from_secs(elapsed), |_| {}).unwrap();
        }
        let timestamps: HashSet<_> = layout_backups(&path).into_iter().map(|backup| backup.timestamp).collect();
        assert_eq!(timestamps, [100, 160, 7300].map(|sec| timestamp_nanos(UNIX_EPOCH + Duration::from_secs(sec))).into());
        assert!(future.is_file());
    }

    #[test]
    fn l3_101_moves_the_interrupted_main_write_without_overwriting_earlier_copies() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let previous = fs::read(&path).unwrap();
        let name = "data.json.tmp-4294967295-1000";
        let partial = dir.path().join(name);
        fs::write(&partial, b"partial layout").unwrap();
        let old = dir.path().join("_old");
        fs::create_dir(&old).unwrap();
        fs::write(old.join(name), b"previous interrupted layout").unwrap();

        assert!(load_envelope(path.as_path()).unwrap().supported);
        assert!(!partial.exists());
        assert_eq!(fs::read(&path).unwrap(), previous);
        let files: Vec<_> = fs::read_dir(old).unwrap().map(|entry| fs::read(entry.unwrap().path()).unwrap()).collect();
        assert!(files.contains(&b"partial layout".to_vec()));
        assert!(files.contains(&b"previous interrupted layout".to_vec()));
    }

    #[test]
    fn l3_drop_102_restores_the_latest_numbered_backup_after_shrink() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let time = UNIX_EPOCH + Duration::from_secs(120);
        let large = PersistentData { workspaces: layout_with_tab_counts(&[10]), ..Default::default() };
        fs::write(&path, serde_json::to_vec(&large).unwrap()).unwrap();
        let before = archive_layout(&path, BackupKind::Shrink, time).unwrap();
        let small = PersistentData { workspaces: layout_with_tab_counts(&[2]), ..Default::default() };
        fs::write(&path, serde_json::to_vec(&small).unwrap()).unwrap();
        let after = archive_layout(&path, BackupKind::Generation, time + Duration::from_secs(61)).unwrap();
        fs::rename(&path, dir.path().join("unavailable.json")).unwrap();

        assert_eq!(load_from_path(&path).unwrap().layout_counts().tabs, 2);
        assert!(before.is_file());
        assert_eq!(fs::read(&path).unwrap(), fs::read(&after).unwrap());
    }

    fn review_generation(path: &Path, tabs: usize, conversation: &str, kind: BackupKind, time: SystemTime) -> PathBuf {
        let mut data = PersistentData { workspaces: layout_with_tab_counts(&[tabs]), ..Default::default() };
        data.workspaces[0].name = conversation.to_owned();
        data.workspaces[0].panes[0].tabs.as_mut().unwrap()[0].agent_session_id = Some(conversation.into());
        data.active_tab_id = data.workspaces[0].panes[0].tabs.as_ref().unwrap()[0].tab_id.clone();
        fs::write(path, serde_json::to_vec(&data).unwrap()).unwrap();
        archive_layout(path, kind, time).unwrap()
    }

    #[test]
    fn l3_fix2_11_a_forward_wall_clock_jump_does_not_expire_a_recent_shrink_copy() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let data = PersistentData { workspaces: layout_with_tab_counts(&[10]), ..Default::default() };
        fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();
        update_while_locked(path.as_path(), now, |data| data.workspaces = layout_with_tab_counts(&[2])).unwrap();
        let shrink = layout_backups(&path).into_iter().find(|b| b.kind == BackupKind::Shrink).unwrap();
        update_while_locked(path.as_path(), now + Duration::from_secs(31 * 86_400), |_| {}).unwrap();
        drop(_serial);

        assert!(shrink.path.is_file(), "the original pre-shrink copy must still be recoverable");
    }

    #[test]
    fn l3_fix2_11_legacy_shrink_copy_stays_available_after_the_first_save_on_a_new_clock() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let directory = temp.path().join("data-backups");
        fs::create_dir(&directory).unwrap();
        let old_time = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let original = PersistentData { workspaces: layout_with_tab_counts(&[10]), ..Default::default() };
        let backup = directory.join(format!("shrink-{}-42.json", timestamp_nanos(old_time)));
        fs::write(&backup, serde_json::to_vec(&original).unwrap()).unwrap();
        let current = PersistentData { workspaces: layout_with_tab_counts(&[2]), ..Default::default() };
        fs::write(&path, serde_json::to_vec(&current).unwrap()).unwrap();

        update_while_locked(path.as_path(), old_time + Duration::from_secs(31 * 86_400), |_| {}).unwrap();
        drop(_serial);
        assert!(backup.is_file());
    }

    #[test]
    fn l3_fix2_12_recovery_orders_committed_generations_through_a_wall_clock_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(10_000);
        review_generation(&path, 1, "future-date-old-content", BackupKind::Generation, now + Duration::from_secs(10_000));
        review_generation(&path, 1, "corrected-date-new-content", BackupKind::Generation, now);
        fs::rename(&path, dir.path().join("missing-main.fixture")).unwrap();

        let restored = load_from_path(&path).unwrap();
        let tab = &restored.workspaces[0].panes[0].tabs.as_ref().unwrap()[0];
        assert_eq!(tab.agent_session_id.as_deref(), Some("corrected-date-new-content"));
    }

    #[test]
    fn l3_fix2_21_future_generation_does_not_disable_normal_count_limits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        fs::write(&path, b"{}").unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let future = archive_layout(&path, BackupKind::Generation, now + Duration::from_secs(365 * 86_400)).unwrap();
        for seconds in 0..32 {
            archive_layout(&path, BackupKind::Generation, now + Duration::from_secs(seconds)).unwrap();
        }
        prune_layout_backups(&path, now + Duration::from_secs(60));
        assert!(future.is_file());
        assert_eq!(layout_backups(&path).len(), 21);
    }

    #[tokio::test]
    async fn lane_a_backup_enumeration_save_failure_omits_the_home_path() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("fixture-home-name");
        fs::create_dir(&home).unwrap();
        let path = home.join("data.json");
        let data = PersistentData::default();
        let original = serde_json::to_vec(&data).unwrap();
        fs::write(&path, &original).unwrap();
        fs::write(home.join("data-backups"), b"cannot enumerate").unwrap();

        let diagnostics = temp.path().join("diagnostics");
        let result = crate::diag::with_test_dir(diagnostics.clone(), async {
            save_to_path(&path, &data)
        }).await;
        drop(_serial);
        assert!(result.unwrap_err().to_string().contains("cannot determine layout backup order"));
        assert_eq!(fs::read(&path).unwrap(), original);
        let saved = fs::read_to_string(diagnostics.join("diag.log")).unwrap();
        assert!(saved.contains("failed to save data.json: cannot determine layout backup order"));
        assert!(!saved.contains("fixture-home-name"), "the diagnostic named the fixture home directory");
    }

    #[test]
    fn lane_a_mirror_defaults_to_no_root_on_new_and_missing_settings() {
        assert_eq!(AppSettings::default().ailog_mirror_full_text_root, None);
        let mut wire = serde_json::to_value(AppSettings::default()).unwrap();
        wire.as_object_mut().unwrap().remove("ailog_mirror_full_text_root");
        let settings: AppSettings = serde_json::from_value(wire).unwrap();
        assert_eq!(settings.ailog_mirror_full_text_root, None);
    }

    const SAMPLE_AILOG_MIRROR_ROOT: &str = r"Q:\Sample projects\mirror-copy";

    struct MirrorDigestFixture(Option<[u8; 32]>);

    impl MirrorDigestFixture {
        fn install(root: &str) -> Self {
            use sha2::{Digest, Sha256};

            let digest = Sha256::digest(root.as_bytes()).into();
            Self(TEST_AILOG_MIRROR_ROOT_SHA256.with(|current| current.replace(Some(digest))))
        }
    }

    impl Drop for MirrorDigestFixture {
        fn drop(&mut self) {
            TEST_AILOG_MIRROR_ROOT_SHA256.with(|current| current.set(self.0));
        }
    }

    #[test]
    fn fs2_legacy_mirror_migration_runs_through_load() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let root = SAMPLE_AILOG_MIRROR_ROOT;
        let _digest = MirrorDigestFixture::install(root);
        let mut wire = serde_json::to_value(PersistentData::default()).unwrap();
        wire["settings"].as_object_mut().unwrap().remove("ailog_mirror_full_text_root_migrated");
        wire["settings"]["ailog_mirror_full_text_root"] = serde_json::json!(root);
        wire["settings"]["fs2_future_field"] = serde_json::json!({"enabled": true});
        fs::write(&path, serde_json::to_vec(&wire).unwrap()).unwrap();

        let migrated = load(path.as_path()).unwrap();
        assert!(migrated.settings.ailog_mirror_full_text_root.is_none(), "the ordinary load must clear a matching fixture root");
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved["settings"]["ailog_mirror_full_text_root"].is_null());
        assert_eq!(saved["settings"]["ailog_mirror_full_text_root_migrated"], true);
        assert_eq!(saved["settings"]["fs2_future_field"], wire["settings"]["fs2_future_field"]);

        save_ailog_mirror_full_text_root(path.as_path(), Some(root)).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(load(path.as_path()).unwrap().settings.ailog_mirror_full_text_root.as_deref(), Some(root));
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn lane_a_mirror_clears_only_the_legacy_default_and_persists_the_migration_once() {
        use sha2::{Digest, Sha256};

        const LEGACY: &str = SAMPLE_AILOG_MIRROR_ROOT;
        let _digest = MirrorDigestFixture::install(LEGACY);
        let digest = Sha256::digest(LEGACY.as_bytes()).into();
        const MARKER: &str = "ailog_mirror_full_text_root_migrated";
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let mut wire = serde_json::to_value(PersistentData::default()).unwrap();
        wire["settings"].as_object_mut().unwrap().remove(MARKER);
        wire["settings"]["ailog_mirror_full_text_root"] = serde_json::json!(LEGACY);
        wire["settings"]["fixture_setting_from_a_different_build"] = serde_json::json!({"value": true});
        fs::write(&path, serde_json::to_vec(&wire).unwrap()).unwrap();

        let settings = load(path.as_path()).unwrap().settings;
        assert!(settings.ailog_mirror_full_text_root_migrated);
        let migrated = settings.ailog_mirror_full_text_root;
        let persisted: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        update(path.as_path(), |disk| disk.settings.ailog_mirror_full_text_root = Some(LEGACY.into())).unwrap();
        let restored = load(path.as_path()).unwrap().settings.ailog_mirror_full_text_root;

        let other_path = temp.path().join("other").join("data.json");
        fs::create_dir(other_path.parent().unwrap()).unwrap();
        let different = LEGACY.replacen('Q', "q", 1);
        for similar in [different.clone(), LEGACY.replace('\\', "/"), format!("{LEGACY} ")] {
            let mut settings = AppSettings {
                ailog_mirror_full_text_root: Some(similar.clone()),
                ailog_mirror_full_text_root_migrated: false,
                ..AppSettings::default()
            };
            assert_eq!(migrate_pending_ailog_mirror_full_text_root(&mut settings, &digest), Some(false));
            assert_eq!(settings.ailog_mirror_full_text_root.as_deref(), Some(similar.as_str()));
            assert!(settings.ailog_mirror_full_text_root_migrated);
        }
        wire["settings"]["ailog_mirror_full_text_root"] = serde_json::json!(&different);
        fs::write(&other_path, serde_json::to_vec(&wire).unwrap()).unwrap();
        let preserved = load(other_path.as_path()).unwrap().settings.ailog_mirror_full_text_root;
        let other_persisted: serde_json::Value = serde_json::from_slice(&fs::read(other_path).unwrap()).unwrap();
        drop(_serial);

        assert_eq!(migrated, None);
        assert_eq!(persisted["settings"][MARKER], true);
        assert!(persisted["settings"]["ailog_mirror_full_text_root"].is_null());
        assert_eq!(persisted["settings"]["fixture_setting_from_a_different_build"]["value"], true);
        assert_eq!(restored.as_deref(), Some(LEGACY));
        assert_eq!(preserved.as_deref(), Some(different.as_str()));
        assert_eq!(other_persisted["settings"][MARKER], true);
    }

    #[test]
    fn lane_a_0917_mirror_keeps_the_legacy_root_when_explicitly_resaved() {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let mut expected = serde_json::to_value(PersistentData::default()).unwrap();
        expected["settings"].as_object_mut().unwrap().remove("ailog_mirror_full_text_root_migrated");
        expected["settings"]["fixture_future_setting"] = serde_json::json!({"enabled": true});
        fs::write(&path, serde_json::to_vec(&expected).unwrap()).unwrap();

        // Exercise the Windows-shaped destination through the storage entry point on every OS.
        let root = SAMPLE_AILOG_MIRROR_ROOT;
        let _digest = MirrorDigestFixture::install(root);
        save_ailog_mirror_full_text_root(path.as_path(), Some(root)).unwrap();
        expected["settings"]["ailog_mirror_full_text_root"] = serde_json::json!(root);
        expected["settings"]["ailog_mirror_full_text_root_migrated"] = serde_json::json!(true);
        let saved = fs::read(&path).unwrap();
        let reloaded = load(path.as_path()).unwrap();
        let after_reload = fs::read(&path).unwrap();
        drop(serial);

        assert!(reloaded.settings.ailog_mirror_full_text_root_migrated);
        assert_eq!(reloaded.settings.ailog_mirror_full_text_root.as_deref(), Some(root));
        assert_eq!(after_reload, saved, "startup must leave the restored root alone");
        let saved: serde_json::Value = serde_json::from_slice(&saved).unwrap();
        assert_eq!(saved["settings"]["fixture_future_setting"], expected["settings"]["fixture_future_setting"]);
        assert_eq!(saved, expected);
    }

    #[test]
    fn lane_fa_mirror_save_preserves_layout_bytes() {
        let original = lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root" : "previous", "ailog_mirror_full_text_root_migrated" : false,"#,
            "null",
            "null",
        );
        let (result, saved) =
            lane_fa_edit_layout(&original, |path| save_ailog_mirror_full_text_root(path, Some("fixture-root")));
        result.unwrap();
        assert_eq!(saved, original.replace(r#""previous""#, r#""fixture-root""#).replace("false", "true"));
    }

    #[test]
    fn lane_fa_mirror_disable_preserves_layout_bytes() {
        let original = lane_fa_raw_layout(r#""ailog_mirror_full_text_root" : "previous","#, "null", "null");
        let (result, saved) = lane_fa_edit_layout(&original, |path| save_ailog_mirror_full_text_root(path, None));
        result.unwrap();
        let expected = original.replace(r#""previous""#, "null").replace(
            r#""settings" : {"#,
            r#""settings" : {"ailog_mirror_full_text_root_migrated":true,"#,
        );
        assert_eq!(saved, expected);
    }

    #[test]
    fn lane_fa_mirror_startup_migration_preserves_layout_bytes() {
        let _digest = MirrorDigestFixture::install(SAMPLE_AILOG_MIRROR_ROOT);
        let legacy = serde_json::to_string(SAMPLE_AILOG_MIRROR_ROOT).unwrap();
        for (root, expected_root) in [
            (legacy.as_str(), "null"),
            (r#""fixture-\u0072oot""#, r#""fixture-\u0072oot""#),
        ] {
            let original = lane_fa_raw_layout(
                &format!(r#""ailog_mirror_full_text_root" : {root}, "ailog_mirror_full_text_root_migrated" : false,"#),
                "null",
                "null",
            );
            let (result, saved) = lane_fa_edit_layout(&original, |path| load(path));
            assert_eq!(
                result.unwrap().settings.ailog_mirror_full_text_root,
                serde_json::from_str::<Option<String>>(expected_root).unwrap()
            );
            assert_eq!(saved, original.replace(root, expected_root).replace("false", "true"));
        }
    }

    #[test]
    fn lane_fa_mirror_startup_migration_inserts_missing_settings() {
        let original = lane_fa_raw_layout("", "null", "null");
        let (result, saved) = lane_fa_edit_layout(&original, |path| load(path));
        assert!(result.unwrap().settings.ailog_mirror_full_text_root_migrated);
        let expected = original.replace(
            r#""settings" : {"#,
            r#""settings" : {"ailog_mirror_full_text_root_migrated":true,"ailog_mirror_full_text_root":null,"#,
        );
        assert_eq!(saved, expected);
    }

    #[test]
    fn lane_fa_mirror_save_removes_only_blocked_launch_env_members() {
        let pane_env = r#"{"CLAUDE_CODE_OAUTH_TOKEN":"fixture-blocked-a","SAMPLE_OPTION":"keep","gRoK_hOmE":"fixture-blocked-b"}"#;
        let tab_env = r#"{"claude_code_oauth_token_backup":"fixture-option","cl\u0061ude_code_oauth_token":"fixture-blocked-c","MYCMUX_LAUNCH_ACCOUNT":"fixture-blocked-d"}"#;
        let original = lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root" : "previous", "ailog_mirror_full_text_root_migrated" : false,"#,
            pane_env,
            tab_env,
        );
        let (result, saved) =
            lane_fa_edit_layout(&original, |path| save_ailog_mirror_full_text_root(path, Some("fixture-root")));
        result.unwrap();
        assert!(!saved.contains("fixture-blocked-"));
        let expected = original
            .replace(pane_env, r#"{"SAMPLE_OPTION":"keep"}"#)
            .replace(tab_env, r#"{"claude_code_oauth_token_backup":"fixture-option"}"#)
            .replace(r#""previous""#, r#""fixture-root""#)
            .replace("false", "true");
        assert_eq!(saved, expected);
    }

    #[test]
    fn lane_fa_mirror_save_rejects_ambiguous_settings_without_writing() {
        let cases = [
            lane_fa_raw_layout("", "null", "null").replace(
                r#""settings" : {"#,
                r#""setting\u0073":{"font_size":13,"theme_id":"system"}, "settings" : {"#,
            ),
            lane_fa_raw_layout(
                r#""ailog_mirror_full_text_root":null, "ailog_mirror_full_text_\u0072oot":"fixture-root","#,
                "null",
                "null",
            ),
            lane_fa_raw_layout(
                r#""ailog_mirror_full_text_root_migrated":false, "ailog_mirror_full_text_root_migrated":true,"#,
                "null",
                "null",
            ),
            lane_fa_raw_layout(r#""fixture":1,"fixture":2,"#, "null", "null"),
            r#"{"schema_version":1,"workspaces":[],"settings":null}"#.into(),
            r#"{"schema_version":1,"workspaces":[],"settings":{"font_size":13"#.into(),
        ];
        for original in cases {
            let (result, saved) = lane_fa_edit_layout(&original, |path| save_ailog_mirror_full_text_root(path, None));
            assert!(result.is_err(), "accepted ambiguous settings in {original}");
            assert_eq!(saved, original);
        }
    }

    #[test]
    fn lane_fa2_missing_layout_rejects_ambiguous_backup_without_installing_it() {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let backup = dir.path().join("data.json.pre-replace-100-1-1.bak");
        let original = lane_fa_raw_layout(
            r#""future":1,"future":2,"#,
            r#"{"CLAUDE_CODE_OAUTH_TOKEN":"fixture-blocked-backup"}"#,
            "null",
        );
        fs::write(&backup, &original).unwrap();
        let result = save_ailog_mirror_full_text_root(path.as_path(), None);
        let live_exists = path.exists();
        let backup_bytes = fs::read_to_string(backup);
        drop(serial);

        assert!(result.is_err());
        assert_eq!(backup_bytes.unwrap(), original);
        assert!(!live_exists, "a refused backup must never become data.json");
    }

    #[test]
    fn lane_fa2_unsupported_schema_latches_before_unrelated_duplicate() {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let original = r#"{"schema_version":2,"future":1,"future":2}"#;
        fs::write(&path, original).unwrap();
        let first = save_ailog_mirror_full_text_root(path.as_path(), None);
        let existing = fs::read_to_string(&path);
        fs::rename(&path, dir.path().join("external-move.fixture")).unwrap();
        let second = save_ailog_mirror_full_text_root(path.as_path(), None);
        let recreated = path.exists();
        reset_quarantined_schema_for_test();
        drop(serial);

        assert_eq!(existing.unwrap(), original);
        assert_eq!(
            (first, second, recreated),
            (Err(PersistentStorageError::unsupported_schema(2)), Err(PersistentStorageError::unsupported_schema(2)), false)
        );
    }

    #[test]
    fn lane_fa2_mirror_recovers_unrelated_type_error_then_saves_edited_backup() {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let backup = dir.path().join("data.json.pre-replace-100-1-1.bak");
        let blocked = r#"{"CoDeX_HoMe":"fixture-blocked-recovery"}"#;
        let candidate = lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root":"previous","ailog_mirror_full_text_root_migrated":false,"#,
            blocked,
            "null",
        );
        let corrupt = candidate.replace(r#""created_at": 0"#, r#""created_at": "fixture-invalid""#);
        fs::write(&backup, &candidate).unwrap();
        fs::write(&path, &corrupt).unwrap();

        let result = save_ailog_mirror_full_text_root(path.as_path(), None);
        let saved = fs::read_to_string(&path);
        let original_backup = fs::read_to_string(backup);
        let preserved_original = fs::read_dir(dir.path()).unwrap().flatten().any(|entry| {
            entry.file_name().to_string_lossy().contains(".corrupt-")
                && fs::read_to_string(entry.path()).is_ok_and(|contents| contents == corrupt)
        });
        drop(serial);

        result.unwrap();
        assert!(preserved_original, "the malformed layout must remain available for recovery");
        assert_eq!(original_backup.unwrap(), candidate);
        assert_eq!(
            saved.unwrap(),
            candidate.replace(r#""previous""#, "null").replace("false", "true").replace(blocked, "{}")
        );
    }

    #[test]
    fn lane_fa2_mirror_saves_positional_panes_and_tabs_without_blocked_values() {
        use serde_json::{json, Value};

        let mut pane = vec![Value::Null; 13];
        pane[1] = json!("shell");
        pane[9] = json!({"CLAUDE_CODE_OAUTH_TOKEN": "fixture-blocked-pane", "SAMPLE_OPTION": "keep"});
        let mut tab = vec![Value::Null; 30];
        tab[2] = json!("fixture-session");
        tab[3] = json!("shell");
        tab[20] = json!({"gRoK_hOmE": "fixture-blocked-tab", "SAMPLE_OPTION": "keep"});
        for pane in [json!(pane), json!({"agent_id": "shell", "tabs": [tab]})] {
            let mut wire: Value = serde_json::from_str(
                lane_fa_raw_layout("", "null", "null").trim_start_matches('\u{feff}')
            ).unwrap();
            wire["workspaces"][0]["panes"] = json!([{"agent_id": "shell", "session_id": "retain-old"}, pane]);
            lane_fa3_assert_positional_layout_unchanged(&wire.to_string());
        }
    }

    #[test]
    fn lane_fa3_mirror_refuses_positional_workspace_without_writing() {
        use serde_json::{json, Value};

        let mut wire: Value = serde_json::from_str(
            lane_fa_raw_layout("", "null", "null").trim_start_matches('\u{feff}')
        ).unwrap();
        let mut workspace = vec![Value::Null; 20];
        workspace[4] = json!("fixture-workspace");
        workspace[5] = json!("Fixture");
        workspace[7] = json!("1x1");
        workspace[8] = json!([{"agent_id": "shell", "session_id": "retain-old"}]);
        workspace[9] = json!(0);
        wire["workspaces"] = json!([workspace]);
        lane_fa3_assert_positional_layout_unchanged(&wire.to_string());
    }

    fn lane_fa3_layout_files(dir: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        let mut files = std::collections::BTreeMap::new();
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                files.extend(lane_fa3_layout_files(&path));
            } else {
                files.insert(path.clone(), fs::read(path).unwrap());
            }
        }
        files
    }

    fn lane_fa3_assert_positional_layout_unchanged(original: &str) {
        assert!(parse_layout_bytes(original.as_bytes()).unwrap().supported);
        for root in [None, Some("fixture-mirror-root")] {
            let serial = persistence_test_lock();
            reset_quarantined_schema_for_test();
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let backup_dir = dir.path().join("data-backups");
            fs::create_dir(&backup_dir).unwrap();
            fs::write(backup_dir.join("data-100-1-5.json"), original).unwrap();
            fs::write(&path, original).unwrap();
            let before = lane_fa3_layout_files(dir.path());
            let result = save_ailog_mirror_full_text_root(path.as_path(), root);
            let after_explicit = lane_fa3_layout_files(dir.path());
            let load_result = load(path.as_path());
            let after_startup = lane_fa3_layout_files(dir.path());
            drop(serial);

            let live = &after_explicit[&path];
            assert!(
                live.windows(b"retain-old".len()).any(|part| part == b"retain-old"),
                "mirror save succeeded ({}) and removed the named sibling's history reference",
                result.is_ok()
            );
            assert!(result.is_err(), "the positional layout must be refused");
            assert_eq!(after_explicit, before);
            assert!(load_result.is_ok(), "startup should still load the layout");
            assert_eq!(after_startup, before);
        }
    }

    fn lane_fa3_recovery_layout() -> String {
        lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root":"fixture-old-destination","ailog_mirror_full_text_root_migrated":false,"#,
            r#"{"CoDeX_HoMe":"fixture-blocked-recovery"}"#,
            "null",
        )
    }

    fn lane_fa3_expected_recovery(original: &str) -> String {
        original.replace(r#""fixture-old-destination""#, "null").replace(
            r#""ailog_mirror_full_text_root_migrated":false"#,
            r#""ailog_mirror_full_text_root_migrated":true"#,
        ).replace(r#"{"CoDeX_HoMe":"fixture-blocked-recovery"}"#, "{}")
    }

    #[test]
    fn lane_fa3_mirror_retains_the_expiring_recovery_generation() {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let backup_dir = dir.path().join("data-backups");
        fs::create_dir(&backup_dir).unwrap();
        let now = layout_write_time();
        let stamp = timestamp_nanos(now - Duration::from_secs(30 * 86_400 + 3_600));
        let original = lane_fa3_recovery_layout();
        let backup = backup_dir.join(format!("shrink-{stamp}-1-5.json"));
        fs::write(&backup, &original).unwrap();
        let clock = BackupClock {
            previous_save: timestamp_nanos(now - Duration::from_secs(7_200)),
            protected_through: 0,
            protect_legacy: false,
        };
        fs::write(path.with_file_name("layout-backup-clock.json"), serde_json::to_vec(&clock).unwrap()).unwrap();
        let result = save_ailog_mirror_full_text_root(path.as_path(), None);
        let live = fs::read_to_string(&path);
        let retained = fs::read_to_string(backup);
        drop(serial);

        result.unwrap();
        assert_eq!(live.unwrap(), lane_fa3_expected_recovery(&original));
        assert_eq!(retained.expect("the selected shrink generation was pruned"), original);
    }

    #[tokio::test]
    async fn lane_fa3_mirror_logs_recovery_only_after_success_without_values() {
        const RECOVERY_LOG: &str = "restored layout from recovery backup for mirror settings";
        for (label, reason) in [("missing", "missing"), ("invalid", "invalid layout type")] {
            let serial = persistence_test_lock();
            reset_quarantined_schema_for_test();
            let dir = tempfile::tempdir().unwrap();
            let candidate = lane_fa3_recovery_layout();
            let corrupt = candidate.replace(r#""created_at": 0"#, r#""created_at": "invalid-created-at""#);
            // Each attempt starts with the same recovery reason.
            let setup = |case: &str| {
                let folder = dir.path().join(case);
                fs::create_dir(&folder).unwrap();
                let path = folder.join("data.json");
                fs::write(folder.join("data.json.pre-replace-100-1-1.bak"), &candidate).unwrap();
                if label == "invalid" {
                    fs::write(&path, &corrupt).unwrap();
                }
                path
            };
            let conflict_path = setup("conflict");
            let failure_path = setup("replace-failure");
            let success_path = setup("success");
            let diagnostics = dir.path().join("diagnostics");
            let log_path = diagnostics.join("diag.log");
            let read_diagnostic = || match fs::read_to_string(&log_path) {
                Ok(text) => text,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(error) => panic!("Could not read diagnostic fixture: {error}"),
            };
            let ((conflicted, conflict_log), (failed, failure_log), (succeeded, success_log)) =
                crate::diag::with_test_dir(diagnostics, async {
                    let mut writes = 0;
                    AFTER_MIRROR_LAYOUT_READ.with(|slot| {
                        slot.replace(Some(Box::new(move |path| {
                            writes += 1;
                            fs::write(path, format!("{corrupt}{}", " ".repeat(writes))).unwrap();
                        })));
                    });
                    let conflicted = save_ailog_mirror_full_text_root(conflict_path.as_path(), None);
                    AFTER_MIRROR_LAYOUT_READ.with(|slot| { slot.replace(None); });
                    let conflict_log = read_diagnostic();

                    FAIL_MIRROR_REPLACE.with(|slot| slot.set(true));
                    let failed = save_ailog_mirror_full_text_root(failure_path.as_path(), None);
                    FAIL_MIRROR_REPLACE.with(|slot| slot.set(false));
                    let failure_log = read_diagnostic();

                    let succeeded = save_ailog_mirror_full_text_root(success_path.as_path(), None);
                    ((conflicted, conflict_log), (failed, failure_log), (succeeded, read_diagnostic()))
                }).await;
            drop(serial);

            assert!(conflicted.unwrap_err().to_string().contains("changed during mirror settings save"));
            assert_eq!(conflict_log.matches(RECOVERY_LOG).count(), 0, "{label}: conflict logged a recovery");
            assert!(failed.unwrap_err().to_string().contains("injected mirror Replace failure"));
            assert_eq!(failure_log.matches(RECOVERY_LOG).count(), 0, "{label}: failed replace logged a recovery");
            succeeded.unwrap();
            assert_eq!(success_log.matches(RECOVERY_LOG).count(), 1, "{label}: expected one recovery record");
            assert!(success_log.contains(&format!("{RECOVERY_LOG} ({reason})")));
            for value in ["fixture-old-destination", "fixture-blocked-recovery", "fixture-workspace", "invalid-created-at"] {
                assert!(!success_log.contains(value));
            }
        }
    }

    #[test]
    fn lane_fa2_mirror_scrubs_many_tabs_with_one_output_copy() {
        let blocked = r#"{"MYCMUX_LAUNCH_ACCOUNT":"fixture-blocked-many","SAMPLE_OPTION":"keep"}"#;
        let tab = format!(r#"{{"agent_id":"shell","launch_env":{blocked}}}"#);
        let tabs = vec![tab; 1024].join(",");
        let tail = "x".repeat(8 * 1024 * 1024);
        let original = format!(
            "\u{feff}{}",
            format_args!(
                r#"{{"workspaces":[{{"id":"fixture","name":"Fixture","grid_template_id":"1x1","created_at":0,"panes":[{{"agent_id":"shell","tabs":[{tabs}]}}]}}],"settings":{{"font_size":13,"theme_id":"system","ailog_mirror_full_text_root":"previous","ailog_mirror_full_text_root_migrated":false}},"fixture_tail":"{tail}"}}"#
            )
        );
        let expected = original.replace(blocked, r#"{"SAMPLE_OPTION":"keep"}"#)
            .replace(r#""previous""#, "null").replace("false", "true");
        MIRROR_SPLICE_BYTES.with(|bytes| bytes.set(0));
        let (result, saved) = lane_fa_edit_layout(&original, |path| save_ailog_mirror_full_text_root(path, None));
        let copied = MIRROR_SPLICE_BYTES.with(|bytes| bytes.replace(0));

        result.unwrap();
        assert!(saved == expected, "the large layout's output bytes differ");
        assert!(copied > 0 && copied <= saved.len(), "copied {copied} bytes for an output of {}", saved.len());
    }

    #[test]
    fn lane_fa2_mirror_retries_after_external_workspace_save() {
        let original = lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root":"previous","ailog_mirror_full_text_root_migrated":false,"#,
            "null",
            "null",
        );
        let external = original.replace(
            "  }],\n  \"settings\"",
            "  }, {\"id\":\"added\",\"name\":\"Added\",\"grid_template_id\":\"1x1\",\"created_at\":0,\"panes\":[]}],\n  \"settings\"",
        );
        let replacement = external.clone();
        let mut written = false;
        let (result, saved) = lane_fa2_edit_with_external_writer(&original, move |path| {
            if !written {
                fs::write(path, &replacement).unwrap();
                written = true;
            }
        });

        result.unwrap();
        assert_eq!(saved, external.replace(r#""previous""#, "null").replace("false", "true"));
    }

    #[test]
    fn lane_fa2_mirror_stops_after_three_rereads_if_layout_keeps_changing() {
        let original = lane_fa_raw_layout(
            r#""ailog_mirror_full_text_root":"previous","ailog_mirror_full_text_root_migrated":false,"#,
            "null",
            "null",
        );
        let document = original.clone();
        let mut writes = 0;
        let (result, saved) = lane_fa2_edit_with_external_writer(&original, move |path| {
            writes += 1;
            fs::write(path, format!("{document}{}", " ".repeat(writes))).unwrap();
        });

        let error = result.expect_err("persistent external writes must stop the save");
        assert!(error.to_string().contains("changed during mirror settings save"));
        assert_eq!(saved, format!("{original}    "));
    }

    fn lane_fa2_edit_with_external_writer(
        original: &str,
        writer: impl FnMut(&Path) + 'static,
    ) -> (Result<(), PersistentStorageError>, String) {
        lane_fa_edit_layout(original, |path| {
            AFTER_MIRROR_LAYOUT_READ.with(|slot| { slot.replace(Some(Box::new(writer))); });
            let result = save_ailog_mirror_full_text_root(path, None);
            AFTER_MIRROR_LAYOUT_READ.with(|slot| { slot.replace(None); });
            result
        })
    }

    fn lane_fa_raw_layout(settings: &str, pane_env: &str, tab_env: &str) -> String {
        let fixture = r#"{
  "workspaces": [{
    "id": "fixture-workspace", "name": "Fixture", "grid_template_id": "1x1", "created_at": 0,
    "panes": [
      { "agent_id": "shell", "session_id": "fixture-old-pane-session", "launch_env": PANE_ENV },
      { "agent_id": "shell", "tabs": [{ "agent_id": "shell", "session_id": "fixture-tab", "launch_env": TAB_ENV }] }
    ]
  }],
  "settings" : { SETTING_MEMBERS
    "font_size": 13, "theme_id": "system", "future_setting": {"z":1,"a":2}
  },
  "schema_version": 1,
  "future_layout": [{ "integer" : 18446744073709551617, "decimal": 0.123456789012345678901 }]
}
"#;
        format!(
            "\u{feff}{}",
            fixture
                .replace("PANE_ENV", pane_env)
                .replace("TAB_ENV", tab_env)
                .replace("SETTING_MEMBERS", settings)
        )
    }

    fn lane_fa_edit_layout<T>(original: &str, edit: impl FnOnce(&Path) -> T) -> (T, String) {
        let serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        fs::write(&path, original).unwrap();
        let result = edit(&path);
        let saved = fs::read_to_string(path);
        drop(serial);
        (result, saved.unwrap())
    }

    #[test]
    fn l3_fix3_05_a_failed_backup_scan_cannot_start_or_save_an_empty_layout() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(20_000);
        let backup = review_generation(&path, 1, "recoverable", BackupKind::Generation, now);
        fs::rename(&path, temp.path().join("removed-main.fixture")).unwrap();
        let directory = backup.parent().unwrap();
        let hidden = temp.path().join("unavailable-backups.fixture");
        fs::rename(directory, &hidden).unwrap();
        fs::write(directory, b"cannot enumerate this directory").unwrap();

        assert!(load_from_path(&path).is_err(), "an incomplete scan must not report an empty layout");
        assert!(update_while_locked(path.as_path(), now, |_| {}).is_err());
        assert!(!path.exists());

        fs::rename(directory, temp.path().join("directory-error.fixture")).unwrap();
        fs::rename(hidden, directory).unwrap();
        assert_eq!(load_from_path(&path).unwrap().workspaces[0].name, "recoverable");
    }

    #[cfg(unix)]
    #[test]
    fn l3_fix3_05_an_unreadable_candidate_does_not_create_an_empty_layout() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let backup = review_generation(&path, 1, "recoverable", BackupKind::Generation, UNIX_EPOCH);
        fs::rename(&path, temp.path().join("removed-main.fixture")).unwrap();
        let original = fs::metadata(&backup).unwrap().permissions();
        fs::set_permissions(&backup, fs::Permissions::from_mode(0)).unwrap();
        let read_error = fs::read(&backup).unwrap_err().kind();
        let initial = load_from_path(&path);
        fs::set_permissions(&backup, original).unwrap();

        assert_eq!(read_error, std::io::ErrorKind::PermissionDenied);
        assert!(initial.is_err());
        assert!(!path.exists());
        assert_eq!(load_from_path(&path).unwrap().workspaces[0].name, "recoverable");
    }

    #[test]
    fn l3_drop_102_recovers_the_latest_generation_with_its_original_rows() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let backups = temp.path().join("data-backups");
        fs::create_dir(&backups).unwrap();

        let mut older = PersistentData { workspaces: layout_with_tab_counts(&[10]), ..Default::default() };
        let pane = &mut older.workspaces[0].panes[0];
        pane.pane_id = Some("same-pane".into());
        pane.tabs.as_mut().unwrap()[1].agent_session_id = Some("old-conversation".into());
        let shrink = backups.join("shrink-100-1.json");
        fs::write(&shrink, serde_json::to_vec(&older).unwrap()).unwrap();

        let mut newest = older.clone();
        let mut second_row = newest.workspaces[0].clone();
        newest.workspaces[0].panes[0].tabs.as_mut().unwrap().truncate(1);
        let mut next_tab = second_row.panes[0].tabs.as_ref().unwrap()[1].clone();
        next_tab.agent_session_id = Some("new-conversation".into());
        newest.active_workspace_id = Some(second_row.id.clone());
        newest.active_tab_id = next_tab.tab_id.clone();
        second_row.panes[0].tabs = Some(vec![next_tab]);
        newest.workspaces.push(second_row);
        let newest_bytes = serde_json::to_vec(&newest).unwrap();
        fs::write(backups.join("data-200-1.json"), &newest_bytes).unwrap();

        let recovered = load_from_path(&path).unwrap();
        assert_eq!(recovered.layout_counts().tabs, 2);
        assert_eq!(recovered.workspaces.len(), 2);
        let later_tabs = recovered.workspaces[1].panes[0].tabs.as_ref().unwrap();
        assert_eq!(later_tabs[0].tab_id.as_deref(), Some("tab-0-1"));
        assert_eq!(later_tabs[0].agent_session_id.as_deref(), Some("new-conversation"));
        assert_eq!(recovered.active_tab_id, newest.active_tab_id);
        assert!(fs::read(&path).unwrap() == newest_bytes, "restore the chosen generation byte for byte");
        assert!(shrink.is_file());
    }

    #[test]
    fn l3_fix3_09_a_save_cannot_reuse_an_order_from_an_unreadable_generation_directory() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let future = UNIX_EPOCH + Duration::from_secs(40_000);
        let older = review_generation(&path, 1, "old-conversation", BackupKind::Generation, future);
        update_while_locked(path.as_path(), future + Duration::from_secs(61), |layout| {
            layout.workspaces[0].panes[0].tabs.as_mut().unwrap()[0].agent_session_id = Some("new-conversation".into());
        }).unwrap();
        let latest = fs::read(&path).unwrap();
        let directory = older.parent().unwrap();
        let unlisted = temp.path().join("unlisted-backups.fixture");
        fs::rename(directory, &unlisted).unwrap();
        fs::write(directory, b"cannot enumerate this directory").unwrap();

        let rolled_back = future - Duration::from_secs(10_000);
        assert!(update_while_locked(path.as_path(), rolled_back, |layout| layout.workspaces[0].name = "Changed".into()).is_err());
        assert_eq!(fs::read(&path).unwrap(), latest);

        fs::rename(directory, temp.path().join("directory-error.fixture")).unwrap();
        fs::rename(unlisted, directory).unwrap();
        update_while_locked(path.as_path(), rolled_back, |layout| layout.workspaces[0].name = "Changed".into()).unwrap();
        fs::rename(&path, temp.path().join("removed-main.fixture")).unwrap();
        let recovered = load_from_path(&path).unwrap();
        assert_eq!(recovered.workspaces[0].panes[0].tabs.as_ref().unwrap()[0].agent_session_id.as_deref(), Some("new-conversation"));
    }

    #[test]
    fn l3_fix3_11_future_generations_do_not_keep_accumulating_new_overflow_archives() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let future = review_generation(&path, 1, "future", BackupKind::Generation, now + Duration::from_secs(365 * 86_400));
        for second in 0..32 {
            archive_layout(&path, BackupKind::Generation, now + Duration::from_secs(second)).unwrap();
        }
        prune_layout_backups(&path, now + Duration::from_secs(60));
        let overflow = future.parent().unwrap().join("_old");
        let kept_before = layout_backups(&path).len() + fs::read_dir(&overflow).map_or(0, Iterator::count);
        for seconds in [120, 181] {
            update_while_locked(path.as_path(), now + Duration::from_secs(seconds), |_| {}).unwrap();
        }

        assert!(future.is_file());
        assert!(layout_backups(&path).len() + fs::read_dir(&overflow).map_or(0, Iterator::count) <= kept_before);
    }

    #[tokio::test]
    async fn l3_fix3_12_shrink_diagnostics_do_not_include_the_backup_path() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let temp = tempfile::tempdir().unwrap();
        let fixture_owner = "layout-owner@example.test";
        let path = temp.path().join(fixture_owner).join("data.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let data = PersistentData { workspaces: layout_with_tab_counts(&[4]), ..Default::default() };
        fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();

        crate::diag::with_test_dir(temp.path().to_owned(), async {
            update_while_locked(path.as_path(), SystemTime::now(), |layout| {
                layout.workspaces = layout_with_tab_counts(&[1]);
            }).unwrap();
        }).await;

        let log = fs::read_to_string(temp.path().join("diag.log")).unwrap();
        assert!(log.contains("shrink tabs 4->1"));
        assert!(!log.contains(fixture_owner));
    }

    #[test]
    fn generation_backups_wait_sixty_seconds_unless_layout_counts_decrease() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let data = PersistentData {
            workspaces: layout_with_tab_counts(&[15, 15]),
            ..Default::default()
        };
        save_to_path(&path, &data).unwrap();

        let start = UNIX_EPOCH + Duration::from_secs(120);
        let mut expected = HashMap::new();
        for (seconds, tab_counts, keep_generation) in [
            (0, &[15, 15][..], true),
            (59, &[15, 15][..], false),
            (60, &[15, 15][..], true),
            (61, &[8, 8][..], true),
            (62, &[16][..], true),
            (70, &[16][..], false),
        ] {
            let now = start + Duration::from_secs(seconds);
            let before = fs::read(&path).unwrap();
            update_while_locked(path.as_path(), now, |data| {
                data.workspaces = layout_with_tab_counts(tab_counts);
            })
            .unwrap();
            if keep_generation {
                expected.insert(timestamp_nanos(now), before);
            }

            let actual: HashMap<_, _> = layout_backups(&path)
                .into_iter()
                .map(|backup| {
                    assert!(backup.kind == BackupKind::Generation);
                    (backup.timestamp, fs::read(backup.path).unwrap())
                })
                .collect();
            assert_eq!(actual, expected, "save at +{seconds}s");
            assert_eq!(pre_replace_backups(&path).len(), 1);
        }
    }

    #[test]
    fn repeated_saves_keep_only_the_latest_twenty_and_hourly_and_daily_generations() {
        let _serial = persistence_test_lock();
        reset_quarantined_schema_for_test();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        save_to_path(&path, &PersistentData::default()).unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(32 * 86400 + 12 * 3600 + 30 * 60);
        let cases = [
            (14 * 24 * 60 + 1, false), (14 * 24 * 60, true),
            (12 * 24 * 60 + 120, false), (12 * 24 * 60 + 60, true),
            (49 * 60, false), (48 * 60, true), (47 * 60 + 10, false), (47 * 60, true),
        ].into_iter().chain((0..24).rev().map(|minutes| (minutes, minutes < 20)));
        let mut kept = HashMap::new();
        for (index, (minutes, expected_to_keep)) in cases.enumerate() {
            let time = now - Duration::from_secs(minutes * 60);
            if expected_to_keep {
                kept.insert(timestamp_nanos(time), fs::read(&path).unwrap());
            }
            update_while_locked(path.as_path(), time, |data| {
                data.active_workspace_id = Some(index.to_string());
            }).unwrap();
        }

        let actual: HashMap<_, _> = layout_backups(&path).into_iter().map(|backup| {
            assert!(backup.kind == BackupKind::Generation);
            (backup.timestamp, fs::read(backup.path).unwrap())
        }).collect();
        assert_eq!(actual.len(), 24);
        assert_eq!(actual, kept);
        assert_eq!(pre_replace_backups(&path).len(), 1);
    }

    #[test]
    fn shrink_archives_stay_outside_generation_pruning_for_thirty_days() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(32 * 86400);
        save_to_path(&path, &PersistentData::default()).unwrap();
        let expired = archive_layout(&path, BackupKind::Shrink, now - Duration::from_secs(31 * 86400)).unwrap();
        let kept = archive_layout(&path, BackupKind::Shrink, now - Duration::from_secs(30 * 86400)).unwrap();
        let unrelated = path.with_file_name("data-backups").join("shrink-manual.json");
        fs::write(&unrelated, b"manual").unwrap();

        prune_layout_backups(&path, now);

        assert!(!expired.exists());
        assert!(kept.is_file());
        assert!(unrelated.is_file());
    }

    #[test]
    fn shrink_pruning_keeps_only_the_newest_fifty_archives() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let now = UNIX_EPOCH + Duration::from_secs(32 * 86400);
        save_to_path(&path, &PersistentData::default()).unwrap();
        let archived: Vec<_> = (0..60)
            .rev()
            .map(|seconds| {
                archive_layout(&path, BackupKind::Shrink, now - Duration::from_secs(seconds)).unwrap()
            })
            .collect();

        prune_layout_backups(&path, now);

        let retained: Vec<_> = layout_backups(&path)
            .into_iter()
            .map(|backup| backup.path)
            .collect();
        let expected: Vec<_> = archived.into_iter().rev().take(50).collect();
        assert_eq!(retained, expected);
    }

    #[test]
    fn recovery_uses_the_newest_readable_generation_then_the_legacy_name() {
        for damaged in [None, Some(&b" "[..]), Some(&b"{broken"[..]), Some(&[0xff][..])] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.json");
            let time = UNIX_EPOCH + Duration::from_secs(120);
            let write_generation = |name: &str, time| {
                let config = PersistentData { active_workspace_id: Some(name.into()), ..Default::default() };
                fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
                archive_layout(&path, BackupKind::Generation, time).unwrap()
            };
            write_generation("older", time);
            let newest = write_generation("newest", time + Duration::from_secs(1));
            let invalid = write_generation("invalid", time + Duration::from_secs(2));
            fs::write(invalid, b"{partial").unwrap();
            let legacy = path.with_file_name("data.json.pre-replace-110000000000-42.bak");
            let fallback = PersistentData { active_workspace_id: Some("legacy".into()), ..Default::default() };
            fs::write(&legacy, serde_json::to_vec(&fallback).unwrap()).unwrap();
            match damaged {
                None => fs::remove_file(&path).unwrap(),
                Some(bytes) => fs::write(&path, bytes).unwrap(),
            }

            assert_eq!(load_from_path(&path).unwrap().active_workspace_id.as_deref(), Some("newest"));
            assert_eq!(fs::read(&path).unwrap(), fs::read(newest).unwrap());

            let isolated_legacy = dir.path().join("legacy");
            fs::create_dir(&isolated_legacy).unwrap();
            fs::copy(&legacy, isolated_legacy.join(legacy.file_name().unwrap())).unwrap();
            let fallback = load_from_path(&isolated_legacy.join("data.json")).unwrap();
            assert_eq!(fallback.active_workspace_id.as_deref(), Some("legacy"));
        }
    }

    #[test]
    fn load_from_path_recovers_from_backup_when_data_json_is_missing() {
        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("data.json");
        let old = PersistentData {
            active_workspace_id: Some("old".to_string()),
            ..Default::default()
        };
        let next = PersistentData {
            active_workspace_id: Some("next".to_string()),
            ..Default::default()
        };

        save_to_path(&path, &old).unwrap();
        save_to_path(&path, &next).unwrap();
        fs::remove_file(&path).unwrap();

        let loaded = load_from_path(&path).unwrap();

        assert_eq!(loaded.active_workspace_id.as_deref(), Some("old"));
        assert!(path.exists());
        assert_eq!(
            load_from_path(&path)
                .unwrap()
                .active_workspace_id
                .as_deref(),
            Some("old")
        );
    }

    #[test]
    fn legacy_positional_tab_keeps_its_display_name_directory_and_target() {
        use serde_json::{json, Value};

        // All three strings could silently land in other optional string fields.
        let mut fields = vec![Value::Null; 30];
        fields[3] = json!("shell");
        fields[6] = json!("display");
        fields[14] = json!("/workspace");
        fields[29] = json!("codex");
        let tab: PaneTabConfig = serde_json::from_value(Value::Array(fields)).unwrap();
        assert_eq!(tab.display_name.as_deref(), Some("display"));
        assert_eq!(tab.cwd.as_deref(), Some("/workspace"));
        assert_eq!(tab.declared_target.as_deref(), Some("codex"));
        assert!(tab.launch_label.is_none());
    }

    #[test]
    fn pending_layout_check_round_trips_only_on_its_tab_in_saved_and_backup_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        let mut layout = serde_json::to_value(PersistentData {
            workspaces: many_ai_tabs(&[3]), ..Default::default()
        }).unwrap();
        let check = serde_json::json!({
            "sessionId": "pty-original", "tabId": "tab-0-0", "kind": "codex",
            "accountId": null, "conversationId": "tab-0-0", "createdAt": 12, "hasTurns": false
        });
        let tabs = &mut layout["workspaces"][0]["panes"][0]["tabs"];
        tabs[0]["pending_layout_check"] = check.clone();
        tabs[2]["pending_layout_check"] = serde_json::json!("invalid");
        save_to_path(&path, &serde_json::from_value(layout).unwrap()).unwrap();
        for rows in [load_from_path(&path).unwrap().workspaces, backup_rows(&path).unwrap()] {
            let tabs = serde_json::to_value(&rows[0].panes[0].tabs).unwrap();
            assert_eq!(tabs[0]["pending_layout_check"], check);
            assert_eq!(tabs[0]["session_id"], "tab-0-0");
            assert!(tabs[1].get("pending_layout_check").is_none());
            assert!(tabs[2].get("pending_layout_check").is_none());
        }
    }

    #[test]
    fn tab_launch_label_survives_a_rename_and_defaults_to_none() {
        let tab: PaneTabConfig = serde_json::from_str(
            r#"{"agent_id":"codex","label":"edited","label_source":"user","launch_label":"original"}"#,
        ).unwrap();
        let restored: PaneTabConfig = serde_json::from_value(serde_json::to_value(tab).unwrap()).unwrap();
        assert_eq!(restored.label.as_deref(), Some("edited"));
        assert_eq!(restored.launch_label.as_deref(), Some("original"));
        let old: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"codex","label":"edited"}"#).unwrap();
        assert!(old.launch_label.is_none());
        assert!(serde_json::to_value(old).unwrap().get("launch_label").is_none());
    }

    #[test]
    fn tab_agent_account_id_roundtrips_and_is_omitted_when_absent() {
        let tab: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"claude-code","agent_account_id":"claude-1a2b3c4d"}"#).unwrap();
        assert_eq!(tab.agent_account_id.as_deref(), Some("claude-1a2b3c4d"));
        let json = serde_json::to_string(&tab).unwrap();
        let restored: PaneTabConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(restored.agent_account_id, tab.agent_account_id);
        let legacy: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"claude-code"}"#).unwrap();
        assert_eq!(legacy.agent_account_id, None);
        assert!(serde_json::to_value(legacy).unwrap().get("agent_account_id").is_none());
    }

    #[test]
    fn tab_and_pane_launch_secrets_are_scrubbed_on_both_read_and_write() {
        let fake = format!("sk-ant-oat01-{}", "a".repeat(32));
        let source = serde_json::json!({"agent_id":"claude-code", "launch_env": {
            "CLAUDE_CODE_OAUTH_TOKEN": fake, "claude_code_oauth_token": fake,
            "Claude_Code_Oauth_Token": fake, "KEEP": "kept"
        }});
        let mut tab: PaneTabConfig = serde_json::from_value(source.clone()).unwrap();
        let mut pane: PaneConfig = serde_json::from_value(source).unwrap();
        for env in [&tab.launch_env, &pane.launch_env] {
            assert_eq!(env.as_ref().unwrap(), &HashMap::from([("KEEP".into(), "kept".into())]));
        }
        // Populate structs directly too: deserialization alone is not the write guard.
        for env in [&mut tab.launch_env, &mut pane.launch_env] {
            for key in ["CLAUDE_CODE_OAUTH_TOKEN", "claude_code_oauth_token", "Claude_Code_Oauth_Token"] {
                env.as_mut().unwrap().insert(key.into(), fake.clone());
            }
        }
        pane.tabs = Some(vec![tab.clone()]);
        for json in [serde_json::to_string(&tab).unwrap(), serde_json::to_string(&pane).unwrap()] {
            assert!(!json.to_ascii_uppercase().contains("CLAUDE_CODE_OAUTH_TOKEN"));
            assert!(!json.contains("sk-ant-"));
            assert!(json.contains("KEEP"));
        }
        assert!(tab.launch_env.as_ref().unwrap().contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
    }

    #[test]
    fn pane_launch_env_round_trips() {
        let pane: PaneConfig = serde_json::from_str(
            r#"{"agent_id":"shell-starter","label":null,"cwd":null,"launch_env":{"MYCMUX_RESUME":"codex"}}"#,
        )
        .unwrap();

        assert_eq!(
            pane.launch_env
                .as_ref()
                .and_then(|launch_env| launch_env.get("MYCMUX_RESUME"))
                .map(String::as_str),
            Some("codex")
        );
        assert!(pane.suppressed_agent_sessions.is_none());
    }

    /// The sidebar's workspace grouping color lives only in data.json — if it
    /// stopped round-tripping here every group would silently reset on restart.
    #[test]
    fn legacy_schema_one_workspaces_do_not_require_window_groups() {
        let old = serde_json::json!({"id":"old","name":"Old","grid_template_id":"1x1","panes":[],"created_at":1});
        let workspace: WorkspaceConfig = serde_json::from_value(old).unwrap();
        assert!(workspace.window_group.is_none());
        let wire = serde_json::to_value(workspace).unwrap();
        assert!(wire.get("window_group").is_none());
        assert_eq!(CURRENT_SCHEMA_VERSION, 1);
    }

    #[test]
    fn unknown_ownership_extension_is_ignored_by_a_legacy_workspace_reader() {
        #[derive(Serialize, Deserialize)]
        struct LegacyWorkspace {
            id: String, name: String, grid_template_id: String,
            panes: Vec<PaneConfig>, created_at: u64,
        }
        let input = serde_json::json!({
            "id":"new","name":"New","grid_template_id":"1x1","panes":[{
                "pane_id":"p","agent_id":"shell-starter","label":"shell","tabs":[{
                    "tab_id":"t","agent_id":"shell-starter","type":"terminal","label":"preserved"
                }]
            }],"created_at":1,
            "window_group":{"label":"mycmux-w1","frame":{"x":120.0,"y":140.0,"width":800.0,"height":600.0}}
        });
        let old: LegacyWorkspace = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(old.panes[0].tabs.as_ref().unwrap()[0].tab_id.as_deref(), Some("t"));
        let downgraded: WorkspaceConfig = serde_json::from_value(serde_json::to_value(old).unwrap()).unwrap();
        assert!(downgraded.window_group.is_none());
        assert_eq!(downgraded.id, "new");
        let mut current: WorkspaceConfig = serde_json::from_value(input).unwrap();
        let first = serde_json::to_value(&current).unwrap();
        for _ in 0..6 { current = serde_json::from_value(serde_json::to_value(current).unwrap()).unwrap(); }
        assert_eq!(serde_json::to_value(current).unwrap(), first);
    }

    #[test]
    fn workspace_color_round_trip() {
        // r##"…"## because the hex color puts a `"#` sequence inside the literal.
        let workspace: WorkspaceConfig = serde_json::from_str(
            r##"{"id":"ws-1","name":"Workspace","grid_template_id":"1x1","panes":[],"created_at":1,"color":"#4C8DF6"}"##,
        )
        .unwrap();

        assert_eq!(workspace.color.as_deref(), Some("#4C8DF6"));

        let serialized = serde_json::to_string(&workspace).unwrap();
        let restored: WorkspaceConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.color.as_deref(), Some("#4C8DF6"));
    }

    #[test]
    fn workspace_color_defaults_to_none_when_absent() {
        let workspace: WorkspaceConfig = serde_json::from_str(
            r#"{"id":"ws-1","name":"Workspace","grid_template_id":"1x1","panes":[],"created_at":1}"#,
        )
        .unwrap();

        assert!(workspace.color.is_none());

        let serialized = serde_json::to_string(&workspace).unwrap();
        let restored: WorkspaceConfig = serde_json::from_str(&serialized).unwrap();
        assert!(restored.color.is_none());
    }

    #[test]
    fn workspace_pet_defaults_to_none_when_absent_and_round_trips() {
        let mut workspace: WorkspaceConfig = serde_json::from_str(
            r#"{"id":"ws-1","name":"Workspace","grid_template_id":"1x1","panes":[],"created_at":1}"#,
        )
        .unwrap();
        assert!(workspace.pet.is_none());

        workspace.pet = Some("clawd".to_string());
        let serialized = serde_json::to_string(&workspace).unwrap();
        let restored: WorkspaceConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.pet.as_deref(), Some("clawd"));
    }

    /// Everything saved before 2026-09-16 predates the divider pins, so the
    /// fields have to be optional both ways: absent on the way in, and back out
    /// unchanged once the frontend starts writing them.
    #[test]
    fn workspace_divider_pins_default_to_none_when_absent_and_round_trip() {
        let mut workspace: WorkspaceConfig = serde_json::from_str(
            r#"{"id":"ws-1","name":"Workspace","grid_template_id":"1x1","panes":[],"created_at":1,"column_widths":[0.7,0.3],"row_heights_per_col":[[1.0],[1.0]]}"#,
        )
        .unwrap();
        assert!(workspace.column_divider_pins.is_none());
        assert!(workspace.row_divider_pins_per_col.is_none());

        workspace.column_divider_pins = Some(vec![true]);
        workspace.row_divider_pins_per_col = Some(vec![vec![], vec![]]);
        let serialized = serde_json::to_string(&workspace).unwrap();
        let restored: WorkspaceConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.column_divider_pins, Some(vec![true]));
        assert_eq!(
            restored.row_divider_pins_per_col,
            Some(vec![vec![], vec![]])
        );
        assert_eq!(restored.column_widths, Some(vec![0.7, 0.3]));
    }

    /// A pin list that is longer than one axis is still stored verbatim: the
    /// frontend decides what is believable, Rust only carries the value.
    #[test]
    fn workspace_divider_pins_are_stored_verbatim() {
        let workspace: WorkspaceConfig = serde_json::from_str(
            r#"{"id":"ws-1","name":"Workspace","grid_template_id":"1x1","panes":[],"created_at":1,"column_divider_pins":[true,false,true],"row_divider_pins_per_col":[[false,true]]}"#,
        )
        .unwrap();

        assert_eq!(
            workspace.column_divider_pins,
            Some(vec![true, false, true])
        );
        assert_eq!(
            workspace.row_divider_pins_per_col,
            Some(vec![vec![false, true]])
        );
    }

    #[test]
    fn pinned_tab_id_round_trip() {
        let pane: PaneConfig = serde_json::from_str(
            r#"{"agent_id":"shell-starter","label":null,"cwd":null,"active_tab_id":"tab-1","pinned_tab_id":"tab-2"}"#,
        )
        .unwrap();

        assert_eq!(pane.pinned_tab_id.as_deref(), Some("tab-2"));

        let serialized = serde_json::to_string(&pane).unwrap();
        let restored: PaneConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.pinned_tab_id.as_deref(), Some("tab-2"));
    }

    #[test]
    fn pinned_tab_id_defaults_to_none_when_absent() {
        let pane: PaneConfig =
            serde_json::from_str(r#"{"agent_id":"shell-starter","label":null,"cwd":null}"#)
                .unwrap();

        assert!(pane.pinned_tab_id.is_none());

        let serialized = serde_json::to_string(&pane).unwrap();
        let restored: PaneConfig = serde_json::from_str(&serialized).unwrap();
        assert!(restored.pinned_tab_id.is_none());
    }

    #[test]
    fn suppressed_agent_sessions_round_trip() {
        let pane: PaneConfig = serde_json::from_str(
            r#"{"agent_id":"shell-starter","label":null,"cwd":null,"suppressed_agent_sessions":[{"agent_kind":"claude","agent_session_id":"parked-session","claude_session_id":"parked-session"}]}"#,
        )
        .unwrap();

        let parked = &pane.suppressed_agent_sessions.as_ref().unwrap()[0];
        assert_eq!(parked.agent_kind, "claude");
        assert_eq!(parked.agent_session_id, "parked-session");
        assert_eq!(parked.claude_session_id.as_deref(), Some("parked-session"));

        let serialized = serde_json::to_string(&pane).unwrap();
        let restored: PaneConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(
            restored
                .suppressed_agent_sessions
                .as_ref()
                .and_then(|values| values.first())
                .map(|value| value.agent_session_id.as_str()),
            Some("parked-session")
        );

        let tab: PaneTabConfig = serde_json::from_str(
            r#"{"agent_id":"shell-starter","suppressed_agent_sessions":[{"agent_kind":"codex","agent_session_id":"parked-tab"}]}"#,
        )
        .unwrap();
        let serialized_tab = serde_json::to_string(&tab).unwrap();
        let restored_tab: PaneTabConfig = serde_json::from_str(&serialized_tab).unwrap();
        assert_eq!(
            restored_tab
                .suppressed_agent_sessions
                .as_ref()
                .and_then(|values| values.first())
                .map(|value| value.agent_session_id.as_str()),
            Some("parked-tab")
        );
    }

    #[test]
    fn pane_tab_turn_marks_default_when_absent() {
        let tab: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"shell-starter"}"#).unwrap();
        assert!(tab.turn_marks.is_none());

        let serialized = serde_json::to_string(&tab).unwrap();
        assert!(
            !serialized.contains("turn_marks"),
            "empty turn_marks must stay omitted: {serialized}"
        );
    }

    #[test]
    fn pane_tab_turn_marks_round_trip() {
        let tab: PaneTabConfig = serde_json::from_str(
            r#"{"agent_id":"shell-starter","turn_marks":[{"label":"hello","at":1700000000000,"lines_from_bottom":4}]}"#,
        )
        .unwrap();
        let marks = tab.turn_marks.as_ref().unwrap();
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].label, "hello");
        assert_eq!(marks[0].at, 1_700_000_000_000);
        assert_eq!(marks[0].lines_from_bottom, 4_i64);

        let restored: PaneTabConfig = serde_json::from_str(&serde_json::to_string(&tab).unwrap()).unwrap();
        assert_eq!(restored.turn_marks, tab.turn_marks);
    }

    #[test]
    fn web_pane_tab_type_and_preset_round_trip() {
        let tab: PaneTabConfig = serde_json::from_str(
            r#"{"agent_id":"web","label":"ChatGPT","type":"web","preset_id":"chatgpt"}"#,
        )
        .unwrap();
        assert_eq!(tab.r#type.as_deref(), Some("web"));
        assert_eq!(tab.preset_id.as_deref(), Some("chatgpt"));

        let serialized = serde_json::to_string(&tab).unwrap();
        let restored: PaneTabConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.r#type.as_deref(), Some("web"));
        assert_eq!(restored.preset_id.as_deref(), Some("chatgpt"));

        let legacy: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"shell-starter"}"#).unwrap();
        assert!(legacy.preset_id.is_none());
    }

    #[test]
    fn display_names_round_trip_without_replacing_control_labels() {
        let legacy: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"shell-starter","label":"toolx-test-1"}"#).unwrap();
        assert!(legacy.display_name.is_none());
        assert!(legacy.display_name_source.is_none());
        let named: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"shell-starter","label":"toolx-test-1","display_name":"検査","display_name_source":"auto"}"#).unwrap();
        let restored: PaneTabConfig = serde_json::from_str(&serde_json::to_string(&named).unwrap()).unwrap();
        assert_eq!(restored.label.as_deref(), Some("toolx-test-1"));
        assert_eq!(restored.display_name.as_deref(), Some("検査"));
        assert_eq!(restored.display_name_source.as_deref(), Some("auto"));
    }

    #[test]
    fn browser_tab_transfer_metadata_round_trips_and_defaults() {
        let json = r#"{"agent_id":"shell-starter","type":"browser","html_path":"C:/preview.html","source_path":"C:/source.pdf","source_kind":"pdf","preview_path":"C:/preview.pdf"}"#;
        let tab: PaneTabConfig = serde_json::from_str(json).unwrap();
        let restored: PaneTabConfig = serde_json::from_str(&serde_json::to_string(&tab).unwrap()).unwrap();
        assert_eq!(restored.r#type.as_deref(), Some("browser"));
        assert_eq!(restored.html_path.as_deref(), Some("C:/preview.html"));
        assert_eq!(restored.source_path.as_deref(), Some("C:/source.pdf"));
        assert_eq!(restored.source_kind.as_deref(), Some("pdf"));
        assert_eq!(restored.preview_path.as_deref(), Some("C:/preview.pdf"));
        let legacy: PaneTabConfig = serde_json::from_str(r#"{"agent_id":"shell-starter"}"#).unwrap();
        assert!(legacy.html_path.is_none());
        assert!(legacy.source_path.is_none());
        assert!(legacy.source_kind.is_none());
        assert!(legacy.preview_path.is_none());
    }
}

#[cfg(test)]
mod maximized_window_compatibility_tests {
    use super::{WindowFrameConfig, WindowGroupConfig};
    use serde::{Deserialize, Serialize};

    // The exact v0.83.0 window group, without the new optional field.
    #[derive(Serialize, Deserialize)]
    struct OldWindowGroup {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decorated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_tearout: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame: Option<WindowFrameConfig>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_workspace_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_pane_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_tab_id: Option<String>,
    }

    #[test]
    fn old_window_group_defaults_maximized_and_round_trips_without_new_field() {
        let old = r#"{"label":"mycmux-w2","decorated":false,"native_tearout":true,"frame":{"x":10.0,"y":20.0,"width":400.0,"height":300.0},"active_workspace_id":"ws","active_pane_id":"pane","active_tab_id":"tab"}"#;
        let new: WindowGroupConfig = serde_json::from_str(old).unwrap();
        assert_eq!(new.maximized, None);
        let serialized = serde_json::to_string(&new).unwrap();
        assert!(!serialized.contains("maximized"));
        let old_again: OldWindowGroup = serde_json::from_str(&serialized).unwrap();
        assert_eq!(serde_json::to_value(old_again).unwrap(), serde_json::from_str::<serde_json::Value>(old).unwrap());
    }

    #[test]
    fn maximized_group_survives_new_round_trip_and_old_reader_ignores_only_the_flag() {
        let input = r#"{"label":"mycmux-w2","decorated":false,"native_tearout":true,"maximized":true,"frame":{"x":10.0,"y":20.0,"width":400.0,"height":300.0},"active_workspace_id":"ws","active_pane_id":"pane","active_tab_id":"tab"}"#;
        let new: WindowGroupConfig = serde_json::from_str(input).unwrap();
        let serialized = serde_json::to_string(&new).unwrap();
        let new_again: WindowGroupConfig = serde_json::from_str(&serialized).unwrap();
        assert_eq!(new, new_again);
        assert_eq!(new_again.maximized, Some(true));
        let old: OldWindowGroup = serde_json::from_str(&serialized).unwrap();
        let downgraded: WindowGroupConfig = serde_json::from_str(&serde_json::to_string(&old).unwrap()).unwrap();
        let mut expected = new;
        expected.maximized = None;
        assert_eq!(downgraded, expected);
    }
}


#[cfg(test)]
mod account_homes_storage_tests {
    use super::*;
    #[test]
    fn account_homes_storage_scrubs_every_home_alias_on_read_and_write_but_keeps_only_the_account_id() {
        let mut forged=HashMap::from([("KEEP".to_string(),"kept".to_string())]);
        let keys=crate::cli_accounts::account_homes::HOME_ENV_KEYS.iter().copied().chain(["CLAUDE_CODE_OAUTH_TOKEN","MYCMUX_LAUNCH_ACCOUNT"]);
        for key in keys { forged.insert(key.to_string(),"fixture-sensitive".into()); forged.insert(key.to_ascii_lowercase(),"fixture-sensitive".into()); }
        let source=serde_json::json!({"agent_id":"codex","agent_account_id":"codex-fixture","launch_env":forged});
        let mut tab:PaneTabConfig=serde_json::from_value(source.clone()).unwrap();
        let mut pane:PaneConfig=serde_json::from_value(source).unwrap();
        let expected=Some(HashMap::from([("KEEP".into(),"kept".into())]));
        assert_eq!(tab.launch_env,expected); assert_eq!(pane.launch_env,expected);
        assert_eq!(tab.agent_account_id.as_deref(),Some("codex-fixture"));
        tab.launch_env=Some(forged.clone()); pane.launch_env=Some(forged); pane.tabs=Some(vec![tab.clone()]);
        for serialized in [serde_json::to_string(&tab).unwrap(),serde_json::to_string(&pane).unwrap()] {
            assert!(!serialized.contains("fixture-sensitive")); assert!(serialized.contains("codex-fixture"));
            let restored:PaneTabConfig=serde_json::from_str(&serde_json::to_string(&tab).unwrap()).unwrap();
            assert_eq!(restored.launch_env,expected); assert_eq!(restored.agent_account_id,tab.agent_account_id);
        }
        let legacy:PaneTabConfig=serde_json::from_str(r#"{"agent_id":"codex"}"#).unwrap(); assert_eq!(legacy.agent_account_id,None);
    }
}
