use super::{
    next_429_backoff_ms, NamedWindow, ProfileUsage, UsageProvider, UsageRowState, WindowStat,
    ERROR_DEFERRED, ERROR_RATE_LIMITED, USAGE_CACHE_TTL_MS,
};
use chrono::{DateTime, FixedOffset, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Mutex as SnapshotMutex;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const LOAD_PROJECT: &str = "loadCodeAssist";
const FETCH_MODELS: &str = "fetchAvailableModels";
const CACHE_TTL: Duration = Duration::from_millis(USAGE_CACHE_TTL_MS as u64);
const DENIAL_PROBE_INTERVAL: Duration = Duration::from_secs(30 * 60);
const AGY_REFRESH_INTERVAL: Duration = Duration::from_secs(10 * 60);
const AGY_REFRESH_TIMEOUT: Duration = Duration::from_secs(60);
const EXPIRED_CODE: &str = "usage.error.gemini_expired";
const DENIED_CODE: &str = "usage.error.gemini_denied";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UsageError {
    Expired,
    Denied,
    NotSignedIn,
    ReadCredentials,
    Unsupported,
    Fetch,
    NoUsage,
    RateLimited,
}

impl UsageError {
    fn row(self, email: Option<String>, now: DateTime<Utc>) -> ProfileUsage {
        let (state, code) = match self {
            Self::Expired => (UsageRowState::WaitForCli, EXPIRED_CODE),
            Self::Denied => (UsageRowState::Error, DENIED_CODE),
            Self::NotSignedIn => (
                UsageRowState::NeedsRelogin,
                "usage.error.gemini_not_signed_in",
            ),
            Self::ReadCredentials => (UsageRowState::Error, "usage.error.gemini_credentials"),
            Self::Unsupported => (UsageRowState::Unsupported, "usage.error.gemini_unsupported"),
            Self::Fetch => (UsageRowState::Error, "usage.error.gemini_fetch"),
            Self::NoUsage => (UsageRowState::Error, "usage.error.gemini_no_usage"),
            Self::RateLimited => (UsageRowState::Cooldown, ERROR_RATE_LIMITED),
        };
        let mut row = usage_row(email, now);
        row.state = state;
        row.error_code = Some(code.into());
        row
    }
}

#[derive(Deserialize)]
pub(crate) struct Credentials {
    token: AccessToken,
    id_token_email: Option<String>,
}

impl Credentials {
    fn email(&self) -> Option<String> {
        self.id_token_email.as_ref().filter(|email| !email.trim().is_empty()).cloned()
    }
}

#[derive(Deserialize)]
struct AccessToken {
    access_token: String,
    expiry: DateTime<FixedOffset>,
}

#[cfg(any(windows, test))]
pub(crate) fn parse_credentials(blob: &[u8]) -> Result<Credentials, UsageError> {
    let credentials: Credentials =
        serde_json::from_slice(blob).map_err(|_| UsageError::ReadCredentials)?;
    if credentials.token.access_token.trim().is_empty() {
        return Err(UsageError::ReadCredentials);
    }
    Ok(credentials)
}

#[cfg(windows)]
fn read_credentials() -> Result<Credentials, UsageError> {
    use windows::core::{w, HRESULT};
    use windows::Win32::Foundation::ERROR_NOT_FOUND;
    use windows::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };

    // CredReadW owns the allocation until CredFree. Parse only the fields
    // needed for this read and never retain the raw credential or refresh token.
    struct Credential(*mut CREDENTIALW);
    impl Drop for Credential {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CredFree(self.0.cast()) };
            }
        }
    }
    let mut credential = Credential(std::ptr::null_mut());
    unsafe {
        CredReadW(
            w!("gemini:antigravity"),
            CRED_TYPE_GENERIC,
            0,
            &mut credential.0,
        )
    }
    .map_err(|error| {
        if error.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) {
            UsageError::NotSignedIn
        } else {
            UsageError::ReadCredentials
        }
    })?;
    let value = unsafe { credential.0.as_ref() }.ok_or(UsageError::ReadCredentials)?;
    if value.CredentialBlob.is_null() || value.CredentialBlobSize == 0 {
        return Err(UsageError::ReadCredentials);
    }
    let blob = unsafe {
        std::slice::from_raw_parts(value.CredentialBlob, value.CredentialBlobSize as usize)
    };
    parse_credentials(blob)
}

#[cfg(not(windows))]
fn read_credentials() -> Result<Credentials, UsageError> {
    Err(UsageError::Unsupported)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RefreshOutcome {
    Success,
    Failed,
    #[cfg(any(windows, test))]
    TimedOut,
}

#[cfg(windows)]
async fn run_agy_models(program: &Path, timeout: Duration) -> RefreshOutcome {
    use crate::util::process::CREATE_NO_WINDOW;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    let mut command = std::process::Command::new(program);
    command.arg("models")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let Ok(mut child) = command.spawn() else { return RefreshOutcome::Failed };
    match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) if status.success() => RefreshOutcome::Success,
        Ok(_) => RefreshOutcome::Failed,
        Err(_) => {
            let _ = child.kill().await;
            RefreshOutcome::TimedOut
        }
    }
}

/// `agy usage --json`: the same groups and limits agy's own /quota shows.
#[cfg(windows)]
async fn run_agy_usage(program: &Path, timeout: Duration) -> Result<Vec<u8>, UsageError> {
    use crate::util::process::CREATE_NO_WINDOW;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    let mut command = std::process::Command::new(program);
    command.args(["usage", "--json"])
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let child = command.spawn().map_err(|_| UsageError::Fetch)?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) if output.status.success() => Ok(output.stdout),
        _ => Err(UsageError::Fetch),
    }
}

pub(crate) fn parse_agy_usage(output: &[u8]) -> Result<Vec<NamedWindow>, UsageError> {
    let report: Value = serde_json::from_slice(output).map_err(|_| UsageError::Fetch)?;
    if report["status"].as_str() != Some("SUCCESS") {
        return Err(UsageError::Fetch);
    }
    let groups = report["command"]["data"]["groups"].as_array().ok_or(UsageError::Fetch)?;
    let mut windows = Vec::new();
    for group in groups {
        let first = windows.len();
        let name = group["name"].as_str().unwrap_or_default();
        let gemini = name.to_ascii_lowercase().contains("gemini");
        let short = if gemini {
            "Gemini"
        } else if name.to_ascii_lowercase().contains("claude") {
            "Claude"
        } else {
            name.trim()
        };
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let Some(remaining) = bucket["remaining_fraction"].as_f64().filter(|f| (0.0..=1.0).contains(f)) else {
                continue;
            };
            let span = match bucket["window"].as_str() {
                Some("5h") => "5h",
                Some("weekly") => "7d",
                _ => continue,
            };
            let key = format!("{short} {span}");
            // agy reports an untouched limit with the Unix epoch as its reset.
            let resets_at = bucket["reset_time"].as_str()
                .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
                .filter(|time| time.timestamp() > 0)
                .map(|time| time.with_timezone(&Utc).to_rfc3339())
                .unwrap_or_default();
            windows.push(NamedWindow { key, window: WindowStat { pct: (1.0 - remaining) * 100.0, resets_at } });
        }
        // Each group reads week first, then five hours (as agy's /quota).
        windows[first..].sort_by_key(|named| !named.key.ends_with(" 7d"));
    }
    if windows.is_empty() {
        return Err(UsageError::NoUsage);
    }
    Ok(windows)
}

pub(crate) trait Source {
    fn now(&self) -> DateTime<Utc> { Utc::now() }

    fn credentials(&self) -> Result<Credentials, UsageError>;

    fn refresh_program(&self) -> Option<PathBuf> { None }

    fn refresh(&self, _program: &Path, _timeout: Duration) -> impl Future<Output = RefreshOutcome> + Send {
        std::future::ready(RefreshOutcome::Failed)
    }

    fn post(
        &self,
        method: &'static str,
        token: &str,
        body: Value,
    ) -> impl Future<Output = Result<Value, UsageError>> + Send;

    /// The agy that can report the account's group quotas (`agy usage`).
    /// Without one the per-model quotas are read over HTTP.
    fn usage_program(&self) -> Option<PathBuf> { None }

    fn usage_report(&self, _program: &Path, _timeout: Duration) -> impl Future<Output = Result<Vec<u8>, UsageError>> + Send {
        std::future::ready(Err(UsageError::Fetch))
    }
}

pub(crate) struct Antigravity;

impl Source for Antigravity {
    fn credentials(&self) -> Result<Credentials, UsageError> {
        read_credentials()
    }

    #[cfg(windows)]
    fn refresh_program(&self) -> Option<PathBuf> {
        let installed = std::env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("agy/bin/agy.exe"));
        installed.into_iter().chain(
            std::env::var_os("PATH").iter()
                .flat_map(std::env::split_paths)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join("agy.exe")),
        ).find(|path| path.is_absolute() && path.is_file())
    }

    #[cfg(windows)]
    fn usage_program(&self) -> Option<PathBuf> {
        self.refresh_program()
    }

    #[cfg(windows)]
    async fn usage_report(&self, program: &Path, timeout: Duration) -> Result<Vec<u8>, UsageError> {
        let started = Instant::now();
        let report = run_agy_usage(program, timeout).await;
        crate::diag::log(&format!(
            "[usage] gemini agy usage ok={} elapsed_secs={:.3}", report.is_ok(), started.elapsed().as_secs_f64(),
        ));
        report
    }

    #[cfg(windows)]
    async fn refresh(&self, program: &Path, timeout: Duration) -> RefreshOutcome {
        let started = Instant::now();
        let outcome = run_agy_models(program, timeout).await;
        let result = match outcome {
            RefreshOutcome::Success => "success",
            RefreshOutcome::Failed => "failed",
            RefreshOutcome::TimedOut => "timeout",
        };
        crate::diag::log(&format!("[usage] gemini agy refresh result={result} elapsed_secs={:.3}", started.elapsed().as_secs_f64()));
        outcome
    }

    async fn post(
        &self,
        method: &'static str,
        token: &str,
        body: Value,
    ) -> Result<Value, UsageError> {
        static HTTP: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
        let client = HTTP
            .get_or_init(|| {
                reqwest::Client::builder()
                    .timeout(Duration::from_secs(5))
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .ok()
            })
            .as_ref()
            .ok_or(UsageError::Fetch)?;
        let response = client
            .post(quota_url(method))
            .header(reqwest::header::USER_AGENT, client_user_agent(std::env::consts::OS, std::env::consts::ARCH))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .map_err(|_| UsageError::Fetch)?;
        // Method and status only: never the token, account or project.
        crate::diag::log(&format!("[usage] gemini {method} status={}", response.status().as_u16()));
        if !response.status().is_success() {
            return Err(http_error(response.status()));
        }
        response.json().await.map_err(|_| UsageError::Fetch)
    }
}

/// The host agy itself uses for these methods with the same login (its logs,
/// 2026-12-02). The production `cloudcode-pa` host refused mycmux with 403.
pub(crate) const QUOTA_HOST: &str = "https://daily-cloudcode-pa.googleapis.com";

pub(crate) fn quota_url(method: &str) -> String {
    format!("{QUOTA_HOST}/v1internal:{method}")
}

/// The agy version read with `agy --version` on 2026-12-03.
const AGY_CLIENT_VERSION: &str = "1.5.22";

/// Without an `antigravity/` User-Agent the host treats the request as an
/// unsupported client: loadCodeAssist returns no project and
/// fetchAvailableModels answers 403 (real login, 2026-12-03).
pub(crate) fn client_user_agent(os: &str, arch: &str) -> String {
    let os = if os == "macos" { "darwin" } else { os };
    let arch = match arch { "x86_64" => "amd64", "aarch64" => "arm64", other => other };
    format!("antigravity/{AGY_CLIENT_VERSION} {os}/{arch}")
}

fn http_error(status: reqwest::StatusCode) -> UsageError {
    match status {
        reqwest::StatusCode::UNAUTHORIZED => UsageError::Expired,
        reqwest::StatusCode::FORBIDDEN => UsageError::Denied,
        reqwest::StatusCode::TOO_MANY_REQUESTS => UsageError::RateLimited,
        _ => UsageError::Fetch,
    }
}

fn project_id(loaded: &Value) -> Option<&str> {
    let project = loaded.get("cloudaicompanionProject")?;
    project
        .as_str()
        .or_else(|| project.get("id")?.as_str())
        .filter(|id| !id.trim().is_empty())
}

fn check_expiry(expiry: DateTime<FixedOffset>, now: DateTime<Utc>) -> Result<(), UsageError> {
    if expiry <= now { Err(UsageError::Expired) } else { Ok(()) }
}

async fn fetch_windows(
    source: &impl Source,
    token: &AccessToken,
    now: &impl Fn() -> DateTime<Utc>,
) -> Result<Vec<NamedWindow>, UsageError> {
    check_expiry(token.expiry, now())?;
    if let Some(program) = source.usage_program() {
        // The per-model quotas over HTTP are not the limits agy enforces (a
        // Google AI Ultra login read 0% everywhere while agy showed 10% used).
        // agy may refresh its token while it runs, so a switch waits for it.
        let _credential = crate::cli_accounts::gemini::CREDENTIAL_LOCK.lock().await;
        return parse_agy_usage(&source.usage_report(&program, AGY_REFRESH_TIMEOUT).await?);
    }
    let body = match source
        .post(
            LOAD_PROJECT,
            &token.access_token,
            json!({"metadata": {"ideType": "ANTIGRAVITY"}}),
        )
        .await
    {
        Ok(loaded) => project_id(&loaded).map_or_else(|| json!({}), |id| json!({"project": id})),
        Err(error @ (UsageError::Expired | UsageError::RateLimited)) => return Err(error),
        Err(_) => json!({}),
    };
    check_expiry(token.expiry, now())?;
    parse_windows(&source.post(FETCH_MODELS, &token.access_token, body).await?)
}

fn model_group(id: &str) -> Option<usize> {
    if id.starts_with("tab_") || id.starts_with("chat_") {
        None
    } else if id.starts_with("claude-") {
        Some(2)
    } else if id.contains("flash") {
        Some(1)
    } else if id.starts_with("gemini-4-")
        || id.starts_with("gemini-pro-orchestrator")
        || id == "gemini-2.5-pro"
    {
        Some(0)
    } else {
        None
    }
}

fn parse_windows(response: &Value) -> Result<Vec<NamedWindow>, UsageError> {
    let models = response
        .get("models")
        .and_then(Value::as_object)
        .ok_or(UsageError::Fetch)?;
    let mut groups: [Option<(f64, Option<DateTime<Utc>>)>; 3] = [None; 3];
    for (id, model) in models {
        let Some(group) = model_group(id) else {
            continue;
        };
        let quota = &model["quotaInfo"];
        let Some(remaining) = quota["remainingFraction"]
            .as_f64()
            .filter(|f| (0.0..=1.0).contains(f))
        else {
            continue;
        };
        let reset = quota["resetTime"]
            .as_str()
            .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
            .map(|time| time.with_timezone(&Utc));
        let selected = &mut groups[group];
        // Equally constrained models may reset at different times. Use the
        // latest known reset for those models, when all known limits reset.
        if selected.is_none_or(|(previous, previous_reset)| {
            remaining < previous || (remaining == previous && reset > previous_reset)
        }) {
            *selected = Some((remaining, reset));
        }
    }
    let windows: Vec<_> = ["Pro", "Flash", "Claude"]
        .into_iter()
        .zip(groups)
        .filter_map(|(label, group)| {
            let (remaining, reset) = group?;
            Some(NamedWindow {
                key: label.into(),
                window: WindowStat {
                    pct: (1.0 - remaining) * 100.0,
                    resets_at: reset.map(|time| time.to_rfc3339()).unwrap_or_default(),
                },
            })
        })
        .collect();
    if windows.is_empty() {
        return Err(UsageError::NoUsage);
    }
    Ok(windows)
}

fn usage_row(email: Option<String>, now: DateTime<Utc>) -> ProfileUsage {
    ProfileUsage {
        profile_id: "live:gemini".into(),
        provider: UsageProvider::Gemini,
        label: "Gemini".into(),
        email,
        plan: None,
        subscription: None,
        registered: false,
        is_active: false,
        needs_relogin: false,
        state: UsageRowState::Ok,
        five_hour: None,
        seven_day: None,
        seven_day_sonnet: None,
        seven_day_opus: None,
        model_windows: Vec::new(),
        reset_tickets: None,
        error_code: None,
        token_owner_email: None,
        retry_at: None,
        fetched_at: now.to_rfc3339(),
    }
}

fn waiting_row(email: Option<String>, now: DateTime<Utc>, retry_at: Option<DateTime<Utc>>) -> ProfileUsage {
    if let Some(retry_at) = retry_at {
        let mut row = UsageError::RateLimited.row(email, now);
        row.retry_at = Some(retry_at.to_rfc3339());
        row
    } else {
        let mut row = usage_row(email, now);
        row.state = UsageRowState::Cooldown;
        row.error_code = Some(ERROR_DEFERRED.into());
        row
    }
}

pub(crate) fn unsupported_row(now: DateTime<Utc>) -> ProfileUsage {
    UsageError::Unsupported.row(None, now)
}

#[derive(Clone)]
pub(crate) struct UsageSnapshot {
    revision: u64,
    row: ProfileUsage,
    expiry: Option<DateTime<FixedOffset>>,
    fresh_until: Instant,
}

impl UsageSnapshot {
    pub(crate) fn expired_since_fetch(&self, now: DateTime<Utc>) -> bool {
        // A denial describes the account's access, regardless of token expiry.
        self.row.error_code.as_deref() != Some(DENIED_CODE)
            && self.expiry.is_some_and(|expiry| expiry <= now)
    }

    pub(crate) fn report_at(self, now: DateTime<Utc>) -> (u64, ProfileUsage) {
        // Expiry advances the report revision within the same snapshot. A
        // delayed report of its quota must not overwrite that expired row.
        let revision = self.revision * 2;
        if self.expired_since_fetch(now) {
            (revision + 1, UsageError::Expired.row(self.row.email, now))
        } else {
            (revision, self.row)
        }
    }
}

struct PermissionDenial {
    email: Option<String>,
    recovery_attempted: bool,
    // None until the fetch reports a 403 after any first recovery.
    next_probe_at: Option<Instant>,
}

#[derive(Default)]
struct FetchSchedule {
    next_request_at: Option<Instant>,
    backoff_ms: Option<i64>,
    // Only a current HTTP 429 wait has a resume time in the report.
    retry_at: Option<DateTime<Utc>>,
    last_refresh_attempt: Option<Instant>,
    denial: Option<PermissionDenial>,
}

impl FetchSchedule {
    fn observe_email(&mut self, email: Option<&str>) {
        if self.denial.as_ref().is_some_and(|denial| denial.email.as_deref() != email) {
            self.denial = None;
            // The rejected account's request interval must not delay its
            // replacement. Keep any wait requested by the server.
            if self.retry_at.is_none() {
                self.next_request_at = None;
            }
        }
    }

    async fn refresh_credentials(&mut self, source: &impl Source) -> Option<Credentials> {
        if self.last_refresh_attempt.is_some_and(|last| last.elapsed() < AGY_REFRESH_INTERVAL) {
            return None;
        }
        let program = source.refresh_program()?;
        // The schedule lock stays held across the attempt. Set the clock before
        // starting agy so a failed or cancelled attempt also uses the interval.
        self.last_refresh_attempt = Some(Instant::now());
        if let Some(denial) = self.denial.as_mut() {
            denial.recovery_attempted = true;
        }
        // A Gemini account switch waits for this agy (bounded by the timeout),
        // so agy cannot write the previous account back after the switch.
        let _credential = crate::cli_accounts::gemini::CREDENTIAL_LOCK.lock().await;
        if source.refresh(&program, AGY_REFRESH_TIMEOUT).await != RefreshOutcome::Success {
            return None;
        }
        source.credentials().ok()
    }

    fn finish(&mut self, result: &Result<Vec<NamedWindow>, UsageError>, now: DateTime<Utc>) -> Instant {
        self.retry_at = None;
        if matches!(result, Err(UsageError::NoUsage)) {
            self.backoff_ms = None;
            // Empty quotas permit an immediate retry only outside a denial.
            if self.denial.is_none() {
                self.next_request_at = None;
            }
            return self.next_request_at.unwrap_or_else(Instant::now);
        }
        let delay = match result {
            Err(UsageError::RateLimited) => {
                let backoff = next_429_backoff_ms(self.backoff_ms);
                self.backoff_ms = Some(backoff);
                self.retry_at = Some(now + chrono::TimeDelta::milliseconds(backoff));
                Duration::from_millis(backoff as u64)
            }
            result => {
                if result.is_ok() { self.backoff_ms = None; }
                CACHE_TTL
            }
        };
        let next_request_at = Instant::now() + delay;
        self.next_request_at = Some(next_request_at);
        next_request_at
    }
}

#[derive(Default)]
pub(crate) struct UsageCache {
    schedule: Mutex<FetchSchedule>,
    // A switch can read the last completed report while a poll is awaiting IO.
    latest: SnapshotMutex<Option<UsageSnapshot>>,
}

impl UsageCache {
    pub(crate) fn snapshot(&self) -> Option<UsageSnapshot> {
        self.latest.lock().unwrap_or_else(|error| error.into_inner()).clone()
    }

    fn remember(
        &self, row: ProfileUsage, expiry: Option<DateTime<FixedOffset>>, fresh_until: Instant,
    ) -> UsageSnapshot {
        let mut latest = self.latest.lock().unwrap_or_else(|error| error.into_inner());
        let snapshot = UsageSnapshot {
            revision: latest.as_ref().map_or(1, |entry| entry.revision + 1),
            row, expiry, fresh_until,
        };
        *latest = Some(snapshot.clone());
        snapshot
    }

    pub(crate) async fn fetch_snapshot_with(
        &self,
        source: &impl Source,
        now: impl Fn() -> DateTime<Utc>,
        explicit: bool,
    ) -> UsageSnapshot {
        let mut schedule = self.schedule.lock().await;
        let cached = self.snapshot();
        // Read credentials while a denial is remembered so a changed login
        // is detected even when the denied row is still fresh.
        if !explicit && schedule.denial.is_none() {
            let current = now();
            if let Some(entry) = cached.as_ref().filter(|entry| {
                Instant::now() < entry.fresh_until && entry.expiry.is_none_or(|expiry| expiry > current)
            }) {
                return entry.clone();
            }
        }

        let mut credentials = match source.credentials() {
            Ok(credentials) => credentials,
            Err(error) => return self.remember(error.row(None, now()), None, Instant::now() + CACHE_TTL),
        };
        let mut may_refresh = true;
        let mut refreshed_login = None;
        loop {
            let current = now();
            let expiry = credentials.token.expiry;
            let email = credentials.email();
            schedule.observe_email(email.as_deref());
            let remembered_denial = schedule.denial.as_ref()
                .is_some_and(|denial| denial.next_probe_at.is_some());
            let (result, fresh_until) = if check_expiry(expiry, current).is_err() {
                if remembered_denial && !explicit {
                    let row = UsageError::Denied.row(email, current);
                    return self.remember(row, Some(expiry), Instant::now() + CACHE_TTL);
                }
                (Err(UsageError::Expired), Instant::now() + CACHE_TTL)
            } else {
                let request_time = Instant::now();
                if let Some(next_request_at) = schedule.next_request_at.filter(|next| request_time < *next) {
                    if let Some(entry) = cached.as_ref().filter(|entry| entry.expiry == Some(expiry) && entry.row.email == email) {
                        return entry.clone();
                    }
                    let row = if remembered_denial && schedule.retry_at.is_none() {
                        UsageError::Denied.row(email, current)
                    } else {
                        waiting_row(email, current, schedule.retry_at)
                    };
                    return self.remember(row, Some(expiry), next_request_at);
                }
                if let Some(next_probe_at) = schedule.denial.as_mut()
                    .and_then(|denial| denial.next_probe_at.as_mut())
                {
                    if !explicit && request_time < *next_probe_at {
                        let row = UsageError::Denied.row(email, current);
                        return self.remember(row, Some(expiry), *next_probe_at);
                    }
                    *next_probe_at = request_time + DENIAL_PROBE_INTERVAL;
                }

                // Reserve the minimum interval even if the caller drops this future.
                schedule.next_request_at = Some(request_time + CACHE_TTL);
                schedule.retry_at = None;
                let result = fetch_windows(source, &credentials.token, &now).await;
                let current = now();
                let fresh_until = schedule.finish(&result, current);
                (check_expiry(expiry, current).and(result), fresh_until)
            };
            let refresh_for_denial = if matches!(result, Err(UsageError::Denied)) {
                let denial = schedule.denial.get_or_insert_with(|| PermissionDenial {
                    email: email.clone(),
                    recovery_attempted: refreshed_login.as_ref() == Some(&email),
                    next_probe_at: None,
                });
                !denial.recovery_attempted
            } else {
                false
            };
            let refresh_for_expiry =
                matches!(result, Err(UsageError::Expired)) && (!remembered_denial || explicit);
            if may_refresh && (refresh_for_denial || refresh_for_expiry) {
                may_refresh = false;
                let refreshed = schedule.refresh_credentials(source).await;
                // A denied probe has used this interval's request. The next
                // eligible probe reads the credentials agy just refreshed.
                let retry_this_fetch = !remembered_denial || refresh_for_expiry;
                if let Some(updated) = refreshed.filter(|updated| {
                    retry_this_fetch && check_expiry(updated.token.expiry, now()).is_ok()
                }) {
                    // Keep the login that prompted agy across this fetch's retry.
                    refreshed_login = Some(email);
                    credentials = updated;
                    // Keep the request floor and probe timing once a denial is
                    // recorded. Initial recovery can retry within this fetch.
                    if schedule.retry_at.is_none() && !remembered_denial {
                        schedule.next_request_at = None;
                    }
                    continue;
                }
            }
            let current = now();
            let row = match result {
                Ok(windows) => {
                    schedule.denial = None;
                    let mut row = usage_row(email, current);
                    row.model_windows = windows;
                    row
                }
                Err(UsageError::Denied) => {
                    if let Some(denial) = schedule.denial.as_mut() {
                        denial.next_probe_at = Some(Instant::now() + DENIAL_PROBE_INTERVAL);
                    }
                    UsageError::Denied.row(email, current)
                }
                Err(UsageError::RateLimited) => waiting_row(email, current, schedule.retry_at),
                Err(error) => error.row(email, current),
            };
            return self.remember(row, Some(expiry), fresh_until);
        }
    }
}

#[cfg(test)]
#[path = "oauth_gemini_tests.rs"]
mod tests;
