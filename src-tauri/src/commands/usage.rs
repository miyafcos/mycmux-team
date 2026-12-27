use chrono::{DateTime, Utc};
use std::sync::{Mutex, OnceLock};

use crate::cli_accounts::{
    claude::{self, ClaudePaths},
    codex::{self, CodexPaths},
    grok::{self, GrokPaths},
    token_owner::{self, OwnerCheck, TokenOwner},
    CliAccountProfile, CliLiveLogin, CliProvider, ForeignTokenOwner, SnapshotUpdate,
};
use crate::usage::{
    credentials, oauth_claude, oauth_codex, oauth_gemini, oauth_grok, refresh, AccountUsageReport, CachedWindows, Cooldown,
    ProfileUsage, UsageProvider, UsageRowState, UsageState, ERROR_DEFERRED, ERROR_RATE_LIMITED, USAGE_CACHE_TTL_MS,
};
use crate::usage::reset_tickets::{self, ResetTickets, CachedCredits, UnsettledReset};
use crate::usage::reset_tickets::{ResetStep, ResetTicketOutcome, ResetTicketOutcomeKind};
use tauri::Manager;
use crate::usage::subscription::{self, CachedSubscription, SubscriptionSource};

/// Ceiling on outbound requests per poll, counted separately for each provider
/// (see `RoundBudget`). Counted in requests, not rows: a row that has to
/// refresh spends two (refresh + usage), and one that refreshes after a 401
/// spends three. Anthropic rate-limits by IP, so the budget belongs to the
/// whole round rather than to each account. Rows that run out of budget go
/// first on the next round (see `deferred_priority`), so a long account list
/// rotates through instead of starving its tail.
const MAX_FETCH_PER_ROUND: usize = 12;
/// How old a row's last numbers may be and still stand in for a round that had
/// no budget left for it. A deferred row is served early next round (behind
/// only the logged-in accounts), so its numbers are normally one poll interval
/// (180s) old; the ceiling keeps a wake from sleep from passing hours-old
/// figures off as current.
const DEFERRED_STALE_MAX_MS: i64 = 600_000;
/// How old a remembered Claude status may be and still carry a press whose
/// own status check failed. A local bound, not Claude Code's (which keeps a
/// usable offer for as long as its limit lasts): the poll renews the status
/// every 180s, so an older one means several polls in a row have failed.
const REMEMBERED_STATUS_MAX_MS: i64 = 600_000;
const ERROR_FOREIGN_TOKEN: &str = "usage.error.foreign_token";
const ERROR_LIVE_TOKEN_FOREIGN: &str = "usage.error.live_token_foreign";
const ERROR_NEEDS_RELOGIN: &str = "usage.error.needs_relogin";
const ERROR_TOKEN_EXPIRED_ACTIVE: &str = "usage.error.token_expired_active";
const ERROR_CODEX_UNSUPPORTED: &str = "usage.error.codex_unsupported";
const ERROR_GROK_RELOGIN: &str = "usage.error.grok_relogin_required";
#[cfg(any(windows, test))]
const ERROR_GROK_RELOGIN_AFTER_SLEEP: &str = "usage.error.grok_relogin_after_sleep";
const ERROR_NETWORK: &str = "usage.error.network";
const ERROR_UPSTREAM: &str = "usage.error.upstream";
const ERROR_SNAPSHOT_UNAVAILABLE: &str = "usage.error.snapshot_unavailable";
const ERROR_SNAPSHOT_CONFLICT: &str = "usage.error.snapshot_conflict";

/// Anthropic rate-limits by IP, so a second 429 in the same round is evidence
/// about the address rather than about one account. Pausing the whole provider
/// at that point stops the remaining rows from spending the rate budget on
/// requests that are already known to fail.
const PROVIDER_PAUSE_THRESHOLD: usize = 2;

fn profile_cooldown_key(profile_id: &str) -> String {
    format!("profile:{profile_id}")
}

fn provider_cooldown_key(provider: CliProvider) -> String {
    match provider {
        CliProvider::Claude => "provider:claude".to_string(),
        CliProvider::Codex => "provider:codex".to_string(),
        CliProvider::Grok => "provider:grok".to_string(),
    }
}

#[derive(Clone)]
struct PlannedRow {
    profile_id: String,
    provider: CliProvider,
    label: String,
    email: Option<String>,
    plan: Option<String>,
    identity_key: Option<String>,
    registered: bool,
    is_active: bool,
    needs_relogin: bool,
    foreign_owner: Option<ForeignTokenOwner>,
}

fn planned_rows(profiles: &[CliAccountProfile], live: &[CliLiveLogin]) -> Vec<PlannedRow> {
    let mut rows = profiles
        .iter()
        .map(|profile| PlannedRow {
            profile_id: profile.id.clone(),
            provider: profile.provider,
            label: profile.label.clone(),
            email: profile.email.clone(),
            plan: profile.plan.clone(),
            identity_key: Some(profile.identity_key.clone()),
            registered: true,
            is_active: live.iter().any(|login| {
                login.provider == profile.provider
                    && login.present
                    && login.identity_key.as_deref() == Some(profile.identity_key.as_str())
            }),
            needs_relogin: profile.needs_relogin,
            foreign_owner: profile.foreign_token_owner.clone(),
        })
        .collect::<Vec<_>>();
    for login in live
        .iter()
        .filter(|login| login.present && login.matched_profile_id.is_none())
    {
        rows.push(PlannedRow {
            profile_id: match login.provider {
                CliProvider::Claude => "live:claude",
                CliProvider::Codex => "live:codex",
                CliProvider::Grok => "live:grok",
            }
            .into(),
            provider: login.provider,
            label: login.email.clone().unwrap_or_else(|| {
                match login.provider {
                    CliProvider::Claude => "Claude live login",
                    CliProvider::Codex => "Codex live login",
                    CliProvider::Grok => "Grok live login",
                }
                .into()
            }),
            email: login.email.clone(),
            plan: login.plan.clone(),
            identity_key: login.identity_key.clone(),
            registered: false,
            is_active: true,
            needs_relogin: false,
            foreign_owner: None,
        });
    }
    rows.sort_by(|left, right| {
        (provider_rank(left.provider), &left.label, &left.profile_id).cmp(&(
            provider_rank(right.provider),
            &right.label,
            &right.profile_id,
        ))
    });
    rows
}

fn provider_rank(provider: CliProvider) -> u8 {
    match provider {
        CliProvider::Claude => 0,
        CliProvider::Codex => 1,
        CliProvider::Grok => 2,
    }
}

fn profile_usage(
    row: &PlannedRow,
    state: UsageRowState,
    error_code: Option<&str>,
    retry_at: Option<String>,
) -> ProfileUsage {
    ProfileUsage {
        profile_id: row.profile_id.clone(),
        provider: UsageProvider::Cli(row.provider),
        label: row.label.clone(),
        email: row.email.clone(),
        plan: row.plan.clone(),
        subscription: None,
        registered: row.registered,
        is_active: row.is_active,
        needs_relogin: row.needs_relogin,
        state,
        five_hour: None,
        seven_day: None,
        seven_day_sonnet: None,
        seven_day_opus: None,
        model_windows: Vec::new(),
        reset_tickets: None,
        error_code: error_code.map(str::to_string),
        token_owner_email: None,
        retry_at,
        fetched_at: Utc::now().to_rfc3339(),
    }
}

async fn cached_profile_windows(
    state: &UsageState,
    profile_id: &str,
    now_ms: i64,
) -> Option<CachedWindows> {
    state
        .profile_usage_cache
        .lock()
        .await
        .get(profile_id)
        .filter(|cached| {
            !cached.invalidated
                && now_ms.saturating_sub(cached.fetched_at_ms) < USAGE_CACHE_TTL_MS
        })
        .cloned()
}

/// The last successful numbers regardless of age. A row in cooldown is not
/// allowed to ask for fresh ones, so an expired entry is still the best answer
/// it has.
async fn stale_profile_windows(state: &UsageState, profile_id: &str) -> Option<CachedWindows> {
    state
        .profile_usage_cache
        .lock()
        .await
        .get(profile_id)
        .cloned()
}

/// A cooldown pauses the asking, not the numbers: the row keeps the last
/// successful windows (with their original fetched_at, so the UI can date
/// them) instead of going blank for up to half an hour.
async fn cooldown_usage(
    state: &UsageState,
    row: &PlannedRow,
    retry_at: Option<String>,
) -> ProfileUsage {
    let usage = profile_usage(
        row,
        UsageRowState::Cooldown,
        Some(ERROR_RATE_LIMITED),
        retry_at,
    );
    match stale_profile_windows(state, &row.profile_id).await {
        Some(stale) => with_windows(usage, stale),
        None => usage,
    }
}

fn with_windows(mut usage: ProfileUsage, windows: CachedWindows) -> ProfileUsage {
    usage.five_hour = windows.five_hour;
    usage.seven_day = windows.seven_day;
    usage.seven_day_sonnet = windows.seven_day_sonnet;
    usage.seven_day_opus = windows.seven_day_opus;
    usage.model_windows = windows.model_windows;
    usage.reset_tickets = windows.reset_tickets;
    usage.fetched_at = rfc3339(windows.fetched_at_ms);
    usage
}

fn snapshot_text(
    base: &std::path::Path,
    profile_id: &str,
    provider: CliProvider,
) -> Result<String, String> {
    let text = std::fs::read_to_string(
        base.join("cli_account_snapshots")
            .join(format!("{profile_id}.json")),
    )
    .map_err(|_| ERROR_SNAPSHOT_UNAVAILABLE.to_string())?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| ERROR_SNAPSHOT_UNAVAILABLE.to_string())?;
    match provider {
        CliProvider::Claude => value
            .get("credentials_text")
            .and_then(serde_json::Value::as_str),
        CliProvider::Codex => value.get("auth_text").and_then(serde_json::Value::as_str),
        CliProvider::Grok => value.get("grok_auth_text").and_then(serde_json::Value::as_str),
    }
    .map(str::to_string)
    .ok_or_else(|| ERROR_SNAPSHOT_UNAVAILABLE.to_string())
}

fn token_source(row: &PlannedRow, base: &std::path::Path) -> Result<String, String> {
    if row.is_active || !row.registered {
        match row.provider {
            // On macOS Claude credentials may live in the login keychain.
            CliProvider::Claude => ClaudePaths::resolve()
                .ok()
                .and_then(|paths| claude::read_credentials(&paths)),
            CliProvider::Codex => CodexPaths::resolve()
                .ok()
                .and_then(|paths| std::fs::read_to_string(paths.auth).ok()),
            CliProvider::Grok => GrokPaths::resolve()
                .ok()
                .and_then(|paths| std::fs::read_to_string(paths.auth).ok()),
        }.ok_or_else(|| ERROR_SNAPSHOT_UNAVAILABLE.to_string())
    } else {
        snapshot_text(base, &row.profile_id, row.provider)
    }
}

// The Tauri wrapper and injected tests call the same command implementation.
// Only the test variant can redirect paths or endpoints; no extra IPC inputs
// or credential-path overrides are exposed in the product.
enum UsageApp {
    Native(tauri::AppHandle),
    #[cfg(test)]
    Test(TestUsageApp),
}

#[cfg(test)]
type GrokNoticeLookup = fn(
    &crate::cli_accounts::GrokHistory, &GrokPaths, &str, i64,
) -> Option<crate::usage::grok_keepalive::LoginNotice>;

#[cfg(test)]
struct TestUsageApp {
    base: std::path::PathBuf,
    claude: ClaudePaths,
    codex: CodexPaths,
    grok: GrokPaths,
    grok_notice: Option<GrokNoticeLookup>,
    endpoint: String,
}

impl UsageApp {
    fn data_dir(&self) -> Result<std::path::PathBuf, String> {
        match self {
            Self::Native(app) => app.path().app_data_dir().map(crate::test_profile::app_data_dir_from)
                .map_err(|error| error.to_string()),
            #[cfg(test)]
            Self::Test(test) => Ok(test.base.clone()),
        }
    }

    fn log(&self, context: &str, detail: &str) {
        match self {
            Self::Native(app) => crate::usage::log_oauth_failure(app, context, detail),
            #[cfg(test)]
            Self::Test(test) => crate::usage::log_oauth_failure_to(|| Some(test.base.clone()), context, detail),
        }
    }

    fn accounts(&self, base: &std::path::Path) -> Result<crate::cli_accounts::CliAccountsSnapshot, String> {
        match self {
            Self::Native(_) => crate::cli_accounts::list_resolved(base),
            #[cfg(test)]
            Self::Test(test) => crate::cli_accounts::list_with_grok(base, &test.claude, &test.codex, &test.grok),
        }
    }

    #[cfg(any(windows, test))]
    fn grok_live_notice(
        &self, base: &std::path::Path, history: &crate::cli_accounts::GrokHistory, identity: &str,
    ) -> Option<crate::usage::grok_keepalive::LoginNotice> {
        match self {
            #[cfg(all(windows, not(test)))]
            Self::Native(_) => crate::usage::grok_keepalive::live_notice(base, history, identity, Utc::now().timestamp()),
            #[cfg(test)]
            Self::Native(_) => { let _ = (base, history, identity); None },
            #[cfg(test)]
            Self::Test(test) => (test.grok_notice?)(history, &test.grok, identity, Utc::now().timestamp()),
        }
    }

    fn source(&self, row: &PlannedRow, base: &std::path::Path,
        resolve: impl FnOnce() -> Result<String, String>,
    ) -> Result<String, String> {
        match self {
            Self::Native(_) => { let _ = (row, base); resolve() },
            #[cfg(test)]
            Self::Test(test) if row.is_active || !row.registered => {
                match row.provider {
                    CliProvider::Claude => claude::read_credentials(&test.claude),
                    CliProvider::Codex => std::fs::read_to_string(&test.codex.auth).ok(),
                    CliProvider::Grok => std::fs::read_to_string(&test.grok.auth).ok(),
                }.ok_or_else(|| ERROR_SNAPSHOT_UNAVAILABLE.to_string())
            }
            #[cfg(test)]
            Self::Test(_) => snapshot_text(base, &row.profile_id, row.provider),
        }
    }

    fn live_check(&self, row: &PlannedRow) -> LiveIdentityCheck {
        match self {
            Self::Native(_) => live_identity_check(row),
            #[cfg(test)]
            Self::Test(test) => {
                let live = match row.provider {
                    CliProvider::Claude => claude::read_live_identity(&test.claude),
                    CliProvider::Codex => codex::read_live_identity(&test.codex),
                    CliProvider::Grok => grok::read_live_identity(&test.grok),
                };
                classify_live_identity(Some(&live), row.identity_key.as_deref())
            }
        }
    }

    fn claude_live_credentials(&self) -> Option<String> {
        match self {
            Self::Native(_) => ClaudePaths::resolve().ok().and_then(|paths| claude::read_credentials(&paths)),
            #[cfg(test)]
            Self::Test(test) => claude::read_credentials(&test.claude),
        }
    }

    fn claude_live_access_token(&self) -> Option<String> {
        // Resolve again for recapture's owner check at its original PC call site.
        match self {
            Self::Native(_) => ClaudePaths::resolve().ok()
                .and_then(|paths| claude::read_credentials(&paths)),
            #[cfg(test)]
            Self::Test(test) => claude::read_credentials(&test.claude),
        }.and_then(|text| token_owner::claude_access_token(&text))
    }

    fn usage_url(&self) -> &str {
        match self {
            Self::Native(_) => oauth_claude::USAGE_URL,
            #[cfg(test)]
            Self::Test(test) => &test.endpoint,
        }
    }

    fn grok_usage_url(&self) -> &str {
        match self {
            Self::Native(_) => oauth_grok::GROK_BILLING_URL,
            #[cfg(test)]
            Self::Test(test) => &test.endpoint,
        }
    }

    async fn claude_owner(&self, state: &UsageState, token: &str, force: bool) -> OwnerCheck {
        match self {
            Self::Native(_) if force => token_owner::fetch_claude_token_owner(&state.http, token).await,
            Self::Native(_) => token_owner::claude_token_owner(&state.http, token).await,
            #[cfg(test)]
            Self::Test(test) => {
                let check = token_owner::fetch_claude_token_owner_at(&state.http, token, &test.endpoint).await;
                if let OwnerCheck::Owner(owner) = &check { token_owner::remember_owner(token, owner); }
                check
            }
        }
    }

    async fn refresh_claude(&self, state: &UsageState, token: &str) -> Result<refresh::RefreshedClaude, refresh::RefreshError> {
        match self {
            Self::Native(_) => refresh::refresh_claude(&state.http, token).await,
            #[cfg(test)]
            Self::Test(test) => refresh::refresh_claude_at(&state.http, token, &test.endpoint).await,
        }
    }
}

struct ResetFlight<'a> {
    state: &'a UsageState,
    profile_id: String,
}
impl Drop for ResetFlight<'_> {
    fn drop(&mut self) {
        self.state.reset_in_flight.lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.profile_id);
    }
}

struct ResetEndpoints<'a> {
    claude_base: &'a str,
    claude_profile_url: &'a str,
    claude_usage_url: &'a str,
    codex_usage_url: Option<&'a str>,
}

impl ResetEndpoints<'static> {
    fn production() -> Self {
        Self {
            claude_base: "https://api.anthropic.com",
            claude_profile_url: token_owner::CLAUDE_PROFILE_URL,
            claude_usage_url: oauth_claude::USAGE_URL,
            codex_usage_url: None,
        }
    }
}

async fn stale_reset_usage(state: &UsageState, profile_id: &str) {
    if let Some(cached) = state.profile_usage_cache.lock().await.get_mut(profile_id) {
        cached.invalidated = true;
    }
}

async fn live_unsettled(
    state: &UsageState,
    key: &str,
    identity: &str,
) -> Option<UnsettledReset> {
    let now = Utc::now().timestamp_millis();
    let mut unsettled = state.reset_unsettled.lock().await;
    if unsettled.get(key).is_some_and(|entry| {
        entry.identity == identity && now.saturating_sub(entry.started_at_ms) >= 600_000
    }) {
        unsettled.remove(key);
    }
    unsettled.get(key)
        .filter(|entry| entry.identity == identity)
        .cloned()
}

async fn begin_reset_operation(
    state: &UsageState, key: &str, identity: &str, caller_id: &str,
) -> reset_tickets::ResetAttempt {
    let pending = live_unsettled(state, key, identity).await;
    state.reset_operations.lock().await.begin(key, identity, caller_id, pending,
        Utc::now().timestamp_millis())
}

async fn settle_reset(
    state: &UsageState,
    key: &str,
    identity: &str,
    request_id: &str,
    target_id: Option<&str>,
    reuse: Option<&UnsettledReset>,
    started_at_ms: i64,
    outcome: &ResetTicketOutcome,
) {
    use ResetTicketOutcomeKind::*;
    state.reset_operations.lock().await.claim_answered(key, request_id, target_id);
    let mut unsettled = state.reset_unsettled.lock().await;
    match outcome.kind {
        Reset | AlreadyUsed | OfferChanged | NothingToReset | NoTicket => {
            unsettled.remove(key);
        }
        Unconfirmed => {
            unsettled.insert(
                key.to_string(),
                UnsettledReset {
                    identity: identity.to_string(),
                    request_id: request_id.to_string(),
                    target_id: target_id.map(str::to_string),
                    started_at_ms: reuse.map_or(started_at_ms, |entry| entry.started_at_ms),
                },
            );
        }
        Cooldown | RateLimited | AuthError if reuse.is_none() => {
            unsettled.remove(key);
        }
        _ => {}
    }
}

// API policy binds the provider as well as the row id. Normal PC callers
// retain the original selection and error without any API-only fields.
fn reset_ticket_row(
    profiles: &[CliAccountProfile], live: &[CliLiveLogin], profile_id: &str,
    api_request: bool, api_provider: Option<CliProvider>,
) -> Result<PlannedRow, String> {
    planned_rows(profiles, live).into_iter()
        .find(|row| row.profile_id == profile_id && (!api_request || api_provider == Some(row.provider)))
        .ok_or_else(|| if api_request {
            "reset_ticket.error.profile_not_found".to_string()
        } else {
            "Unknown profile id".to_string()
        })
}

#[tauri::command(async)]
pub async fn use_reset_ticket(
    app: tauri::AppHandle, state: tauri::State<'_, UsageState>,
    profile_id: String, request_id: String, expected_email: Option<String>,
    api_request: Option<bool>, api_provider: Option<CliProvider>,
) -> Result<ResetTicketOutcome, String> {
    use_reset_ticket_command(UsageApp::Native(app), &state, profile_id, request_id,
        expected_email, api_request.unwrap_or(false), api_provider).await
}

async fn use_reset_ticket_command(
    app: UsageApp, state: &UsageState, profile_id: String, request_id: String,
    expected_email: Option<String>, api_request: bool, api_provider: Option<CliProvider>,
) -> Result<ResetTicketOutcome, String> {
    crate::usage::logging::scope(api_request, use_reset_ticket_command_inner(
        app, state, profile_id, request_id, expected_email, api_request, api_provider,
    )).await
}

async fn use_reset_ticket_command_inner(
    app: UsageApp,
    state: &UsageState,
    profile_id: String,
    request_id: String,
    expected_email: Option<String>,
    api_request: bool,
    api_provider: Option<CliProvider>,
) -> Result<ResetTicketOutcome, String> {
    let base = app.data_dir()?;
    let accounts = app.accounts(&base)?;
    let row = reset_ticket_row(&accounts.profiles, &accounts.live, &profile_id,
        api_request, api_provider)?;
    let source = if row.foreign_owner.is_some() || row.needs_relogin {
        Err(ERROR_SNAPSHOT_UNAVAILABLE.to_string())
    } else {
        app.source(&row, &base, || {
            let source = token_source(&row, &base);
            source
        })
    };
    let endpoints = ResetEndpoints::production();
    #[cfg(test)]
    let endpoints = if let UsageApp::Test(test) = &app {
        ResetEndpoints { claude_base: &test.endpoint,
            claude_profile_url: &test.endpoint, claude_usage_url: &test.endpoint,
            codex_usage_url: Some(&test.endpoint) }
    } else { endpoints };
    let outcome = use_reset_ticket_inner(
        &state, &row, source, &request_id,
        expected_email.as_deref(), &endpoints,
    ).await?;
    if !api_request {
        let kind = serde_json::to_value(outcome.kind).unwrap_or_default();
        let provider = match row.provider {
            CliProvider::Claude => "claude",
            CliProvider::Codex => "codex",
            CliProvider::Grok => "grok",
        };
        let mut detail = format!("profile={} provider={} outcome={}",
            row.profile_id, provider, kind.as_str().unwrap_or("unavailable"));
        if let Some(step) = outcome.trace.step {
            detail.push_str(&format!(" step={}", step.as_str()));
        }
        if let Some(status) = outcome.trace.http_status {
            detail.push_str(&format!(" http={status}"));
        }
        if outcome.trace.remembered_status {
            detail.push_str(" status=remembered");
        }
        app.log("reset_ticket_use", &detail);
    }
    Ok(outcome)
}

/// Resolve reset bookkeeping from the same owner evidence at every entry.
/// A live row id is mutable and cannot stand in for a verified account id.
fn codex_reset_identity(row: &PlannedRow, source: Option<&str>) -> Result<String, ResetTicketOutcomeKind> {
    use ResetTicketOutcomeKind::{OwnerMismatch, TokenStale};
    let tokens = source.and_then(|source| credentials::codex_tokens(source).ok());
    let document_identity = if let Some(tokens) = tokens {
        if tokens.account_id.as_deref().zip(row.identity_key.as_deref())
            .is_some_and(|(document, recorded)| document != recorded) {
            return Err(OwnerMismatch);
        }
        let claims = tokens.id_token.as_deref().map(codex::decode_id_token_claims)
            .transpose().map_err(|_| TokenStale)?;
        // Match the Codex identity reader's ID-token-first precedence. Keep
        // tokens.account_id unchanged for the existing upstream request.
        let identity = claims.and_then(|claims| claims.account_id).or(tokens.account_id);
        if identity.as_deref().zip(row.identity_key.as_deref())
            .is_some_and(|(document, recorded)| document != recorded) {
            return Err(OwnerMismatch);
        }
        identity
    } else { None };
    document_identity.or_else(|| row.identity_key.clone()).ok_or(TokenStale)
}

async fn use_reset_ticket_inner(
    state: &UsageState,
    row: &PlannedRow,
    source: Result<String, String>,
    request_id: &str,
    expected_email: Option<&str>,
    endpoints: &ResetEndpoints<'_>,
) -> Result<ResetTicketOutcome, String> {
    use ResetTicketOutcomeKind::*;
    if !reset_tickets::valid_request_id(request_id) {
        return Err("Invalid request id".into());
    }
    if row.provider == CliProvider::Grok {
        return Err("Reset tickets are not supported for Grok".into());
    }
    let owner_mismatch = row.foreign_owner.is_some() || expected_email.zip(row.email.as_deref())
        .is_some_and(|(expected, current)| !expected.eq_ignore_ascii_case(current));
    if !owner_mismatch {
        let owner_key = match row.provider {
            CliProvider::Claude => row.identity_key.as_ref().map(|identity| format!("claude:{identity}")),
            CliProvider::Codex => match codex_reset_identity(row, source.as_deref().ok()) {
                Ok(identity) => Some(format!("codex:{identity}")),
                Err(OwnerMismatch) => return Ok(ResetTicketOutcome::new(OwnerMismatch)),
                // Unusable current evidence cannot invalidate a settled
                // receipt for a stable registered owner. This fallback is
                // only for cached lookup; fresh claims still require decoding.
                Err(TokenStale) if row.registered => row.identity_key.as_ref()
                    .map(|identity| format!("codex:{identity}")),
                Err(_) => None,
            },
            CliProvider::Grok => unreachable!(),
        };
        if let Some(key) = owner_key {
            if let Some(outcome) = state.reset_operations.lock().await
                .cached(&key, request_id, Utc::now().timestamp_millis()) {
                // The receipt describes the already verified operation; no
                // current token or new upstream request is needed to replay it.
                return Ok(outcome);
            }
        }
    }
    {
        let mut in_flight = state.reset_in_flight.lock().unwrap_or_else(|error| error.into_inner());
        if !in_flight.insert(row.profile_id.clone()) {
            return Ok(ResetTicketOutcome::new(Busy));
        }
    }
    let _flight = ResetFlight { state, profile_id: row.profile_id.clone() };
    let started_at_ms = Utc::now().timestamp_millis();
    let outcome = if owner_mismatch {
        ResetTicketOutcome::new(OwnerMismatch)
    } else if row.needs_relogin {
        ResetTicketOutcome::new(AuthError)
    } else if let Ok(source) = source {
        match row.provider {
            CliProvider::Claude => {
                claim_claude_ticket(state, row, &source, request_id, started_at_ms, endpoints).await
            }
            CliProvider::Codex => {
                claim_codex_ticket(state, row, &source, request_id, started_at_ms, endpoints).await
            }
            CliProvider::Grok => unreachable!(),
        }
    } else {
        ResetTicketOutcome::new(TokenStale)
    };
    Ok(outcome)
}

async fn claim_claude_ticket(
    state: &UsageState,
    row: &PlannedRow,
    source: &str,
    request_id: &str,
    started_at_ms: i64,
    endpoints: &ResetEndpoints<'_>,
) -> ResetTicketOutcome {
    let outcome = claim_claude_press(state, row, source, request_id, started_at_ms, endpoints)
        .await;
    // One decision for the whole press. A press that asked the server anything
    // may have changed what the row should show, so its numbers are dropped
    // for the refresh that follows every press. When the deciding request got
    // 429 nothing changed, and dropping them would only send that refresh into
    // the same limit.
    if outcome.trace.step.is_some() && outcome.trace.http_status != Some(429) {
        stale_reset_usage(state, &row.profile_id).await;
    }
    outcome
}

/// Every outcome decided after a request carries that request in
/// `trace.step`; `claim_claude_ticket` relies on it.
async fn claim_claude_press(
    state: &UsageState,
    row: &PlannedRow,
    source: &str,
    request_id: &str,
    started_at_ms: i64,
    endpoints: &ResetEndpoints<'_>,
) -> ResetTicketOutcome {
    use ResetTicketOutcomeKind::*;
    let Ok(tokens) = credentials::claude_tokens(source) else {
        return ResetTicketOutcome::new(TokenStale);
    };
    match credentials::plan_token_source(
        row.is_active, Some(tokens.expires_at_ms), tokens.refresh_expires_at_ms,
        Utc::now().timestamp_millis(),
    ) {
        credentials::TokenPlan::UseLive | credentials::TokenPlan::UseSnapshot => {},
        credentials::TokenPlan::NeedsRelogin => return ResetTicketOutcome::new(AuthError),
        _ => return ResetTicketOutcome::new(TokenStale),
    }
    let cached = token_owner::cached_owner(&tokens.access_token)
        .filter(|owner| owner.organization_uuid.is_some());
    let asked_profile = cached.is_none();
    let owner = if let Some(owner) = cached {
        OwnerCheck::Owner(owner)
    } else {
        let result = token_owner::fetch_claude_token_owner_at(&state.http,
            &tokens.access_token, endpoints.claude_profile_url).await;
        if let OwnerCheck::Owner(owner) = &result {
            token_owner::remember_owner(&tokens.access_token, owner);
        }
        result
    };
    let owner = match owner {
        OwnerCheck::Owner(owner) => owner,
        OwnerCheck::Rejected { status } => {
            return ResetTicketOutcome::at(AuthError, ResetStep::Profile, Some(status));
        }
        OwnerCheck::RateLimited { .. } => {
            return ResetTicketOutcome::at(RateLimited, ResetStep::Profile, Some(429));
        }
        OwnerCheck::Unavailable => return ResetTicketOutcome::at(Unavailable, ResetStep::Profile, None),
    };
    let mut outcome = if row.identity_key.as_deref()
        .is_some_and(|identity| identity != owner.account_uuid) {
        ResetTicketOutcome::new(OwnerMismatch)
    } else {
        let key = format!("claude:{}", owner.account_uuid);
        let reuse = match begin_reset_operation(state, &key, &owner.account_uuid, request_id).await {
            reset_tickets::ResetAttempt::Settled(outcome) => return outcome,
            reset_tickets::ResetAttempt::Send { reuse } => reuse,
        };
        let caller_id = request_id;
        let request_id = reuse
            .as_ref()
            .map_or(request_id, |entry| entry.request_id.as_str());
        let mut outcome = claim_claude_verified(
            state, row, &tokens.access_token, &owner, &key, request_id,
            reuse.as_ref(), started_at_ms, endpoints,
        ).await;
        outcome.retry_of_unconfirmed = reuse.is_some();
        state.reset_operations.lock().await.finish(&key, caller_id, &outcome);
        outcome
    };
    // Decided by what the profile said (another account, a bad organization).
    if asked_profile && outcome.trace.step.is_none() {
        outcome.trace.step = Some(ResetStep::Profile);
    }
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn claim_claude_verified(
    state: &UsageState,
    row: &PlannedRow,
    access_token: &str,
    owner: &token_owner::TokenOwner,
    key: &str,
    request_id: &str,
    reuse: Option<&UnsettledReset>,
    started_at_ms: i64,
    endpoints: &ResetEndpoints<'_>,
) -> ResetTicketOutcome {
    use ResetTicketOutcomeKind::*;
    let Some(org) = owner.organization_uuid.as_deref()
        .filter(|org| reset_tickets::valid_org_uuid(org)) else {
        return ResetTicketOutcome::new(Unavailable);
    };
    let ask = reset_tickets::StatusAsk::now();
    let checked = oauth_claude::fetch_with_token_status_at(&state.http,
        access_token, endpoints.claude_usage_url).await;
    let (status, failed_check) = match claude_press_status(state, row, owner, checked, ask).await {
        Ok(found) => found,
        Err(outcome) => return outcome,
    };
    // Decided here without another request, so the status check is the
    // deciding request, with what it got (a 429, when the status is the
    // remembered one).
    let decided = |kind| {
        let mut outcome = failed_check.clone()
            .unwrap_or_else(|| ResetTicketOutcome::at(kind, ResetStep::Status, None));
        outcome.kind = kind;
        outcome.trace.remembered_status = failed_check.is_some();
        outcome
    };
    let now = Utc::now();
    let tickets = reset_tickets::claude_tickets(&status, now);
    if tickets.available == 0 {
        state.reset_unsettled.lock().await.remove(key);
        return decided(NoTicket);
    }
    if tickets.blocked_reason == Some(reset_tickets::ResetTicketBlockedReason::Cooldown) {
        return decided(Cooldown);
    }
    let Some(grant_id) = reset_tickets::claude_next_grant(&status, now) else {
        let kind = if tickets.blocked_reason
            == Some(reset_tickets::ResetTicketBlockedReason::RequiresLimit) {
            NothingToReset
        } else {
            Unavailable
        };
        return decided(kind);
    };
    if reuse.is_some_and(|entry| entry.target_id.as_deref() != Some(grant_id)) {
        state.reset_unsettled.lock().await.remove(key);
        return decided(OfferChanged);
    }
    let Some(claim_http) = state.reset_http.as_ref() else {
        return decided(Unavailable);
    };
    let mut outcome = oauth_claude::claim_at(claim_http, endpoints.claude_base, access_token,
        org, grant_id, request_id).await;
    outcome.trace.remembered_status = failed_check.is_some();
    // A 429 left the grant as it was; any other answer may have spent it.
    if outcome.kind != RateLimited {
        state.reset_claude_status.lock().await
            .claim_answered(&row.profile_id, reset_tickets::next_status_seq());
    }
    settle_reset(state, key, &owner.account_uuid, request_id, Some(grant_id), reuse,
        started_at_ms, &outcome).await;
    outcome
}

/// The status a press goes out on and, when it is the remembered one, what the
/// failed check got.
///
/// When the check just before the claim fails, Claude Code keeps its previous
/// answer and claims on it (`cedar_ember` 2.1.283: `xt` restores the last
/// answer, `ar` then claims its grant), and an offer confirmed away from a
/// limit is claimed with no second check at all (`or`). The claim carries the
/// grant and request ids, and the reasons it can come back with include
/// `not_next_grant`, `unknown_grant`, `expired`, `not_limited`, `cooldown` and
/// `already_used` (`zn`), so the server decides again.
///
/// The check is likeliest to fail right when a ticket is wanted: at a limit,
/// every Claude Code session on the account asks `/api/oauth/usage` for its
/// own status (2026-09-29: seven sessions hit the weekly limit within 17
/// seconds, both presses that followed were refused with 429, and so was the
/// poll's own usage fetch between them). So a failed check falls back to the
/// status last seen for the same account and organization, but only when that
/// status offers a grant to use now; otherwise the check's own failure is the
/// answer. 401/403 and a block that is missing from a real answer are
/// answers, not failures.
async fn claude_press_status(
    state: &UsageState,
    row: &PlannedRow,
    owner: &token_owner::TokenOwner,
    checked: Result<oauth_claude::ClaudeUsage, (Option<u16>, String)>,
    ask: reset_tickets::StatusAsk,
) -> Result<(reset_tickets::ClaudeStatus, Option<ResetTicketOutcome>), ResetTicketOutcome> {
    use ResetTicketOutcomeKind::*;
    let organization = owner.organization_uuid.as_deref();
    let failed = match checked {
        Ok(usage) if !usage.answered => ResetTicketOutcome::at(Unavailable, ResetStep::Status, None),
        Ok(usage) => {
            state.reset_claude_status.lock().await.remember(&row.profile_id,
                &owner.account_uuid, organization, usage.reset_status.as_ref(), ask);
            match usage.reset_status {
                Some(status) if !status.eligible
                    && status.ineligible_reason.as_deref() == Some("unavailable") => {
                    ResetTicketOutcome::at(Unavailable, ResetStep::Status, None)
                }
                Some(status) => return Ok((status, None)),
                None => return Err(ResetTicketOutcome::at(Unavailable, ResetStep::Status, None)),
            }
        }
        Err((Some(status @ (401 | 403)), _)) => {
            return Err(ResetTicketOutcome::at(AuthError, ResetStep::Status, Some(status)));
        }
        Err((Some(429), _)) => ResetTicketOutcome::at(RateLimited, ResetStep::Status, Some(429)),
        Err((status, _)) => ResetTicketOutcome::at(Unavailable, ResetStep::Status, status),
    };
    let remembered = state.reset_claude_status.lock().await.usable(&row.profile_id,
        &owner.account_uuid, organization, Utc::now(), REMEMBERED_STATUS_MAX_MS);
    match remembered {
        Some(status) => Ok((status, Some(failed))),
        None => Err(failed),
    }
}

async fn claim_codex_ticket(
    state: &UsageState,
    row: &PlannedRow,
    source: &str,
    request_id: &str,
    started_at_ms: i64,
    endpoints: &ResetEndpoints<'_>,
) -> ResetTicketOutcome {
    use ResetTicketOutcomeKind::*;
    let Ok(tokens) = credentials::codex_tokens(source) else {
        return ResetTicketOutcome::new(TokenStale);
    };
    if tokens.access_expires_at_ms.is_some_and(|expiry| expiry <= Utc::now().timestamp_millis()) {
        return ResetTicketOutcome::new(TokenStale);
    }
    let identity = match codex_reset_identity(row, Some(source)) {
        Ok(identity) => identity,
        Err(kind) => return ResetTicketOutcome::new(kind),
    };
    let key = format!("codex:{identity}");
    let reuse = match begin_reset_operation(state, &key, &identity, request_id).await {
        reset_tickets::ResetAttempt::Settled(outcome) => return outcome,
        reset_tickets::ResetAttempt::Send { reuse } => reuse,
    };
    let caller_id = request_id;
    let request_id = reuse
        .as_ref()
        .map_or(request_id, |entry| entry.request_id.as_str());
    let mut outcome = claim_codex_verified(
        state, row, &tokens, &key, &identity, request_id,
        reuse.as_ref(), started_at_ms, endpoints,
    ).await;
    outcome.retry_of_unconfirmed = reuse.is_some();
    state.reset_operations.lock().await.finish(&key, caller_id, &outcome);
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn claim_codex_verified(
    state: &UsageState,
    row: &PlannedRow,
    tokens: &credentials::CodexTokens,
    key: &str,
    identity: &str,
    request_id: &str,
    reuse: Option<&UnsettledReset>,
    started_at_ms: i64,
    endpoints: &ResetEndpoints<'_>,
) -> ResetTicketOutcome {
    let Some(claim_http) = state.reset_http.as_ref() else {
        return ResetTicketOutcome::new(ResetTicketOutcomeKind::Unavailable);
    };
    let remembered_url = state.codex_usage_urls.lock().await.get(&row.profile_id).cloned();
    let usage_url = endpoints.codex_usage_url.map(str::to_string)
        .or(remembered_url)
        .unwrap_or_else(|| oauth_codex::usage_urls().into_iter().next()
            .unwrap_or_else(|| "https://chatgpt.com/backend-api/wham/usage".into()));
    let cached = state.reset_credit_details.lock().await.get(&row.profile_id).cloned();
    let credit_id = if let Some(reuse) = reuse {
        reuse.target_id.clone()
    } else {
        let fetched = oauth_codex::fetch_credits_at(
            &state.http, &usage_url, &tokens.access_token, tokens.account_id.as_deref(),
        ).await;
        stale_reset_usage(state, &row.profile_id).await;
        let details = match fetched {
            Ok(credits) => {
                let entry = CachedCredits {
                    fetched_at_ms: Utc::now().timestamp_millis(),
                    available_count: credits.len() as u32,
                    credits,
                };
                state.reset_credit_details.lock().await
                    .insert(row.profile_id.clone(), entry.clone());
                Some(entry)
            }
            Err(_) => cached,
        };
        details.as_ref().and_then(|entry| reset_tickets::soonest_credit(&entry.credits))
            .map(|credit| credit.id.clone())
    };
    let outcome = oauth_codex::consume_at(claim_http, &usage_url, &tokens.access_token,
        tokens.account_id.as_deref(), request_id, credit_id.as_deref()).await;
    stale_reset_usage(state, &row.profile_id).await;
    if let Some(details) = state.reset_credit_details.lock().await.get_mut(&row.profile_id) {
        details.fetched_at_ms = 0;
    }
    settle_reset(state, key, identity, request_id, credit_id.as_deref(), reuse,
        started_at_ms, &outcome).await;
    outcome
}

#[tauri::command(async)]
pub async fn get_account_usage(
    app: tauri::AppHandle, state: tauri::State<'_, UsageState>,
    refresh_metadata: Option<bool>, api_command: Option<crate::usage::logging::ApiUsageCommand>,
    after_switch: Option<bool>, gemini_only: Option<bool>,
) -> Result<AccountUsageReport, String> {
    if gemini_only == Some(true) {
        let mut report = AccountUsageReport {
            accounts: Vec::new(), generated_at: String::new(), inventory_error: None, gemini_revision: None,
        };
        let isolated = crate::test_profile::blocks_real_gemini();
        let now = Utc::now();
        let snapshot = if isolated {
            None
        } else if api_command.is_some() || after_switch == Some(true) {
            state.gemini_usage.snapshot().filter(|value| !value.expired_since_fetch(now))
        } else {
            Some(state.gemini_usage.fetch_snapshot_with(
                &oauth_gemini::Antigravity, Utc::now, refresh_metadata == Some(true),
            ).await)
        };
        append_gemini_report(&mut report, snapshot, Utc::now(), isolated);
        return Ok(report);
    }
    let started = std::time::Instant::now();
    let report = get_account_usage_command(UsageApp::Native(app.clone()), &state, refresh_metadata, api_command,
        Some(GeminiRequest {
            source: &oauth_gemini::Antigravity,
            after_switch: after_switch == Some(true),
        })).await?;
    if report.inventory_error.is_none() {
        crate::resume_state::usage::observe(app.state::<crate::AppState>().session_state_store.clone(), &report.accounts, started);
    }
    Ok(report)
}

struct GeminiRequest<'a, S> {
    source: &'a S,
    after_switch: bool,
}

async fn get_account_usage_command(
    app: UsageApp, state: &UsageState, refresh_metadata: Option<bool>,
    api_command: Option<crate::usage::logging::ApiUsageCommand>,
    gemini: Option<GeminiRequest<'_, impl oauth_gemini::Source>>,
) -> Result<AccountUsageReport, String> {
    use crate::usage::logging::{scope, ApiUsageCommand};
    let inventory = scope(api_command.is_some(), get_account_usage_inner(app, state, refresh_metadata));
    let Some(gemini) = gemini.filter(|_| matches!(api_command, None | Some(ApiUsageCommand::Switch))) else {
        return inventory.await;
    };
    let isolated = crate::test_profile::blocks_real_gemini();
    let now = || gemini.source.now();
    let cache_only = gemini.after_switch || matches!(api_command, Some(ApiUsageCommand::Switch));
    let gemini_snapshot = async {
        if isolated {
            None
        } else if cache_only {
            state.gemini_usage.snapshot()
        } else {
            Some(state.gemini_usage.fetch_snapshot_with(gemini.source, &now, refresh_metadata == Some(true)).await)
        }
    };
    let (inventory, gemini_snapshot) = tokio::join!(inventory, gemini_snapshot);
    let mut report = inventory.unwrap_or_else(|error| AccountUsageReport {
        accounts: Vec::new(),
        generated_at: String::new(),
        inventory_error: Some(error),
        gemini_revision: None,
    });
    let now = now();
    // Expiry of a cached snapshot does not tell us how the active refresh ended.
    let gemini_snapshot = gemini_snapshot.filter(|snapshot| !cache_only || !snapshot.expired_since_fetch(now));
    append_gemini_report(&mut report, gemini_snapshot, now, isolated);
    Ok(report)
}

fn append_gemini_report(
    report: &mut AccountUsageReport,
    gemini_snapshot: Option<oauth_gemini::UsageSnapshot>,
    now: DateTime<Utc>,
    isolated: bool,
) {
    if isolated {
        report.accounts.push(oauth_gemini::unsupported_row(now));
    } else if let Some(snapshot) = gemini_snapshot {
        let (revision, row) = snapshot.report_at(now);
        report.gemini_revision = Some(revision);
        report.accounts.push(row);
    }
    report.generated_at = now.to_rfc3339();
}

fn logged_out_grok_row<'a>(rows: &'a [PlannedRow], intended: Option<&str>) -> Option<&'a str> {
    rows.iter().filter(|row| row.provider == CliProvider::Grok && row.registered)
        .min_by_key(|row| Some(row.profile_id.as_str()) != intended)
        .map(|row| row.profile_id.as_str())
}

fn grok_row_notice<'a>(
    rows: &'a [PlannedRow], accounts: &crate::cli_accounts::CliAccountsSnapshot, app: &UsageApp, base: &std::path::Path,
) -> Option<(&'a str, &'static str)> {
    let live = accounts.live.iter().find(|entry| entry.provider == CliProvider::Grok)?;
    if !live.present && live.error.is_none() {
        return logged_out_grok_row(rows, accounts.active.grok.as_deref())
            .map(|id| (id, ERROR_GROK_RELOGIN));
    }
    #[cfg(any(windows, test))]
    if live.present {
        use crate::usage::grok_keepalive::LoginNotice;
        let row = rows.iter().find(|row| row.provider == CliProvider::Grok && row.is_active && row.registered)?;
        let notice = app.grok_live_notice(base, &accounts.grok_history, row.identity_key.as_deref()?)?;
        let code = match notice {
            LoginNotice::Relogin => ERROR_GROK_RELOGIN,
            LoginNotice::ReloginAfterSleep => ERROR_GROK_RELOGIN_AFTER_SLEEP,
        };
        return Some((&row.profile_id, code));
    }
    #[cfg(not(any(windows, test)))]
    let _ = (app, base);
    None
}

const SUMMARY_ACCOUNT_UNKNOWN: &str =
    "要約に使うアカウントを確認できません。ログインを確認し、「要約を実行」を押してください。";
const SUMMARY_USAGE_UNKNOWN: &str =
    "利用枠の残りを確認できません。時間を置いて「要約を実行」を押してください。";
const SUMMARY_USAGE_LOW: &str =
    "5時間か1週間の利用枠の残りが20%未満です。枠が戻ったら「要約を実行」を押してください。";

fn summary_row(
    provider: CliProvider,
    profiles: &[CliAccountProfile],
    live: &[CliLiveLogin],
) -> Result<PlannedRow, &'static str> {
    let mut logins = live.iter().filter(|login| login.provider == provider);
    let login = logins.next().ok_or(SUMMARY_ACCOUNT_UNKNOWN)?;
    if logins.next().is_some() || !login.present || login.error.is_some()
        || login.identity_key.as_deref().is_none_or(|key| key.trim().is_empty())
    {
        return Err(SUMMARY_ACCOUNT_UNKNOWN);
    }
    let mut rows = planned_rows(profiles, std::slice::from_ref(login))
        .into_iter().filter(|row| row.provider == provider && row.is_active);
    let row = rows.next().ok_or(SUMMARY_ACCOUNT_UNKNOWN)?;
    if rows.next().is_some() || row.needs_relogin || row.foreign_owner.is_some()
        || row.profile_id.trim().is_empty()
        || login.matched_profile_id.as_deref() != row.registered.then_some(row.profile_id.as_str())
    {
        return Err(SUMMARY_ACCOUNT_UNKNOWN);
    }
    Ok(row)
}

fn summary_quota_decision(
    row: &PlannedRow,
    usage: &ProfileUsage,
    live: LiveIdentityCheck,
) -> Result<(), &'static str> {
    if !matches!(live, LiveIdentityCheck::Active)
        || usage.provider != UsageProvider::Cli(row.provider) || usage.profile_id != row.profile_id
        || !usage.is_active || usage.needs_relogin
    {
        return Err(SUMMARY_ACCOUNT_UNKNOWN);
    }
    // Cooldown rows can carry the last successful numbers for display.
    if usage.state != UsageRowState::Ok || usage.error_code.is_some() {
        return Err(SUMMARY_USAGE_UNKNOWN);
    }
    let check_window = |window: &Option<crate::usage::WindowStat>| {
        let used = window.as_ref().ok_or(SUMMARY_USAGE_UNKNOWN)?.pct;
        if !(0.0..=100.0).contains(&used) {
            return Err(SUMMARY_USAGE_UNKNOWN);
        }
        if used > 80.0 {
            return Err(SUMMARY_USAGE_LOW);
        }
        Ok(())
    };
    // Some Codex plans report only a weekly limit.
    if row.provider != CliProvider::Codex || usage.five_hour.is_some() {
        check_window(&usage.five_hour)?;
    }
    check_window(&usage.seven_day)
}

pub(crate) async fn check_summary_quota(
    app: &tauri::AppHandle,
    provider: crate::ai::AiProvider,
) -> Result<(), &'static str> {
    let provider = match provider {
        crate::ai::AiProvider::ClaudeCode => CliProvider::Claude,
        crate::ai::AiProvider::Codex => CliProvider::Codex,
    };
    let state = app.try_state::<UsageState>().ok_or(SUMMARY_USAGE_UNKNOWN)?;
    let app = UsageApp::Native(app.clone());
    let base = app.data_dir().map_err(|_| SUMMARY_ACCOUNT_UNKNOWN)?;
    let accounts = app.accounts(&base).map_err(|_| SUMMARY_ACCOUNT_UNKNOWN)?;
    let row = summary_row(provider, &accounts.profiles, &accounts.live)?;
    let cooldown = profile_cooldown_key(&row.profile_id);
    let now = Utc::now().timestamp_millis();
    if active_cooldown(&state, &provider_cooldown_key(provider), now).await.is_some()
        || active_cooldown(&state, &cooldown, now).await.is_some()
    {
        return Err(SUMMARY_USAGE_UNKNOWN);
    }
    // A preceding summary can consume the remaining allowance within the UI cache TTL.
    let source = app.source(&row, &base, || token_source(&row, &base))
        .map_err(|_| SUMMARY_ACCOUNT_UNKNOWN)?;
    let mut requests = 0;
    let result = match provider {
        CliProvider::Claude => {
            fetch_claude_profile(&app, &state, &base, &row, &source, &cooldown, &mut requests, false).await
        }
        CliProvider::Codex => {
            codex_reset_identity(&row, Some(&source)).map_err(|_| SUMMARY_ACCOUNT_UNKNOWN)?;
            fetch_codex_profile(&app, &state, &base, &row, &source, &cooldown, &mut requests, false).await
        }
        CliProvider::Grok => return Err(SUMMARY_ACCOUNT_UNKNOWN),
    };
    summary_quota_decision(&row, &result.usage, app.live_check(&row))
}

async fn get_account_usage_inner(
    app: UsageApp,
    state: &UsageState,
    refresh_metadata: Option<bool>,
) -> Result<AccountUsageReport, String> {
    let refresh_metadata = if refresh_metadata == Some(true) {
        let now = Utc::now().timestamp_millis();
        let mut last = state.last_metadata_refresh_at_ms.lock().await;
        if now.saturating_sub(*last) >= 60_000 { *last = now; true } else { false }
    } else { false };
    let base = app.data_dir()?;
    let accounts = app.accounts(&base)?;
    let rows = planned_rows(&accounts.profiles, &accounts.live);
    let grok_notice = grok_row_notice(&rows, &accounts, &app, &base);
    prepare_subscription_cache(&state, &rows).await;
    let priority = std::mem::take(&mut *state.deferred_priority.lock().await);
    let mut output = Vec::with_capacity(rows.len());
    let mut deferred_ids = Vec::new();
    let mut deferred_blank = 0usize;
    let mut budget = RoundBudget::default();
    let mut provider_rate_limited: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for index in processing_order(&rows, &priority) {
        let row = rows[index].clone();
        if let Some(owner) = &row.foreign_owner {
            state.profile_usage_cache.lock().await.remove(&row.profile_id);
            state.account_subscriptions.lock().await.remove(&row.profile_id);
            output.push((index, foreign_token_usage(&row, owner.email.clone(), true)));
            continue;
        }
        if let Some((id, code)) = grok_notice.filter(|(id, _)| *id == row.profile_id.as_str()) {
            state.profile_usage_cache.lock().await.remove(id);
            // The row's needs_relogin flag describes the saved snapshot. A
            // notice about live auth must leave that snapshot switchable.
            output.push((index, profile_usage(&row, UsageRowState::NeedsRelogin, Some(code), None)));
            continue;
        }
        let now_ms = Utc::now().timestamp_millis();
        if let Some(cached) = cached_profile_windows(&state, &row.profile_id, now_ms).await
            .filter(|cached| !refresh_metadata || now_ms.saturating_sub(cached.fetched_at_ms) < 60_000) {
            output.push((
                index,
                with_windows(profile_usage(&row, UsageRowState::Ok, None, None), cached),
            ));
            continue;
        }
        let cooldown_key = profile_cooldown_key(&row.profile_id);
        let provider_key = provider_cooldown_key(row.provider);
        let pause = match active_cooldown(&state, &provider_key, now_ms).await {
            Some(cooldown) => Some(cooldown),
            None => active_cooldown(&state, &cooldown_key, now_ms).await,
        };
        if let Some(cooldown) = pause {
            output.push((
                index,
                cooldown_usage(&state, &row, Some(rfc3339(cooldown.until_ms))).await,
            ));
            continue;
        }
        if row.provider == CliProvider::Codex && !row.is_active && refresh::codex_refresh_disabled()
        {
            output.push((
                index,
                profile_usage(
                    &row,
                    UsageRowState::Unsupported,
                    Some(ERROR_CODEX_UNSUPPORTED),
                    None,
                ),
            ));
            continue;
        }
        if row.needs_relogin && (row.provider != CliProvider::Grok || !row.is_active) {
            output.push((
                index,
                profile_usage(
                    &row,
                    UsageRowState::NeedsRelogin,
                    Some(ERROR_NEEDS_RELOGIN),
                    None,
                ),
            ));
            continue;
        }
        if budget.exhausted(row.provider) {
            deferred_ids.push(row.profile_id.clone());
            let usage = deferred_usage(&state, &row, now_ms).await;
            if usage.state != UsageRowState::Ok {
                deferred_blank += 1;
            }
            output.push((index, usage));
            continue;
        }
        let source = app.source(&row, &base, || {
            let source = token_source(&row, &base);
            source
        });
        let Ok(source) = source else {
            output.push((
                index,
                profile_usage(
                    &row,
                    UsageRowState::Error,
                    Some(ERROR_SNAPSHOT_UNAVAILABLE),
                    None,
                ),
            ));
            continue;
        };
        let fetch_count = budget.counter(row.provider);
        let result = match row.provider {
            CliProvider::Claude => {
                fetch_claude_profile(
                    &app,
                    &state,
                    &base,
                    &row,
                    &source,
                    &cooldown_key,
                    fetch_count,
                    refresh_metadata,
                )
                .await
            }
            CliProvider::Codex => {
                fetch_codex_profile(
                    &app,
                    &state,
                    &base,
                    &row,
                    &source,
                    &cooldown_key,
                    fetch_count,
                    refresh_metadata,
                )
                .await
            }
            CliProvider::Grok => {
                fetch_grok_profile(
                    &app,
                    &state,
                    &row,
                    &source,
                    &cooldown_key,
                    fetch_count,
                )
                .await
            }
        };
        if result.usage.state == UsageRowState::Cooldown {
            let seen = provider_rate_limited
                .entry(provider_key.clone())
                .or_insert(0);
            *seen += 1;
            if *seen >= PROVIDER_PAUSE_THRESHOLD {
                apply_429_cooldown(&state, &provider_key, Utc::now().timestamp_millis()).await;
            }
        }
        output.push((index, result.usage));
    }
    // Deferral is not a failure, so nothing else records it: this line is the
    // only way to see how often the budget runs short.
    if !deferred_ids.is_empty() {
        app.log("get_account_usage_deferred",
            &format!(
                "deferred={} without_numbers={deferred_blank} spent={}",
                deferred_ids.len(),
                budget.summary()
            ),
        );
    }
    *state.deferred_priority.lock().await = deferred_ids;
    output.sort_by_key(|(index, _)| *index);
    let subscriptions = state.account_subscriptions.lock().await;
    Ok(AccountUsageReport {
        accounts: output.into_iter().map(|(index, mut usage)| {
            if !matches!(usage.error_code.as_deref(), Some(ERROR_FOREIGN_TOKEN | ERROR_LIVE_TOKEN_FOREIGN)) {
                if let Some(info) = subscriptions.get(&usage.profile_id)
                    .filter(|cached| subscription_belongs_to_row(cached, &rows[index]))
                    .and_then(|cached| cached.info.as_ref()) {
                    if info.plan.is_some() { usage.plan = info.plan.clone(); }
                    usage.subscription = Some(info.clone());
                }
            }
            usage
        }).collect(),
        generated_at: Utc::now().to_rfc3339(),
        inventory_error: None,
        gemini_revision: None,
    })
}

/// The order rows are *processed* in, distinct from the order they are
/// reported in. The account each CLI is logged into goes first: it is the one
/// being spent, its numbers drive the title bar and the auto-switch, and it
/// must never be the row the budget runs out on. Rows deferred last round come
/// next so the budget reaches them; everything else keeps its planned position.
fn processing_order(rows: &[PlannedRow], priority: &[String]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..rows.len()).collect();
    order.sort_by_key(|&index| {
        if rows[index].is_active {
            return (0usize, 0usize, index);
        }
        match priority.iter().position(|id| id == &rows[index].profile_id) {
            Some(rank) => (1usize, rank, index),
            None => (2usize, 0usize, index),
        }
    });
    order
}

/// Requests spent this round, per provider. The ceiling exists for Anthropic's
/// per-IP rate limit, which chatgpt.com and Grok requests never touch, so each
/// provider counts its own. With one shared count, 15 accounts (9 Claude,
/// 5 Codex, 1 Grok on 2026-09-28) needed at least 15 requests a round against
/// a ceiling of 12, so every round deferred some rows.
#[derive(Default)]
struct RoundBudget {
    spent: [usize; 3],
}

impl RoundBudget {
    fn exhausted(&self, provider: CliProvider) -> bool {
        self.spent[provider_rank(provider) as usize] >= MAX_FETCH_PER_ROUND
    }

    fn counter(&mut self, provider: CliProvider) -> &mut usize {
        &mut self.spent[provider_rank(provider) as usize]
    }

    fn summary(&self) -> String {
        format!(
            "claude:{} codex:{} grok:{}",
            self.spent[0], self.spent[1], self.spent[2]
        )
    }
}

/// A row the round had no budget left for. It is served early next round;
/// until then it shows its last numbers, dated by their own fetch time exactly
/// as a cache hit is. It is blank only when it has none recent enough, or when
/// a spent reset ticket has made them wrong.
async fn deferred_usage(state: &UsageState, row: &PlannedRow, now_ms: i64) -> ProfileUsage {
    let recent = stale_profile_windows(state, &row.profile_id)
        .await
        .filter(|cached| {
            !cached.invalidated
                && now_ms.saturating_sub(cached.fetched_at_ms) < DEFERRED_STALE_MAX_MS
        });
    match recent {
        Some(windows) => with_windows(profile_usage(row, UsageRowState::Ok, None, None), windows),
        None => profile_usage(row, UsageRowState::Error, Some(ERROR_DEFERRED), None),
    }
}

struct FetchResult {
    usage: ProfileUsage,
}

/// Space out requests and charge one unit of the provider's round budget.
/// Called before every outbound request including refreshes, so a refreshing
/// row advances the counter more than once. Rows served from cache or held in
/// cooldown never reach here and cost nothing.
async fn stagger_before_fetch(fetch_count: &mut usize) {
    if *fetch_count > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    *fetch_count += 1;
}

#[derive(Debug, PartialEq, Eq)]
enum OwnerGate {
    Proceed,
    LiveForeign(TokenOwner),
    SnapshotForeign(TokenOwner),
    AsFailure(Option<u16>),
}

/// An older CLI can rewrite X's tokens without changing the name P. The name
/// alone cannot authorize showing X's usage on P's row.
fn claude_owner_gate(row_identity: Option<&str>, is_active: bool, registered: bool, check: &OwnerCheck) -> OwnerGate {
    match check {
        OwnerCheck::Owner(owner) if row_identity.is_none_or(|identity| identity == owner.account_uuid) => OwnerGate::Proceed,
        OwnerCheck::Owner(owner) if is_active || !registered => OwnerGate::LiveForeign(owner.clone()),
        OwnerCheck::Owner(owner) => OwnerGate::SnapshotForeign(owner.clone()),
        OwnerCheck::Rejected { status } => OwnerGate::AsFailure(Some(*status)),
        OwnerCheck::RateLimited { .. } => OwnerGate::AsFailure(Some(429)),
        OwnerCheck::Unavailable => OwnerGate::AsFailure(None),
    }
}

fn foreign_token_usage(row: &PlannedRow, email: Option<String>, snapshot: bool) -> ProfileUsage {
    let mut usage = profile_usage(row,
        if snapshot { UsageRowState::NeedsRelogin } else { UsageRowState::Error },
        Some(if snapshot { ERROR_FOREIGN_TOKEN } else { ERROR_LIVE_TOKEN_FOREIGN }), None);
    usage.needs_relogin |= snapshot;
    usage.token_owner_email = email;
    usage
}

async fn foreign_claude_usage(
    app: &UsageApp, state: &UsageState, base: &std::path::Path,
    row: &PlannedRow, owner: TokenOwner, snapshot: bool,
) -> FetchResult {
    state.profile_usage_cache.lock().await.remove(&row.profile_id);
    state.account_subscriptions.lock().await.remove(&row.profile_id);
    app.log("claude_token_owner_mismatch", &format!(
        "profile={} claimed={} owner={} active={}", row.profile_id,
        row.identity_key.as_deref().unwrap_or("").chars().take(8).collect::<String>(),
        owner.account_uuid.chars().take(8).collect::<String>(), !snapshot));
    if snapshot {
        let base = base.to_path_buf();
        let id = row.profile_id.clone();
        let saved_owner = owner.clone();
        let result = tokio::task::spawn_blocking(move ||
            crate::cli_accounts::record_foreign_token_owner(&base, &id, &saved_owner, Utc::now().to_rfc3339())).await;
        if !matches!(result, Ok(Ok(()))) {
            app.log("claude_token_owner_record",
                &format!("profile={} record_failed", row.profile_id));
        }
    }
    FetchResult { usage: foreign_token_usage(row, owner.email, snapshot) }
}

async fn fetch_claude_profile(
    app: &UsageApp,
    state: &UsageState,
    base: &std::path::Path,
    row: &PlannedRow,
    source: &str,
    cooldown_key: &str,
    fetch_count: &mut usize,
    refresh_metadata: bool,
) -> FetchResult {
    let tokens = match credentials::claude_tokens(source) {
        Ok(tokens) => tokens,
        Err(_) => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::Error,
                    Some(ERROR_SNAPSHOT_UNAVAILABLE),
                    None,
                ),
            }
        }
    };
    let now_ms = Utc::now().timestamp_millis();
    let mut refreshed_once = false;
    let mut access_token = match credentials::plan_token_source(
        row.is_active,
        Some(tokens.expires_at_ms),
        tokens.refresh_expires_at_ms,
        now_ms,
    ) {
        credentials::TokenPlan::UseLive | credentials::TokenPlan::UseSnapshot => {
            tokens.access_token.clone()
        }
        credentials::TokenPlan::WaitForCli => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::WaitForCli,
                    Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                    None,
                ),
            }
        }
        credentials::TokenPlan::NeedsRelogin => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::NeedsRelogin,
                    Some(ERROR_NEEDS_RELOGIN),
                    None,
                ),
            }
        }
        credentials::TokenPlan::RefreshSnapshot => {
            refreshed_once = true;
            match refresh_claude_snapshot(app, state, base, row, &tokens, cooldown_key, fetch_count)
                .await
            {
                Ok(token) => token,
                Err(result) => return result,
            }
        }
    };
    loop {
        if refresh_metadata { token_owner::request_profile_refresh(&access_token); }
        let check = match token_owner::cached_owner(&access_token) {
            Some(owner) if *fetch_count + 1 < MAX_FETCH_PER_ROUND && token_owner::claim_profile_refresh(&access_token) => {
                stagger_before_fetch(fetch_count).await;
                match app.claude_owner(state, &access_token, true).await {
                    OwnerCheck::Owner(fresh) => OwnerCheck::Owner(fresh),
                    failure => {
                        let retry_after = match failure {
                            OwnerCheck::RateLimited { retry_after_secs } => retry_after_secs,
                            _ => None,
                        };
                        token_owner::defer_profile_refresh(&access_token, retry_after);
                        // The token's already verified identity remains valid. An optional
                        // metadata outage must not stop usage or trigger re-login.
                        OwnerCheck::Owner(owner)
                    }
                }
            }
            Some(owner) => OwnerCheck::Owner(owner),
            None => {
                stagger_before_fetch(fetch_count).await;
                app.claude_owner(state, &access_token, false).await
            }
        };
        let (status, detail) = match claude_owner_gate(row.identity_key.as_deref(), row.is_active, row.registered, &check) {
            OwnerGate::Proceed => {
                if let Some(info) = token_owner::cached_subscription(&access_token) {
                    let mut table = state.account_subscriptions.lock().await;
                    if let Some(cached) = matching_subscription(&mut table, row) {
                        cached.info = Some(info);
                    }
                }
                stagger_before_fetch(fetch_count).await;
                let ask = reset_tickets::StatusAsk::now();
                match oauth_claude::fetch_with_token_status_at(&state.http, &access_token, app.usage_url()).await {
                    Ok(usage) => {
                        if let Some(reason) = usage.reset_status.as_ref().filter(|status| !status.eligible)
                            .and_then(|status| status.ineligible_reason.as_deref()) {
                            log_reset_ineligible_once(app, reason);
                        }
                        if let OwnerCheck::Owner(owner) = &check {
                            if usage.answered {
                                state.reset_claude_status.lock().await.remember(&row.profile_id,
                                    &owner.account_uuid, owner.organization_uuid.as_deref(),
                                    usage.reset_status.as_ref(), ask);
                            }
                        }
                        return successful_fetch(state, row, usage.five_hour, usage.seven_day,
                            usage.seven_day_sonnet, usage.seven_day_opus, usage.model_windows,
                            usage.reset_tickets, cooldown_key).await;
                    }
                    Err(error) => error,
                }
            }
            OwnerGate::LiveForeign(owner) => return foreign_claude_usage(app, state, base, row, owner, false).await,
            OwnerGate::SnapshotForeign(owner) => return foreign_claude_usage(app, state, base, row, owner, true).await,
            OwnerGate::AsFailure(status) => (status, match status {
                Some(status) => format!("Claude OAuth profile error: HTTP {status}"),
                None => "Claude OAuth profile network error".to_string(),
            }),
        };
        if !should_retry_claude_after_unauthorized(status, row.is_active, refreshed_once) {
            return usage_fetch_failure(app, state, row, cooldown_key, status, &detail).await;
        }
        refreshed_once = true;
        access_token = match refresh_claude_snapshot(
            app,
            state,
            base,
            row,
            &tokens,
            cooldown_key,
            fetch_count,
        )
        .await
        {
            Ok(token) => token,
            Err(result) => return result,
        };
    }
}

/// A Claude access token can be dead long before its printed expiry: the CLI
/// rotates the pair whenever it refreshes, and the server invalidates the old
/// access token with it. The clock-based plan cannot see that, so a 401/403
/// from the usage endpoint is the real signal. Refresh once and retry -- but
/// never for the account the CLI is logged into (the CLI will rotate it
/// itself), and never twice within one poll.
fn should_retry_claude_after_unauthorized(
    status: Option<u16>,
    is_active: bool,
    already_refreshed: bool,
) -> bool {
    matches!(status, Some(401) | Some(403)) && !is_active && !already_refreshed
}

fn log_reset_ineligible_once(app: &UsageApp, reason: &str) {
    if !crate::usage::logging::private_allowed() { return; }
    if !matches!(reason, "surface" | "cli_version") { return; }
    static SEEN: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    let seen = SEEN.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if seen.lock().unwrap_or_else(|error| error.into_inner()).insert(reason.to_string()) {
        app.log("claude_reset_ticket_ineligible", &format!("reason={reason}"));
    }
}

/// An inactive name can still share the live CLI's refresh-token lineage.
fn shares_live_refresh_token(snapshot_refresh: &str, live_credentials: Option<&str>) -> bool {
    live_credentials.and_then(|text| credentials::claude_tokens(text).ok())
        .is_some_and(|tokens| tokens.refresh_token == snapshot_refresh)
}

/// Refresh an inactive Claude snapshot and persist the new tokens before use.
async fn refresh_claude_snapshot(
    app: &UsageApp,
    state: &UsageState,
    base: &std::path::Path,
    row: &PlannedRow,
    tokens: &credentials::ClaudeTokens,
    cooldown_key: &str,
    fetch_count: &mut usize,
) -> Result<String, FetchResult> {
    match app.live_check(row) {
        LiveIdentityCheck::Active => {
            return Err(FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::WaitForCli,
                    Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                    None,
                ),
            })
        }
        LiveIdentityCheck::Unknown => {
            return Err(FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::Error,
                    Some(ERROR_SNAPSHOT_UNAVAILABLE),
                    None,
                ),
            })
        }
        LiveIdentityCheck::Inactive => {}
    }
    // Filing X's live tokens into X's snapshot leaves X inactive by name but
    // sharing the CLI's refresh token. Rotating it here would log the terminal out.
    let live_credentials = app.claude_live_credentials();
    if shares_live_refresh_token(&tokens.refresh_token, live_credentials.as_deref()) {
        return Err(FetchResult { usage: profile_usage(row, UsageRowState::WaitForCli,
            Some(ERROR_TOKEN_EXPIRED_ACTIVE), None) });
    }
    stagger_before_fetch(fetch_count).await;
    let refreshed = match app.refresh_claude(state, &tokens.refresh_token).await {
        Ok(value) => value,
        Err(error) => return Err(refresh_failure(app, state, row, cooldown_key, error).await),
    };
    // A refresh preserves the owner of this refresh-token lineage.
    if let Some(owner) = token_owner::cached_owner(&tokens.access_token) {
        token_owner::remember_owner(&refreshed.access_token, &owner);
    }
    let next = credentials::ClaudeTokens {
        access_token: refreshed.access_token.clone(),
        refresh_token: refreshed
            .refresh_token
            .unwrap_or(tokens.refresh_token.clone()),
        expires_at_ms: refreshed.expires_at_ms,
        refresh_expires_at_ms: refreshed
            .refresh_expires_at_ms
            .or(tokens.refresh_expires_at_ms),
        subscription_type: tokens.subscription_type.clone(),
    };
    match write_snapshot(base, row, &tokens.refresh_token, move |text| {
        credentials::claude_credentials_with(text, &next)
    })
    .await
    {
        SnapshotWrite::Applied => Ok(refreshed.access_token),
        SnapshotWrite::Conflict => Err(FetchResult {
            usage: profile_usage(
                row,
                UsageRowState::Error,
                Some(ERROR_SNAPSHOT_CONFLICT),
                None,
            ),
        }),
        SnapshotWrite::Unavailable => Err(FetchResult {
            usage: profile_usage(
                row,
                UsageRowState::Error,
                Some(ERROR_SNAPSHOT_UNAVAILABLE),
                None,
            ),
        }),
    }
}

async fn fetch_codex_profile(
    app: &UsageApp,
    state: &UsageState,
    base: &std::path::Path,
    row: &PlannedRow,
    source: &str,
    cooldown_key: &str,
    fetch_count: &mut usize,
    refresh_metadata: bool,
) -> FetchResult {
    let tokens = match credentials::codex_tokens(source) {
        Ok(tokens) => tokens,
        Err(_) => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::Error,
                    Some(ERROR_SNAPSHOT_UNAVAILABLE),
                    None,
                ),
            }
        }
    };
    // auth.json carries no expiry, so this is usually None -- unknown, not
    // expired. plan_token_source then falls through to the token we already
    // hold, and a 401 from the usage endpoint is what actually triggers a
    // refresh. The second argument is None because Codex gives us no refresh
    // token expiry either.
    let plan = credentials::plan_token_source(
        row.is_active,
        tokens.access_expires_at_ms,
        None,
        Utc::now().timestamp_millis(),
    );
    let mut refreshed_once = false;
    let mut access_token = match plan {
        credentials::TokenPlan::WaitForCli => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::WaitForCli,
                    Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                    None,
                ),
            }
        }
        credentials::TokenPlan::NeedsRelogin => {
            return FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::NeedsRelogin,
                    Some(ERROR_NEEDS_RELOGIN),
                    None,
                ),
            }
        }
        credentials::TokenPlan::RefreshSnapshot => {
            let Some(old) = tokens.refresh_token.clone() else {
                return FetchResult {
                    usage: profile_usage(
                        row,
                        UsageRowState::NeedsRelogin,
                        Some(ERROR_NEEDS_RELOGIN),
                        None,
                    ),
                };
            };
            refreshed_once = true;
            match refresh_codex_snapshot(
                app,
                state,
                base,
                row,
                &tokens,
                &old,
                cooldown_key,
                fetch_count,
            )
            .await
            {
                Ok(token) => token,
                Err(result) => return result,
            }
        }
        credentials::TokenPlan::UseLive | credentials::TokenPlan::UseSnapshot => {
            tokens.access_token.clone()
        }
    };
    loop {
        stagger_before_fetch(fetch_count).await;
        let outcome =
            oauth_codex::fetch_with_token(&state.http, &access_token, tokens.account_id.as_deref())
                .await;
        let (status, detail) = match outcome {
            Ok(usage) => {
                update_codex_subscription(state, row, &usage, &access_token,
                    tokens.account_id.as_deref(), fetch_count, refresh_metadata).await;
                state.codex_usage_urls.lock().await.insert(
                    row.profile_id.clone(), usage.usage_url.clone());
                let tickets = codex_reset_tickets(state, row, &usage, &access_token,
                    tokens.account_id.as_deref(), fetch_count).await;
                return successful_fetch(
                    state,
                    row,
                    usage.five_hour,
                    usage.seven_day,
                    None,
                    None,
                    Vec::new(),
                    tickets,
                    cooldown_key,
                )
                .await
            }
            Err(error) => error,
        };
        let retry = should_retry_codex_after_unauthorized(
            status,
            row.is_active,
            refreshed_once,
            tokens.refresh_token.is_some(),
            refresh::codex_refresh_disabled(),
        );
        let Some(old) = tokens.refresh_token.clone().filter(|_| retry) else {
            return usage_fetch_failure(app, state, row, cooldown_key, status, &detail).await;
        };
        refreshed_once = true;
        access_token = match refresh_codex_snapshot(
            app,
            state,
            base,
            row,
            &tokens,
            &old,
            cooldown_key,
            fetch_count,
        )
        .await
        {
            Ok(token) => token,
            Err(result) => return result,
        };
    }
}

fn subscription_belongs_to_row(cached: &CachedSubscription, row: &PlannedRow) -> bool {
    row.identity_key.as_deref().is_some_and(|id| !id.trim().is_empty())
        && cached.identity_key == row.identity_key
}

fn matching_subscription<'a>(
    table: &'a mut std::collections::HashMap<String, CachedSubscription>,
    row: &PlannedRow,
) -> Option<&'a mut CachedSubscription> {
    table.get_mut(&row.profile_id).filter(|cached| subscription_belongs_to_row(cached, row))
}

async fn prepare_subscription_cache(state: &UsageState, rows: &[PlannedRow]) {
    let mut table = state.account_subscriptions.lock().await;
    table.retain(|id, cached| rows.iter().any(|row| {
        row.profile_id == *id && subscription_belongs_to_row(cached, row)
    }));
    for row in rows.iter().filter(|row| {
        row.identity_key.as_deref().is_some_and(|id| !id.trim().is_empty())
    }) {
        table.entry(row.profile_id.clone()).or_insert_with(|| CachedSubscription {
            identity_key: row.identity_key.clone(), ..Default::default()
        });
    }
}

fn apply_subscription_result(
    table: &mut std::collections::HashMap<String, CachedSubscription>,
    row: &PlannedRow,
    result: Result<subscription::AccountSubscription, (Option<u16>, Option<u64>)>,
    now: i64,
    expected_plan_revision: u64,
) {
    // An earlier account's response cannot replace or defer the current owner.
    let Some(cached) = matching_subscription(table, row) else { return };
    match result {
        Ok(info) => {
            // A later usage result can change the plan while billing is in flight.
            if cached.usage_plan_revision != expected_plan_revision { return; }
            cached.info = Some(info);
            cached.last_attempt_failed = false;
        }
        Err((_, retry_after)) => {
            cached.last_attempt_failed = true;
            if let Some(retry_after) = retry_after {
                let retry_ms = i64::try_from(retry_after).unwrap_or(i64::MAX).saturating_mul(1000);
                cached.next_check_at_ms = cached.next_check_at_ms.max(now.saturating_add(retry_ms));
            }
        }
    }
}

async fn update_codex_subscription(
    state: &UsageState, row: &PlannedRow, usage: &oauth_codex::CodexUsage,
    access_token: &str, account_id: Option<&str>, fetch_count: &mut usize,
    refresh_metadata: bool,
) {
    let now = Utc::now().timestamp_millis();
    let client = state.reset_http.as_ref();
    let url = account_id.and_then(|id| subscription::codex_subscription_url(&usage.usage_url, id));
    let plan_revision = {
        let mut table = state.account_subscriptions.lock().await;
        let Some(cached) = matching_subscription(&mut table, row) else { return };
        let since_attempt = now.saturating_sub(
            cached.next_check_at_ms.saturating_sub(subscription::SUBSCRIPTION_CACHE_TTL_MS));
        if refresh_metadata && !cached.last_attempt_failed && since_attempt >= 60_000 {
            cached.next_check_at_ms = 0;
        }
        if let Some(plan) = &usage.plan {
            let previous_plan = cached.last_usage_plan.as_ref()
                .or_else(|| cached.info.as_ref().and_then(|info| info.plan.as_ref()));
            let changed = previous_plan.is_some_and(|last| last != plan);
            if cached.last_usage_plan.as_ref() != Some(plan) {
                cached.usage_plan_revision = cached.usage_plan_revision.wrapping_add(1);
            }
            cached.last_usage_plan = Some(plan.clone());
            if changed || cached.info.is_none()
                || cached.info.as_ref().is_some_and(|info| info.source == SubscriptionSource::CodexUsage) {
                cached.info = Some(subscription::codex_usage(plan.clone(), Utc::now().to_rfc3339()));
                if changed && !cached.last_attempt_failed { cached.next_check_at_ms = 0; }
            }
        }
        if client.is_none() || url.is_none() || *fetch_count >= MAX_FETCH_PER_ROUND || now < cached.next_check_at_ms {
            return;
        }
        // Reserve before awaiting the network so concurrent polls cannot duplicate it.
        cached.next_check_at_ms = now + subscription::SUBSCRIPTION_CACHE_TTL_MS;
        cached.usage_plan_revision
    };
    stagger_before_fetch(fetch_count).await;
    let result = subscription::fetch_codex_at(client.unwrap(), url.unwrap(),
        access_token, account_id.unwrap()).await;
    apply_subscription_result(&mut *state.account_subscriptions.lock().await,
        row, result, now, plan_revision);
}

async fn codex_reset_tickets(state: &UsageState, row: &PlannedRow, usage: &oauth_codex::CodexUsage,
    access_token: &str, account_id: Option<&str>, fetch_count: &mut usize) -> Option<ResetTickets> {
    let count = usage.reset_count?;
    if count == 0 {
        state.reset_credit_details.lock().await.remove(&row.profile_id);
        return Some(reset_tickets::codex_tickets(0, None));
    }
    let now = Utc::now().timestamp_millis();
    let cached = state.reset_credit_details.lock().await.get(&row.profile_id).cloned();
    let stale = cached.as_ref().is_none_or(|entry| entry.available_count != count
        || now.saturating_sub(entry.fetched_at_ms) >= 3_600_000);
    if stale && *fetch_count < MAX_FETCH_PER_ROUND {
        stagger_before_fetch(fetch_count).await;
        if let Ok(credits) = oauth_codex::fetch_credits_at(&state.http, &usage.usage_url, access_token, account_id).await {
            state.reset_credit_details.lock().await.insert(row.profile_id.clone(), CachedCredits {
                fetched_at_ms: now, available_count: count, credits,
            });
        }
    }
    let details = state.reset_credit_details.lock().await.get(&row.profile_id).cloned();
    Some(reset_tickets::codex_tickets(count, details.as_ref()))
}

/// A Codex access token whose expiry we cannot read is only provably dead once
/// the server says so. Refresh once on a 401/403 and retry -- but never for the
/// account the CLI is logged into, and never twice within one poll.
fn should_retry_codex_after_unauthorized(
    status: Option<u16>,
    is_active: bool,
    already_refreshed: bool,
    has_refresh_token: bool,
    refresh_disabled: bool,
) -> bool {
    matches!(status, Some(401) | Some(403))
        && !is_active
        && !already_refreshed
        && has_refresh_token
        && !refresh_disabled
}

async fn fetch_grok_profile(
    app: &UsageApp,
    state: &UsageState,
    row: &PlannedRow,
    source: &str,
    cooldown_key: &str,
    fetch_count: &mut usize,
) -> FetchResult {
    let Some(access_key) = row.identity_key.as_deref().and_then(|identity| credentials::grok_access_token(source, identity)) else {
        return FetchResult { usage: profile_usage(row, UsageRowState::Error, Some(ERROR_SNAPSHOT_UNAVAILABLE), None) };
    };
    stagger_before_fetch(fetch_count).await;
    match oauth_grok::fetch_with_token_at(&state.http, &access_key, app.grok_usage_url()).await {
        Ok(usage) => successful_fetch(
            state, row, None, usage.seven_day, None, None, usage.model_windows, None, cooldown_key,
        ).await,
        Err((Some(401 | 403), _)) => FetchResult {
            usage: profile_usage(row, UsageRowState::WaitForCli, Some(ERROR_TOKEN_EXPIRED_ACTIVE), None),
        },
        Err((status, detail)) => usage_fetch_failure(app, state, row, cooldown_key, status, &detail).await,
    }
}

/// Refresh an inactive Codex snapshot and persist the new tokens before using
/// them. Returns the fresh access token, or the FetchResult the caller should
/// return as-is.
#[allow(clippy::too_many_arguments)]
async fn refresh_codex_snapshot(
    app: &UsageApp,
    state: &UsageState,
    base: &std::path::Path,
    row: &PlannedRow,
    tokens: &credentials::CodexTokens,
    old_refresh_token: &str,
    cooldown_key: &str,
    fetch_count: &mut usize,
) -> Result<String, FetchResult> {
    match app.live_check(row) {
        LiveIdentityCheck::Active => {
            return Err(FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::WaitForCli,
                    Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                    None,
                ),
            })
        }
        LiveIdentityCheck::Unknown => {
            return Err(FetchResult {
                usage: profile_usage(
                    row,
                    UsageRowState::Error,
                    Some(ERROR_SNAPSHOT_UNAVAILABLE),
                    None,
                ),
            })
        }
        LiveIdentityCheck::Inactive => {}
    }
    stagger_before_fetch(fetch_count).await;
    let refreshed = match refresh::refresh_codex(&state.http, old_refresh_token).await {
        Ok(value) => value,
        Err(error) => return Err(refresh_failure(app, state, row, cooldown_key, error).await),
    };
    let next = credentials::CodexTokens {
        access_token: refreshed.access_token.clone(),
        refresh_token: refreshed
            .refresh_token
            .clone()
            .or_else(|| Some(old_refresh_token.to_string())),
        account_id: tokens.account_id.clone(),
        id_token: refreshed
            .id_token
            .clone()
            .or_else(|| tokens.id_token.clone()),
        // Not written back: auth.json has no field for it.
        access_expires_at_ms: None,
    };
    let stamp = Utc::now().to_rfc3339();
    match write_snapshot(base, row, old_refresh_token, move |text| {
        credentials::codex_auth_with(text, &next, Some(&stamp))
    })
    .await
    {
        SnapshotWrite::Applied => Ok(refreshed.access_token),
        SnapshotWrite::Conflict => Err(FetchResult {
            usage: profile_usage(
                row,
                UsageRowState::Error,
                Some(ERROR_SNAPSHOT_CONFLICT),
                None,
            ),
        }),
        SnapshotWrite::Unavailable => Err(FetchResult {
            usage: profile_usage(
                row,
                UsageRowState::Error,
                Some(ERROR_SNAPSHOT_UNAVAILABLE),
                None,
            ),
        }),
    }
}

/// Re-read the live login right before refreshing, in case a switch landed
/// while this poll was in flight.
enum LiveIdentityCheck {
    /// The CLI is logged into this very account. Refreshing would race it for
    /// the same refresh token.
    Active,
    /// A different account, or none at all, is logged in. Safe to refresh.
    Inactive,
    /// The live files could not be read, or name nobody. Refuse to refresh:
    /// guessing "inactive" and being wrong logs the user out of their terminal,
    /// while guessing "active" only costs one poll's worth of numbers.
    Unknown,
}

fn live_identity_check(row: &PlannedRow) -> LiveIdentityCheck {
    let live = match row.provider {
        CliProvider::Claude => {
            ClaudePaths::resolve().map(|paths| claude::read_live_identity(&paths))
        }
        CliProvider::Codex => CodexPaths::resolve().map(|paths| codex::read_live_identity(&paths)),
        CliProvider::Grok => GrokPaths::resolve().map(|paths| grok::read_live_identity(&paths)),
    };
    classify_live_identity(live.as_ref().ok(), row.identity_key.as_deref())
}

/// `live` is None when the paths could not even be resolved.
fn classify_live_identity(
    live: Option<&CliLiveLogin>,
    row_identity: Option<&str>,
) -> LiveIdentityCheck {
    let Some(live) = live else {
        return LiveIdentityCheck::Unknown;
    };
    if live.error.is_some() {
        return LiveIdentityCheck::Unknown;
    }
    if !live.present {
        return LiveIdentityCheck::Inactive;
    }
    match (live.identity_key.as_deref(), row_identity) {
        (Some(live_key), Some(row_key)) if live_key == row_key => LiveIdentityCheck::Active,
        (Some(_), Some(_)) => LiveIdentityCheck::Inactive,
        // Somebody is logged in but one of the two sides cannot be named. Do not
        // guess: an "inactive" verdict here would let us refresh the live token.
        _ => LiveIdentityCheck::Unknown,
    }
}

enum SnapshotWrite {
    Applied,
    Conflict,
    Unavailable,
}

async fn write_snapshot<F>(
    base: &std::path::Path,
    row: &PlannedRow,
    expected_refresh_token: &str,
    rewrite: F,
) -> SnapshotWrite
where
    F: FnOnce(&str) -> Result<String, String> + Send + 'static,
{
    let base = base.to_path_buf();
    let profile_id = row.profile_id.clone();
    let provider = row.provider;
    let expected = expected_refresh_token.to_string();
    match tokio::task::spawn_blocking(move || {
        crate::cli_accounts::update_snapshot_tokens(
            &base,
            &profile_id,
            provider,
            &expected,
            rewrite,
        )
    })
    .await
    {
        Ok(Ok(SnapshotUpdate::Applied)) => SnapshotWrite::Applied,
        Ok(Ok(SnapshotUpdate::Conflict)) => SnapshotWrite::Conflict,
        Ok(Ok(SnapshotUpdate::NotFound)) | Ok(Err(_)) | Err(_) => SnapshotWrite::Unavailable,
    }
}

#[allow(clippy::too_many_arguments)]
async fn successful_fetch(
    state: &UsageState,
    row: &PlannedRow,
    five_hour: Option<crate::usage::WindowStat>,
    seven_day: Option<crate::usage::WindowStat>,
    seven_day_sonnet: Option<crate::usage::WindowStat>,
    seven_day_opus: Option<crate::usage::WindowStat>,
    model_windows: Vec<crate::usage::NamedWindow>,
    reset_tickets: Option<ResetTickets>,
    cooldown_key: &str,
) -> FetchResult {
    let fetched_at_ms = Utc::now().timestamp_millis();
    let windows = CachedWindows {
        five_hour,
        seven_day,
        seven_day_sonnet,
        seven_day_opus,
        model_windows,
        reset_tickets,
        fetched_at_ms,
        invalidated: false,
    };
    state
        .profile_usage_cache
        .lock()
        .await
        .insert(row.profile_id.clone(), windows.clone());
    // A success also clears the provider-wide pause: it proves this address is
    // not rate-limited right now, so the doubled backoff a past 429 left
    // behind must not outlive the condition it measured.
    let mut cooldowns = state.cooldowns.lock().await;
    cooldowns.remove(cooldown_key);
    cooldowns.remove(&provider_cooldown_key(row.provider));
    drop(cooldowns);
    FetchResult {
        usage: with_windows(profile_usage(row, UsageRowState::Ok, None, None), windows),
    }
}

async fn usage_fetch_failure(
    app: &UsageApp,
    state: &UsageState,
    row: &PlannedRow,
    cooldown_key: &str,
    status: Option<u16>,
    detail: &str,
) -> FetchResult {
    app.log("get_account_usage", detail);
    if status == Some(429) {
        apply_429_cooldown(state, cooldown_key, Utc::now().timestamp_millis()).await;
        let retry_at = active_cooldown(state, cooldown_key, Utc::now().timestamp_millis())
            .await
            .map(|cooldown| rfc3339(cooldown.until_ms));
        return FetchResult {
            usage: cooldown_usage(state, row, retry_at).await,
        };
    }
    FetchResult {
        usage: profile_usage(
            row,
            UsageRowState::Error,
            Some(if status.is_none() {
                ERROR_NETWORK
            } else {
                ERROR_UPSTREAM
            }),
            None,
        ),
    }
}

/// Re-capture the live CLI login into this row's snapshot, but only when the
/// live login *is* this account. Returns whether the snapshot was replaced.
///
/// The refresh plan is made before the request goes out, so an account that was
/// inactive then can be live by the time the answer comes back. In that window
/// the stored copy is simply older than the file on disk, and the recovery is
/// to take the file — not to tell the user to log in again.
async fn recapture_live_snapshot(app: &UsageApp, state: &UsageState, row: &PlannedRow) -> bool {
    if !matches!(app.live_check(row), LiveIdentityCheck::Active) {
        return false;
    }
    if row.provider == CliProvider::Claude {
        let Some(token) = app.claude_live_access_token() else { return false };
        match app.claude_owner(state, &token, false).await {
            OwnerCheck::Owner(owner) if row.identity_key.as_deref() == Some(owner.account_uuid.as_str()) => {}
            _ => return false,
        }
    }
    // Codex/Grok already store name and token together; their recapture is unchanged.
    let Ok(base) = app.data_dir() else {
        return false;
    };
    let provider = row.provider;
    #[cfg(test)]
    let test_paths = match app {
        UsageApp::Test(test) => Some((test.claude.clone(), test.codex.clone(), test.grok.clone())),
        UsageApp::Native(_) => None,
    };
    matches!(
        tokio::task::spawn_blocking(move || {
            #[cfg(test)]
            if let Some((claude, codex, grok)) = test_paths {
                return crate::cli_accounts::capture_account_with_grok(&base, &claude, &codex,
                    Some(&grok), provider, None, &token_owner::cached_owner,
                    crate::cli_accounts::UnverifiedPolicy::Refuse);
            }
            crate::cli_accounts::capture_resolved(&base, provider, None)
        })
        .await,
        Ok(Ok(_))
    )
}

async fn remember_refresh_rejection(app: &UsageApp, row: &PlannedRow) {
    let Ok(base) = app.data_dir() else {
        app.log("get_account_usage_refresh_record",
            &format!("profile={} app_data_dir_unavailable", row.profile_id),
        );
        return;
    };
    let profile_id = row.profile_id.clone();
    let rejected_at = Utc::now().to_rfc3339();
    let result = tokio::task::spawn_blocking(move || {
        crate::cli_accounts::record_refresh_rejection(&base, &profile_id, rejected_at)
    })
    .await;
    if let Err(error) = result.unwrap_or_else(|error| Err(error.to_string())) {
        app.log("get_account_usage_refresh_record",
            &format!("profile={} {error}", row.profile_id),
        );
    }
}

async fn refresh_failure(
    app: &UsageApp,
    state: &UsageState,
    row: &PlannedRow,
    cooldown_key: &str,
    error: refresh::RefreshError,
) -> FetchResult {
    // Name the row: without it the log says only that "a refresh was refused",
    // which is true of a stale snapshot, a token the CLI rotated, and a wrong
    // client id alike. profile_id is an internal handle, never an address.
    app.log("get_account_usage_refresh", &format!(
        "provider={:?} profile={} active={} {error:?}", row.provider, row.profile_id, row.is_active,
    ));
    match error {
        refresh::RefreshError::Rejected { .. } => {
            // A rejected refresh usually means the provider rotated this token
            // away while the CLI held the account, and only a human re-login
            // can fix that. But the account can also have gone live between the
            // plan and the request, in which case the live file is the newer
            // copy and re-capturing it costs nothing: park the row for one
            // cycle instead of stranding it at "needs re-login" forever.
            if recapture_live_snapshot(app, state, row).await {
                return FetchResult {
                    usage: profile_usage(
                        row,
                        UsageRowState::WaitForCli,
                        Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                        None,
                    ),
                };
            }
            remember_refresh_rejection(app, row).await;
            // A user can finish re-login after the first live check but before
            // the registry write. Re-capture once more so that race cannot put
            // a stale rejection marker back onto freshly captured tokens.
            if recapture_live_snapshot(app, state, row).await {
                return FetchResult {
                    usage: profile_usage(
                        row,
                        UsageRowState::WaitForCli,
                        Some(ERROR_TOKEN_EXPIRED_ACTIVE),
                        None,
                    ),
                };
            }
            let mut relogin_row = row.clone();
            relogin_row.needs_relogin = true;
            FetchResult {
                usage: profile_usage(
                    &relogin_row,
                    UsageRowState::NeedsRelogin,
                    Some(ERROR_NEEDS_RELOGIN),
                    None,
                ),
            }
        }
        refresh::RefreshError::Unsupported { .. } => FetchResult {
            usage: profile_usage(
                row,
                UsageRowState::Unsupported,
                Some(ERROR_CODEX_UNSUPPORTED),
                None,
            ),
        },
        refresh::RefreshError::RateLimited { retry_after_secs } => {
            let now_ms = Utc::now().timestamp_millis();
            apply_429_cooldown(state, cooldown_key, now_ms).await;
            if let Some(seconds) = retry_after_secs {
                if let Some(cooldown) = state.cooldowns.lock().await.get_mut(cooldown_key) {
                    cooldown.until_ms = cooldown
                        .until_ms
                        .max(now_ms.saturating_add((seconds as i64).saturating_mul(1000)));
                }
            }
            let retry_at = active_cooldown(state, cooldown_key, now_ms)
                .await
                .map(|cooldown| rfc3339(cooldown.until_ms));
            FetchResult {
                usage: cooldown_usage(state, row, retry_at).await,
            }
        }
        refresh::RefreshError::Network => FetchResult {
            usage: profile_usage(row, UsageRowState::Error, Some(ERROR_NETWORK), None),
        },
        refresh::RefreshError::Transient(_) => FetchResult {
            usage: profile_usage(row, UsageRowState::Error, Some(ERROR_UPSTREAM), None),
        },
    }
}

pub(crate) async fn apply_429_cooldown(state: &UsageState, account_id: &str, now_ms: i64) {
    let mut cooldowns = state.cooldowns.lock().await;
    let backoff_ms = crate::usage::next_429_backoff_ms(cooldowns.get(account_id).map(|entry| entry.backoff_ms));
    cooldowns.insert(
        account_id.to_string(),
        Cooldown {
            until_ms: now_ms.saturating_add(backoff_ms),
            backoff_ms,
        },
    );
}

async fn active_cooldown(state: &UsageState, account_id: &str, now_ms: i64) -> Option<Cooldown> {
    state
        .cooldowns
        .lock()
        .await
        .get(account_id)
        .copied()
        .filter(|cooldown| now_ms < cooldown.until_ms)
}

fn rfc3339(timestamp_ms: i64) -> String {
    chrono::DateTime::<Utc>::from_timestamp_millis(timestamp_ms)
        .map(|timestamp| timestamp.to_rfc3339())
        .unwrap_or_else(|| Utc::now().to_rfc3339())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reset_row(provider: CliProvider) -> PlannedRow {
        PlannedRow {
            profile_id: "reset-profile".into(), provider,
            label: "Reset test".into(), email: Some("owner@example.test".into()),
            plan: None, identity_key: Some(if provider == CliProvider::Claude {
                "account-a".into()
            } else {
                "acct-a".into()
            }),
            registered: true, is_active: false, needs_relogin: false,
            foreign_owner: None,
        }
    }

    fn claude_source(token: &str) -> String {
        serde_json::json!({"claudeAiOauth": {
            "accessToken": token, "refreshToken": "synthetic-refresh",
            "expiresAt": 4102444800000_i64
        }}).to_string()
    }

    fn codex_source() -> String {
        serde_json::json!({"tokens": {
            "access_token": "synthetic-codex", "account_id": "acct-a"
        }}).to_string()
    }

    fn codex_id_token_source(account: &str) -> String {
        use base64::Engine;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::json!({"https://api.openai.com/auth": {
                "chatgpt_account_id": account
            }, "exp": 4102444800_i64}).to_string());
        serde_json::json!({"tokens": {
            "access_token": "synthetic-codex-access",
            "id_token": format!("eyJhbGciOiJub25lIn0.{payload}.")
        }}).to_string()
    }

    fn codex_reset_responses() -> Vec<(u16, String)> {
        vec![(200, serde_json::json!({"credits": [{"id":"credit-a",
            "status":"available", "expires_at":"2099-01-01T00:00:00Z"}]}).to_string()),
            (500, "{}".into()), (200, r#"{"code":"reset"}"#.into())]
    }

    fn claude_status(grant: &str, extra: serde_json::Value) -> String {
        let mut block = serde_json::json!({
            "eligible": true, "at_limit": false,
            "grants": [{"id": grant, "resets_left": 1,
                "usable_now": true, "use_requires_limit": false}],
            "next_grant_id": grant,
        });
        for (key, value) in extra.as_object().unwrap() {
            block[key] = value.clone();
        }
        serde_json::json!({"cedar_ember": block}).to_string()
    }

    fn endpoints<'a>(base: &'a str, profile: &'a str, usage: &'a str,
        codex_usage: Option<&'a str>) -> ResetEndpoints<'a> {
        ResetEndpoints { claude_base: base, claude_profile_url: profile,
            claude_usage_url: usage, codex_usage_url: codex_usage }
    }

    fn owner_body(org: &str) -> String {
        owner_body_for("account-a", org)
    }

    fn owner_body_for(account: &str, org: &str) -> String {
        serde_json::json!({"account": {"uuid": account},
            "organization": {"uuid": org}}).to_string()
    }

    fn request_body(request: &str) -> serde_json::Value {
        serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap()
    }

    #[test]
    fn api_reset_row_binds_provider_and_keeps_pc_selection_and_live_rows() {
        let p = profile("registered-a", CliProvider::Claude, "A", "account-a");
        assert_eq!(reset_ticket_row(std::slice::from_ref(&p), &[], &p.id, true, Some(CliProvider::Codex))
            .err().as_deref(), Some("reset_ticket.error.profile_not_found"));
        assert_eq!(reset_ticket_row(std::slice::from_ref(&p), &[], &p.id, false, Some(CliProvider::Codex))
            .unwrap().provider, CliProvider::Claude);
        assert_eq!(reset_ticket_row(&[], &[], "missing", false, None).err().as_deref(), Some("Unknown profile id"));
        assert_eq!(reset_ticket_row(&[], &[], "missing", true, Some(CliProvider::Claude)).err().as_deref(), Some("reset_ticket.error.profile_not_found"));
        let live = live(CliProvider::Claude, Some("account-a"), None);
        assert_eq!(reset_ticket_row(&[], &[live], "live:claude", true, Some(CliProvider::Claude)).unwrap().profile_id, "live:claude");
    }

    #[tokio::test]
    async fn api_reset_shared_unconfirmed_request_both_surface_orders() {
        // PC and API enter use_reset_ticket_inner with the same managed state;
        // their only differences are optional row binding and log policy.
        for provider in [CliProvider::Claude, CliProvider::Codex] {
            for pc_first in [true, false] {
                let first_id = if pc_first { "pc-request" } else { "api-request" };
                let second_id = if pc_first { "api-request" } else { "pc-request" };
                let responses = if provider == CliProvider::Claude {
                    vec![(200, claude_status("grant-a", serde_json::json!({}))),
                        (500, "{}".into()),
                        (200, claude_status("grant-a", serde_json::json!({}))),
                        (200, r#"{"result":"reset","resets_left":0}"#.into())]
                } else {
                    vec![(200, serde_json::json!({"credits": [{"id":"credit-a", "status":"available", "expires_at":"2099-01-01T00:00:00Z"}]}).to_string()),
                        (500, "{}".into()), (200, r#"{"code":"reset"}"#.into())]
                };
                let (base, received) = reset_tickets::fake_http_sequence(responses).await;
                let profile_url = format!("{base}/profile");
                let usage_url = format!("{base}/usage");
                let codex_url = format!("{base}/backend-api/wham/usage");
                let urls = endpoints(&base, &profile_url, &usage_url, Some(&codex_url));
                let token = format!("api-reset-cross-{provider:?}-{pc_first}");
                cache_owner(&token);
                let source = if provider == CliProvider::Claude { claude_source(&token) } else { codex_source() };
                let state = UsageState::new();
                let row = reset_row(provider);
                let first = use_reset_ticket_inner(&state, &row, Ok(source.clone()), first_id,
                    if pc_first { Some("owner@example.test") } else { None }, &urls).await.unwrap();
                assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
                assert!(!first.retry_of_unconfirmed);
                let second = use_reset_ticket_inner(&state, &row, Ok(source.clone()), second_id,
                    if pc_first { None } else { Some("owner@example.test") }, &urls).await.unwrap();
                assert_eq!(second.kind, ResetTicketOutcomeKind::Reset);
                assert!(second.retry_of_unconfirmed);
                assert!(state.reset_unsettled.lock().await.is_empty());
                // The successful second response was lost. The same caller ID
                // must replay the settled result, never start another claim.
                let third = use_reset_ticket_inner(&state, &row, Ok(source), second_id,
                    if pc_first { None } else { Some("owner@example.test") }, &urls).await.unwrap();
                assert_eq!(third, second);
                // The settled operation needs no current credentials to replay.
                let after_expiry = use_reset_ticket_inner(&state, &row,
                    Err(ERROR_SNAPSHOT_UNAVAILABLE.into()), second_id, None, &urls).await.unwrap();
                // A live:* row can change owner while a lost reply is retried.
                // The same operation must not start a claim on that new owner.
                let mut other = row.clone();
                other.identity_key = Some(if provider == CliProvider::Claude { "account-b" } else { "acct-b" }.into());
                other.email = Some("other@example.test".into());
                let other_token = format!("{token}-other");
                token_owner::remember_owner(&other_token, &token_owner::TokenOwner {
                    account_uuid: "account-b".into(), email: other.email.clone(),
                    organization_uuid: Some("org-b".into()),
                });
                let other_source = if provider == CliProvider::Claude { claude_source(&other_token) }
                    else { codex_source().replace("acct-a", "acct-b") };
                let changed_owner = use_reset_ticket_inner(&state, &other, Ok(other_source), second_id, None, &urls).await.unwrap();
                assert_eq!((after_expiry, changed_owner.kind),
                    (second, ResetTicketOutcomeKind::OwnerMismatch));
                let requests = received.await.unwrap();
                assert_eq!(requests.len(), if provider == CliProvider::Claude { 4 } else { 3 });
                let posts: Vec<_> = requests.iter().filter(|request| request.starts_with("POST ")).collect();
                assert_eq!(posts.len(), 2);
                assert_eq!(request_body(posts[0]), request_body(posts[1]));
                let id_key = if provider == CliProvider::Claude { "request_id" } else { "redeem_request_id" };
                assert_eq!(request_body(posts[1])[id_key], first_id);
            }
        }
    }

    #[tokio::test]
    async fn codex_id_token_receipt_survives_unreadable_credentials_both_orders() {
        for pc_first in [true, false] {
            let (base, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
            let url = format!("{base}/backend-api/wham/usage");
            let urls = endpoints(&base, &base, &base, Some(&url));
            let state = UsageState::new();
            let row = reset_row(CliProvider::Codex);
            let source = codex_id_token_source("acct-a");
            let (p, a) = if pc_first { ("pc-request", "api-request") }
                else { ("api-request", "pc-request") };
            let first = use_reset_ticket_inner(&state, &row, Ok(source.clone()), p, None, &urls).await.unwrap();
            assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
            let settled = use_reset_ticket_inner(&state, &row, Ok(source.clone()), a, None, &urls).await.unwrap();
            assert_eq!(settled.kind, ResetTicketOutcomeKind::Reset);
            assert!(settled.retry_of_unconfirmed);
            let readable = use_reset_ticket_inner(&state, &row, Ok(source), a, None, &urls).await.unwrap();
            let unreadable = use_reset_ticket_inner(&state, &row,
                Err(ERROR_SNAPSHOT_UNAVAILABLE.into()), a, None, &urls).await.unwrap();
            assert_eq!(readable, settled);
            assert_eq!(unreadable, settled);
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), 3);
            let posts: Vec<_> = requests.iter().filter(|r| r.starts_with("POST ")).collect();
            assert_eq!(request_body(posts[0]), request_body(posts[1]));
            assert_eq!(request_body(posts[1])["redeem_request_id"], p);
            assert_eq!(request_body(posts[1])["credit_id"], "credit-a");
            assert!(requests.iter().all(|r| !r.to_ascii_lowercase().contains("chatgpt-account-id:")));
        }
    }

    #[tokio::test]
    async fn codex_id_token_live_replay_refuses_a_different_owner() {
        let (base, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
        let url = format!("{base}/backend-api/wham/usage");
        let urls = endpoints(&base, &base, &base, Some(&url));
        let state = UsageState::new();
        let mut row = reset_row(CliProvider::Codex);
        row.profile_id = "live:codex".into(); row.registered = false; row.is_active = true;
        let source = codex_id_token_source("acct-a");
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(source.clone()), "P", None, &urls)
            .await.unwrap().kind, ResetTicketOutcomeKind::Unconfirmed);
        let settled = use_reset_ticket_inner(&state, &row, Ok(source), "A", None, &urls).await.unwrap();
        assert_eq!(settled.kind, ResetTicketOutcomeKind::Reset);
        row.identity_key = Some("acct-b".into()); row.email = None;
        let changed = use_reset_ticket_inner(&state, &row, Ok(codex_id_token_source("acct-b")),
            "A", None, &urls).await.unwrap();
        assert_eq!(changed.kind, ResetTicketOutcomeKind::OwnerMismatch);
        // Even unchanged metadata cannot hide an owner change in the same document.
        row.identity_key = Some("acct-a".into());
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(codex_id_token_source("acct-b")),
            "A", None, &urls).await.unwrap().kind, ResetTicketOutcomeKind::OwnerMismatch);
        assert_eq!(received.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn codex_id_token_live_to_registered_keeps_pending_and_receipt() {
        let (base, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
        let url = format!("{base}/backend-api/wham/usage");
        let urls = endpoints(&base, &base, &base, Some(&url));
        let state = UsageState::new();
        let saved = reset_row(CliProvider::Codex);
        let mut live = saved.clone();
        live.profile_id = "live:codex".into(); live.registered = false; live.is_active = true;
        let source = codex_id_token_source("acct-a");
        assert_eq!(use_reset_ticket_inner(&state, &live, Ok(source.clone()), "P", None, &urls)
            .await.unwrap().kind, ResetTicketOutcomeKind::Unconfirmed);
        let settled = use_reset_ticket_inner(&state, &saved, Ok(source), "A", None, &urls).await.unwrap();
        assert_eq!(settled.kind, ResetTicketOutcomeKind::Reset);
        assert!(settled.retry_of_unconfirmed);
        assert_eq!(use_reset_ticket_inner(&state, &live, Err(ERROR_SNAPSHOT_UNAVAILABLE.into()),
            "A", None, &urls).await.unwrap(), settled);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 3);
        let posts: Vec<_> = requests.iter().filter(|r| r.starts_with("POST ")).collect();
        assert_eq!(request_body(posts[0]), request_body(posts[1]));
        assert_eq!(request_body(posts[1])["redeem_request_id"], "P");
    }

    #[tokio::test]
    async fn api_reset_unsupported_provider_sends_no_request() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![]).await;
        let state = UsageState::new();
        let result = use_reset_ticket_inner(&state, &reset_row(CliProvider::Grok), Ok("{}".into()),
            "api-request", None, &endpoints(&base, &base, &base, None)).await;
        assert_eq!(result.err().as_deref(), Some("Reset tickets are not supported for Grok"));
        assert!(received.await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn codex_settled_receipt_survives_malformed_id_token() {
        let mut mismatches = Vec::new();
        for explicit_account in [true, false] {
            for pc_first in [true, false] {
                let (base, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
                let url = format!("{base}/backend-api/wham/usage");
                let urls = endpoints(&base, &base, &base, Some(&url));
                let state = UsageState::new();
                let row = reset_row(CliProvider::Codex);
                let mut source: serde_json::Value = serde_json::from_str(&codex_id_token_source("acct-a")).unwrap();
                if explicit_account { source["tokens"]["account_id"] = "acct-a".into(); }
                let (p, a) = if pc_first { ("pc-request", "api-request") }
                    else { ("api-request", "pc-request") };
                let email = if pc_first { None } else { Some("owner@example.test") };
                assert_eq!(use_reset_ticket_inner(&state, &row, Ok(source.to_string()), p,
                    email, &urls).await.unwrap().kind, ResetTicketOutcomeKind::Unconfirmed);
                let settled = use_reset_ticket_inner(&state, &row, Ok(source.to_string()), a,
                    Some("owner@example.test"), &urls).await.unwrap();
                assert_eq!(settled.kind, ResetTicketOutcomeKind::Reset);
                assert!(settled.retry_of_unconfirmed);
                // Still readable JSON and access credentials, but no usable
                // current ID-token evidence. Only the historical receipt is needed.
                source["tokens"]["id_token"] = "one".into();
                let replay = use_reset_ticket_inner(&state, &row, Ok(source.to_string()), a,
                    Some("OWNER@EXAMPLE.TEST"), &urls).await.unwrap();
                if replay != settled { mismatches.push((explicit_account, pc_first, replay, settled)); }
                let requests = received.await.unwrap();
                assert_eq!(requests.len(), 3);
                let posts: Vec<_> = requests.iter().filter(|r| r.starts_with("POST ")).collect();
                assert_eq!(posts.len(), 2);
                assert_eq!(request_body(posts[0]), request_body(posts[1]));
                assert_eq!(request_body(posts[1])["redeem_request_id"], p);
                assert_eq!(request_body(posts[1])["credit_id"], "credit-a");
                assert_eq!(requests.iter().any(|r| r.to_ascii_lowercase()
                    .contains("chatgpt-account-id: acct-a")), explicit_account);
            }
        }
        assert!(mismatches.is_empty(), "receipt changed (explicit account / PC first / replay / settled): {mismatches:?}");
    }

    #[tokio::test]
    async fn codex_malformed_receipt_keeps_owner_and_fresh_claim_guards() {
        use ResetTicketOutcomeKind::*;
        let (base, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
        let url = format!("{base}/backend-api/wham/usage");
        let urls = endpoints(&base, &base, &base, Some(&url));
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        let source = codex_id_token_source("acct-a");
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(source.clone()), "P", None, &urls)
            .await.unwrap().kind, Unconfirmed);
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(source.clone()), "A", None, &urls)
            .await.unwrap().kind, Reset);
        let mut malformed: serde_json::Value = serde_json::from_str(&source).unwrap();
        malformed["tokens"]["id_token"] = "one".into();
        for explicit_account in [true, false] {
            if explicit_account { malformed["tokens"]["account_id"] = "acct-a".into(); }
            else { malformed["tokens"].as_object_mut().unwrap().remove("account_id"); }
            // No settled receipt for a new id: no fresh claim is permitted.
            assert_eq!(use_reset_ticket_inner(&state, &row, Ok(malformed.to_string()),
                "fresh-request", None, &urls).await.unwrap().kind, TokenStale);
            let mut live = row.clone();
            live.profile_id = "live:codex".into(); live.registered = false; live.is_active = true;
            assert_eq!(use_reset_ticket_inner(&state, &live, Ok(malformed.to_string()),
                "A", None, &urls).await.unwrap().kind, TokenStale);
        }
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(malformed.to_string()), "A",
            Some("other@example.test"), &urls).await.unwrap().kind, OwnerMismatch);
        let mut foreign = row.clone();
        foreign.foreign_owner = Some(ForeignTokenOwner { account_uuid: "acct-b".into(),
            email: None, detected_at: "now".into() });
        assert_eq!(use_reset_ticket_inner(&state, &foreign, Ok(malformed.to_string()), "A",
            None, &urls).await.unwrap().kind, OwnerMismatch);
        // Positive contradictory evidence still overrides a historical receipt,
        // including an explicit foreign account beside an undecodable ID token.
        malformed["tokens"]["account_id"] = "acct-b".into();
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(malformed.to_string()), "A",
            None, &urls).await.unwrap().kind, OwnerMismatch);
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(codex_id_token_source("acct-b")), "A",
            None, &urls).await.unwrap().kind, OwnerMismatch);
        let mut other = row.clone(); other.identity_key = Some("acct-b".into());
        assert_eq!(use_reset_ticket_inner(&state, &other, Ok(codex_id_token_source("acct-b")), "A",
            None, &urls).await.unwrap().kind, OwnerMismatch);
        assert_eq!(received.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn codex_registered_command_replays_receipt_after_id_token_corruption() {
        let mut mismatches = Vec::new();
        for explicit_account in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path();
            let id = "codex-receipt-a";
            let mut source: serde_json::Value = serde_json::from_str(&codex_id_token_source("acct-a")).unwrap();
            if explicit_account { source["tokens"]["account_id"] = "acct-a".into(); }
            let profile = CliAccountProfile { id: id.into(), provider: CliProvider::Codex,
                label: "Saved receipt test".into(), email: Some("owner@example.test".into()),
                identity_key: "acct-a".into(), plan: None, org_name: None, captured_at: "now".into(),
                last_switched_at: None, needs_relogin: false, refresh_rejected_at: None,
                foreign_token_owner: None };
            std::fs::write(base.join("cli_accounts.json"), serde_json::json!({"version":1,
                "profiles":[profile], "active":{}}).to_string()).unwrap();
            std::fs::create_dir_all(base.join("cli_account_snapshots")).unwrap();
            let snapshot = base.join("cli_account_snapshots").join(format!("{id}.json"));
            let save = |source: &serde_json::Value| std::fs::write(&snapshot, serde_json::json!({
                "version":1, "provider":"codex", "captured_at":"now", "auth_text":source.to_string(),
            }).to_string()).unwrap();
            save(&source);
            let (endpoint, received) = reset_tickets::fake_http_sequence(codex_reset_responses()).await;
            let app = || UsageApp::Test(TestUsageApp { base: base.to_path_buf(), endpoint: endpoint.clone(),
                claude: ClaudePaths { store: claude::CredentialStore::File,
                    credentials: base.join("absent-claude-credentials.json"), claude_json: base.join("absent-claude.json") },
                codex: CodexPaths { auth: base.join("absent-codex-auth.json") },
                grok: GrokPaths { auth: base.join("absent-grok-auth.json"), lock: base.join("grok.lock") },
                grok_notice: None,
            });
            let state = UsageState::new();
            // Traverse actual file-backed command row and snapshot-source resolution.
            assert_eq!(use_reset_ticket_command(app(), &state, id.into(), "P".into(), None,
                false, None).await.unwrap().kind, ResetTicketOutcomeKind::Unconfirmed);
            let settled = use_reset_ticket_command(app(), &state, id.into(), "A".into(),
                Some("owner@example.test".into()), true, Some(CliProvider::Codex)).await.unwrap();
            assert_eq!(settled.kind, ResetTicketOutcomeKind::Reset);
            assert!(settled.retry_of_unconfirmed);
            source["tokens"]["id_token"] = "one".into(); save(&source);
            let replay = use_reset_ticket_command(app(), &state, id.into(), "A".into(),
                Some("owner@example.test".into()), true, Some(CliProvider::Codex)).await.unwrap();
            if replay != settled { mismatches.push((explicit_account, replay, settled)); }
            assert_eq!(received.await.unwrap().len(), 3);
        }
        assert!(mismatches.is_empty(), "registered receipt changed (explicit account / replay / settled): {mismatches:?}");
    }

    #[tokio::test]
    async fn claude_reset_happy_path_and_exact_body() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (200, r#"{"result":"reset","resets_left":0}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let result = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
            Ok(claude_source("happy-token")), "request-a", Some("OWNER@EXAMPLE.TEST"),
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(result.kind, ResetTicketOutcomeKind::Reset);
        assert!(!result.retry_of_unconfirmed);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].starts_with("GET /profile "));
        assert!(requests[1].starts_with("GET /usage "));
        assert!(requests[2].starts_with("POST /api/organizations/org-a/reset_rate_limits "));
        assert_eq!(request_body(&requests[2]), serde_json::json!({
            "program": "cedar_ember", "grant_id": "grant-a", "request_id": "request-a"
        }));
    }

    #[tokio::test]
    async fn claude_checks_stop_before_post() {
        use ResetTicketOutcomeKind::*;
        let cases = [
            ("foreign", owner_body("org-a").replace("account-a", "other"),
                claude_status("grant-a", serde_json::json!({})), OwnerMismatch, 1),
            ("invalid-org", owner_body("org/../x"),
                claude_status("grant-a", serde_json::json!({})), Unavailable, 1),
            ("no-grant", owner_body("org-a"),
                claude_status("grant-a", serde_json::json!({"grants": []})), NoTicket, 2),
            ("cooldown", owner_body("org-a"),
                claude_status("grant-a", serde_json::json!({
                    "cooldown_until": "2099-01-01T00:00:00Z"
                })), Cooldown, 2),
            ("requires", owner_body("org-a"),
                claude_status("grant-a", serde_json::json!({"grants": [{
                    "id": "grant-a", "resets_left": 1,
                    "usable_now": false, "use_requires_limit": true
                }]})), NothingToReset, 2),
        ];
        for (name, owner, usage_body, expected, count) in cases {
            let responses = if count == 1 { vec![(200, owner)] }
                else { vec![(200, owner), (200, usage_body)] };
            let (base, received) = reset_tickets::fake_http_sequence(responses).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            let result = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
                Ok(claude_source(name)), "request-a", None,
                &endpoints(&base, &profile, &usage, None)).await.unwrap();
            assert_eq!(result.kind, expected, "{name}");
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), count, "{name}");
            assert!(requests.iter().all(|request| !request.starts_with("POST")));
        }
    }

    #[tokio::test]
    async fn claude_unconfirmed_reuses_key_and_clears_on_reset() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (500, "{}".into()),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (200, r#"{"result":"reset"}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        let urls = endpoints(&base, &profile, &usage, None);
        let first = use_reset_ticket_inner(&state, &row, Ok(claude_source("retry-token")),
            "first-id", None, &urls).await.unwrap();
        assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
        assert_eq!(
            state.reset_unsettled.lock().await.get("claude:account-a")
                .unwrap().target_id.as_deref(),
            Some("grant-a"),
        );
        state.reset_unsettled.lock().await
            .get_mut("claude:account-a").unwrap().started_at_ms =
            Utc::now().timestamp_millis() + 60_000;
        let second = use_reset_ticket_inner(&state, &row, Ok(claude_source("retry-token")),
            "second-id", None, &urls).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::Reset);
        assert!(second.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.get("claude:account-a").is_none());
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 5);
        assert_eq!(request_body(&requests[2])["request_id"], "first-id");
        assert_eq!(request_body(&requests[4])["request_id"], "first-id");
        assert_eq!(request_body(&requests[4])["grant_id"], "grant-a");
    }

    #[tokio::test]
    async fn claude_reuse_different_grant_and_cooldown() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({
                "cooldown_until": "2099-01-01T00:00:00Z"
            }))),
            (200, claude_status("grant-b", serde_json::json!({}))),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        state.reset_unsettled.lock().await.insert("claude:account-a".into(), UnsettledReset {
            identity: "account-a".into(),
            request_id: "first-id".into(), target_id: Some("grant-a".into()),
            started_at_ms: Utc::now().timestamp_millis(),
        });
        let urls = endpoints(&base, &profile, &usage, None);
        let cooldown = use_reset_ticket_inner(&state, &row, Ok(claude_source("different-token")),
            "second-id", None, &urls).await.unwrap();
        assert_eq!(cooldown.kind, ResetTicketOutcomeKind::Cooldown);
        assert!(cooldown.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.contains_key("claude:account-a"));
        let settled = use_reset_ticket_inner(&state, &row, Ok(claude_source("different-token")),
            "third-id", None, &urls).await.unwrap();
        assert_eq!(settled.kind, ResetTicketOutcomeKind::OfferChanged);
        assert!(settled.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.is_empty());
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests.iter().all(|request| !request.starts_with("POST")));
    }

    #[tokio::test]
    async fn claude_no_remaining_tickets_clears_unsettled_without_post() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({"grants": []}))),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        state.reset_unsettled.lock().await.insert("claude:account-a".into(), UnsettledReset {
            identity: "account-a".into(),
            request_id: "original-id".into(), target_id: Some("grant-a".into()),
            started_at_ms: Utc::now().timestamp_millis(),
        });
        let outcome = use_reset_ticket_inner(&state, &row,
            Ok(claude_source("no-remaining-token")), "fresh-id", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::NoTicket);
        assert!(outcome.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.is_empty());
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|request| !request.starts_with("POST")));
    }

    #[tokio::test]
    async fn claude_unknown_precheck_keeps_unsettled_without_post() {
        let cases = [
            ("missing", serde_json::json!({"cedar_ember": null})),
            ("unavailable", serde_json::json!({"cedar_ember": {
                "eligible": false, "ineligible_reason": "unavailable"
            }})),
        ];
        for (name, body) in cases {
            let (base, received) = reset_tickets::fake_http_sequence(vec![
                (200, owner_body("org-a")),
                (200, body.to_string()),
            ]).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            let row = reset_row(CliProvider::Claude);
            let original = UnsettledReset {
                identity: "account-a".into(), request_id: "original-id".into(),
                target_id: Some("grant-a".into()),
                started_at_ms: Utc::now().timestamp_millis(),
            };
            state.reset_unsettled.lock().await.insert(
                "claude:account-a".into(), original.clone(),
            );
            let outcome = use_reset_ticket_inner(
                &state, &row, Ok(claude_source(&format!("unknown-{name}"))),
                "fresh-id", None, &endpoints(&base, &profile, &usage, None),
            ).await.unwrap();
            assert_eq!(outcome.kind, ResetTicketOutcomeKind::Unavailable, "{name}");
            assert!(outcome.retry_of_unconfirmed);
            assert_eq!(state.reset_unsettled.lock().await.get("claude:account-a"), Some(&original));
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), 2);
            assert!(requests.iter().all(|request| !request.starts_with("POST")));
        }
    }

    #[tokio::test]
    async fn live_claude_account_change_does_not_reuse_another_identity() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body_for("account-x", "org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (500, "{}".into()),
            (200, owner_body_for("account-y", "org-a")),
            (200, claude_status("grant-b", serde_json::json!({}))),
            (200, r#"{"result":"reset"}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let urls = endpoints(&base, &profile, &usage, None);
        let state = UsageState::new();
        let mut row = reset_row(CliProvider::Claude);
        row.profile_id = "live:claude".into();
        row.identity_key = None;
        row.registered = false;
        let first = use_reset_ticket_inner(
            &state, &row, Ok(claude_source("live-account-x")),
            "first-id", None, &urls,
        ).await.unwrap();
        assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
        assert!(state.reset_unsettled.lock().await.contains_key("claude:account-x"));
        let second = use_reset_ticket_inner(
            &state, &row, Ok(claude_source("live-account-y")),
            "second-id", None, &urls,
        ).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::Reset);
        assert!(!second.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.contains_key("claude:account-x"));
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 6);
        assert_eq!(request_body(&requests[2])["request_id"], "first-id");
        assert_eq!(request_body(&requests[5])["request_id"], "second-id");
    }

    #[tokio::test]
    async fn registered_claude_row_reuses_the_live_accounts_attempt() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (500, "{}".into()),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (200, r#"{"result":"reset"}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let urls = endpoints(&base, &profile, &usage, None);
        let state = UsageState::new();
        let mut row = reset_row(CliProvider::Claude);
        row.profile_id = "live:claude".into();
        row.identity_key = None;
        row.registered = false;
        let first = use_reset_ticket_inner(
            &state, &row, Ok(claude_source("register-token")),
            "first-id", None, &urls,
        ).await.unwrap();
        assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
        row.profile_id = "registered-x".into();
        row.identity_key = Some("account-a".into());
        row.registered = true;
        let second = use_reset_ticket_inner(
            &state, &row, Ok(claude_source("register-token")),
            "second-id", None, &urls,
        ).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::Reset);
        assert!(second.retry_of_unconfirmed);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 5);
        assert_eq!(request_body(&requests[4])["request_id"], "first-id");
    }

    #[tokio::test]
    async fn future_unsettled_time_is_live_and_mismatched_identity_is_ignored() {
        let state = UsageState::new();
        let original = UnsettledReset {
            identity: "account-a".into(), request_id: "first-id".into(),
            target_id: Some("grant-a".into()),
            started_at_ms: Utc::now().timestamp_millis() + 60_000,
        };
        state.reset_unsettled.lock().await.insert(
            "claude:account-a".into(), original.clone(),
        );
        assert_eq!(
            live_unsettled(&state, "claude:account-a", "account-a").await,
            Some(original.clone()),
        );
        assert_eq!(live_unsettled(&state, "claude:account-a", "account-b").await, None);
        assert_eq!(state.reset_unsettled.lock().await.get("claude:account-a"), Some(&original));
    }

    #[tokio::test]
    async fn claude_unavailable_result_is_unconfirmed() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (200, r#"{"result":"unavailable"}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        let result = use_reset_ticket_inner(&state, &row,
            Ok(claude_source("unavailable-token")), "request-a", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(result.kind, ResetTicketOutcomeKind::Unconfirmed);
        assert!(state.reset_unsettled.lock().await.contains_key("claude:account-a"));
        assert_eq!(received.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn claude_server_already_used_remains_confirmed() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (200, claude_status("grant-a", serde_json::json!({}))),
            (200, r#"{"result":"already_used"}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let outcome = use_reset_ticket_inner(
            &state, &reset_row(CliProvider::Claude),
            Ok(claude_source("already-used-token")), "fresh-id", None,
            &endpoints(&base, &profile, &usage, None),
        ).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::AlreadyUsed);
        assert!(!outcome.retry_of_unconfirmed);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[2].starts_with("POST "));
    }

    async fn remember_status(state: &UsageState, account: &str, org: &str, body: &str,
        age_ms: i64) {
        let value: serde_json::Value = serde_json::from_str(body).unwrap();
        let ask = reset_tickets::StatusAsk {
            seq: reset_tickets::next_status_seq(),
            at_ms: Utc::now().timestamp_millis() - age_ms,
        };
        state.reset_claude_status.lock().await.remember("reset-profile", account, Some(org),
            reset_tickets::parse_claude_status(&value).as_ref(), ask);
        assert!(state.reset_claude_status.lock().await.get("reset-profile").is_some());
    }

    fn cache_owner(token: &str) {
        token_owner::remember_owner(token, &TokenOwner {
            account_uuid: "account-a".into(), email: None,
            organization_uuid: Some("org-a".into()),
        });
    }

    fn cache_numbers(cache: &mut std::collections::HashMap<String, CachedWindows>) {
        cache.insert("reset-profile".into(), CachedWindows {
            five_hour: None,
            seven_day: Some(crate::usage::WindowStat { pct: 100.0, resets_at: "later".into() }),
            seven_day_sonnet: None, seven_day_opus: None, model_windows: Vec::new(),
            reset_tickets: None, fetched_at_ms: Utc::now().timestamp_millis(), invalidated: false,
        });
    }

    const RATE_LIMITED_BODY: &str =
        r#"{"error":{"type":"rate_limit_error","message":"Rate limited. Please try again later."}}"#;

    #[tokio::test]
    async fn claude_failed_check_claims_on_the_remembered_status() {
        let unavailable = serde_json::json!({"cedar_ember": {
            "eligible": false, "ineligible_reason": "unavailable"
        }}).to_string();
        // Claude Code's `Je` calls a fieldless or non-object body a failed
        // fetch (an in-band error), not an answer.
        let cases = [
            ("rate-limited", 429, RATE_LIMITED_BODY.to_string()),
            ("server-error", 503, "{}".to_string()),
            ("unreadable", 200, "not-json".to_string()),
            ("fieldless", 200, "{}".to_string()),
            ("non-object", 200, "[]".to_string()),
            ("unavailable-block", 200, unavailable),
        ];
        for (name, status, body) in cases {
            let (base, received) = reset_tickets::fake_http_sequence(vec![
                (200, owner_body("org-a")),
                (status, body),
                (200, r#"{"result":"reset","resets_left":5}"#.into()),
            ]).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            remember_status(&state, "account-a", "org-a",
                &claude_status("grant-a", serde_json::json!({})), 60_000).await;
            let outcome = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
                Ok(claude_source(&format!("remembered-{name}"))), "request-a", None,
                &endpoints(&base, &profile, &usage, None)).await.unwrap();
            assert_eq!(outcome.kind, ResetTicketOutcomeKind::Reset, "{name}");
            assert_eq!(outcome.resets_left, Some(5), "{name}");
            assert_eq!(outcome.trace.step, Some(ResetStep::Claim), "{name}");
            assert!(outcome.trace.remembered_status, "{name}");
            assert!(state.reset_claude_status.lock().await.is_empty(),
                "{name}: a spent grant must not carry another press");
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), 3, "{name}");
            assert!(requests[1].starts_with("GET /usage "), "{name}");
            assert_eq!(request_body(&requests[2]), serde_json::json!({
                "program": "cedar_ember", "grant_id": "grant-a", "request_id": "request-a"
            }), "{name}");
        }
    }

    #[tokio::test]
    async fn claude_unreachable_check_claims_on_the_remembered_status() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, r#"{"result":"reset","resets_left":5}"#.into()),
        ]).await;
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let unreachable = format!("http://{}/usage", closed.local_addr().unwrap());
        drop(closed);
        let profile = format!("{base}/profile");
        let state = UsageState::new();
        cache_owner("remembered-unreachable");
        remember_status(&state, "account-a", "org-a",
            &claude_status("grant-a", serde_json::json!({})), 60_000).await;
        let outcome = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
            Ok(claude_source("remembered-unreachable")), "request-a", None,
            &endpoints(&base, &profile, &unreachable, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::Reset);
        assert!(outcome.trace.remembered_status);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("POST /api/organizations/org-a/reset_rate_limits "));
    }

    #[tokio::test]
    async fn claude_failed_check_without_a_usable_remembered_status_sends_nothing() {
        let usable = claude_status("grant-a", serde_json::json!({}));
        let not_usable = claude_status("grant-a", serde_json::json!({"grants": [{
            "id": "grant-a", "resets_left": 1, "usable_now": false, "use_requires_limit": true
        }]}));
        let cases = [
            ("nothing-remembered", None),
            ("other-account", Some(("account-b", "org-a", usable.as_str(), 60_000))),
            ("other-organization", Some(("account-a", "org-b", usable.as_str(), 60_000))),
            ("too-old", Some((
                "account-a", "org-a", usable.as_str(), REMEMBERED_STATUS_MAX_MS + 1,
            ))),
            ("not-usable", Some(("account-a", "org-a", not_usable.as_str(), 60_000))),
        ];
        for (name, remembered) in cases {
            let (base, received) = reset_tickets::fake_http_sequence(vec![
                (429, RATE_LIMITED_BODY.into()),
            ]).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            let row = reset_row(CliProvider::Claude);
            let token = format!("unremembered-{name}");
            cache_owner(&token);
            if let Some((account, org, body, age_ms)) = remembered {
                remember_status(&state, account, org, body, age_ms).await;
            }
            cache_numbers(&mut *state.profile_usage_cache.lock().await);
            let outcome = use_reset_ticket_inner(&state, &row, Ok(claude_source(&token)),
                "request-a", None, &endpoints(&base, &profile, &usage, None)).await.unwrap();
            assert_eq!(outcome.kind, ResetTicketOutcomeKind::RateLimited, "{name}");
            assert_eq!(outcome.trace.step, Some(ResetStep::Status), "{name}");
            assert_eq!(outcome.trace.http_status, Some(429), "{name}");
            assert!(!outcome.trace.remembered_status, "{name}");
            assert!(cached_profile_windows(&state, &row.profile_id,
                Utc::now().timestamp_millis()).await.is_some(),
                "{name}: a 429 must not drop the row's numbers");
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), 1, "{name}");
            assert!(requests[0].starts_with("GET /usage "), "{name}");
        }
    }

    #[tokio::test]
    async fn claude_answers_from_the_check_are_not_replaced_by_the_remembered_status() {
        for (name, status, body, expected) in [
            ("unauthorized", 401, "{}".to_string(), ResetTicketOutcomeKind::AuthError),
            ("forbidden", 403, "{}".to_string(), ResetTicketOutcomeKind::AuthError),
            ("no-block", 200, r#"{"cedar_ember":null}"#.to_string(),
                ResetTicketOutcomeKind::Unavailable),
        ] {
            let (base, received) = reset_tickets::fake_http_sequence(vec![(status, body)]).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            let token = format!("answered-{name}");
            cache_owner(&token);
            remember_status(&state, "account-a", "org-a",
                &claude_status("grant-a", serde_json::json!({})), 60_000).await;
            let outcome = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
                Ok(claude_source(&token)), "request-a", None,
                &endpoints(&base, &profile, &usage, None)).await.unwrap();
            assert_eq!(outcome.kind, expected, "{name}");
            assert_eq!(outcome.trace.step, Some(ResetStep::Status), "{name}");
            assert!(!outcome.trace.remembered_status, "{name}");
            let requests = received.await.unwrap();
            assert_eq!(requests.len(), 1, "{name}");
        }
    }

    #[tokio::test]
    async fn claude_missing_block_forgets_the_remembered_status() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, r#"{"cedar_ember":null}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        cache_owner("forget-on-missing-block");
        remember_status(&state, "account-a", "org-a",
            &claude_status("grant-a", serde_json::json!({})), 60_000).await;
        let outcome = use_reset_ticket_inner(&state, &reset_row(CliProvider::Claude),
            Ok(claude_source("forget-on-missing-block")), "request-a", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::Unavailable);
        assert!(state.reset_claude_status.lock().await.is_empty());
        assert_eq!(received.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn claude_claim_429_keeps_the_status_for_the_next_press() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, claude_status("grant-a", serde_json::json!({}))),
            (429, RATE_LIMITED_BODY.into()),
            (429, RATE_LIMITED_BODY.into()),
            (200, r#"{"result":"reset","resets_left":4}"#.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let urls = endpoints(&base, &profile, &usage, None);
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        cache_owner("claim-rate-limited");
        cache_numbers(&mut *state.profile_usage_cache.lock().await);
        let first = use_reset_ticket_inner(&state, &row, Ok(claude_source("claim-rate-limited")),
            "request-a", None, &urls).await.unwrap();
        assert_eq!(first.kind, ResetTicketOutcomeKind::RateLimited);
        assert_eq!(first.trace.step, Some(ResetStep::Claim));
        assert_eq!(first.trace.http_status, Some(429));
        assert!(!first.trace.remembered_status);
        assert!(state.reset_unsettled.lock().await.is_empty());
        assert!(state.reset_claude_status.lock().await.get(&row.profile_id).is_some());
        assert!(cached_profile_windows(&state, &row.profile_id,
            Utc::now().timestamp_millis()).await.is_some(),
            "the check succeeded but the claim got 429: nothing changed, keep the numbers");
        let second = use_reset_ticket_inner(&state, &row, Ok(claude_source("claim-rate-limited")),
            "request-b", None, &urls).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::Reset);
        assert!(second.trace.remembered_status);
        assert!(cached_profile_windows(&state, &row.profile_id,
            Utc::now().timestamp_millis()).await.is_none(),
            "a reset changes the numbers, so the refresh must fetch them");
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[0].starts_with("GET /usage "));
        assert_eq!(request_body(&requests[1])["request_id"], "request-a");
        assert!(requests[2].starts_with("GET /usage "));
        assert_eq!(request_body(&requests[3]), serde_json::json!({
            "program": "cedar_ember", "grant_id": "grant-a", "request_id": "request-b"
        }));
    }

    #[tokio::test]
    async fn claude_owner_lookup_429_keeps_the_rows_numbers() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (429, RATE_LIMITED_BODY.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        cache_numbers(&mut *state.profile_usage_cache.lock().await);
        let outcome = use_reset_ticket_inner(&state, &row, Ok(claude_source("owner-rate-limited")),
            "request-a", None, &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::RateLimited);
        assert_eq!(outcome.trace.step, Some(ResetStep::Profile));
        assert_eq!(outcome.trace.http_status, Some(429));
        assert!(cached_profile_windows(&state, &row.profile_id,
            Utc::now().timestamp_millis()).await.is_some());
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("GET /profile "));
    }

    #[tokio::test]
    async fn claude_remembered_offer_decided_locally_after_a_429_keeps_the_rows_numbers() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (429, RATE_LIMITED_BODY.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        cache_owner("remembered-offer-changed");
        remember_status(&state, "account-a", "org-a",
            &claude_status("grant-b", serde_json::json!({})), 60_000).await;
        state.reset_unsettled.lock().await.insert("claude:account-a".into(), UnsettledReset {
            identity: "account-a".into(), request_id: "first-id".into(),
            target_id: Some("grant-a".into()), started_at_ms: Utc::now().timestamp_millis(),
        });
        cache_numbers(&mut *state.profile_usage_cache.lock().await);
        let outcome = use_reset_ticket_inner(&state, &row,
            Ok(claude_source("remembered-offer-changed")), "second-id", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::OfferChanged);
        assert_eq!(outcome.trace.step, Some(ResetStep::Status));
        assert_eq!(outcome.trace.http_status, Some(429));
        assert!(outcome.trace.remembered_status);
        assert!(cached_profile_windows(&state, &row.profile_id,
            Utc::now().timestamp_millis()).await.is_some(),
            "only a 429 came back, so the refresh must not be sent into it");
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests.iter().all(|request| !request.starts_with("POST")));
    }

    #[tokio::test]
    async fn claude_owner_found_then_check_429_keeps_the_rows_numbers() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, owner_body("org-a")),
            (429, RATE_LIMITED_BODY.into()),
        ]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        cache_numbers(&mut *state.profile_usage_cache.lock().await);
        let outcome = use_reset_ticket_inner(&state, &row,
            Ok(claude_source("owner-found-check-rate-limited")), "request-a", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::RateLimited);
        assert_eq!(outcome.trace.step, Some(ResetStep::Status));
        assert!(cached_profile_windows(&state, &row.profile_id,
            Utc::now().timestamp_millis()).await.is_some());
        assert_eq!(received.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn claude_press_that_asked_drops_the_rows_numbers_unless_429() {
        use ResetTicketOutcomeKind::*;
        // (name, owner cached, responses, expected outcome, numbers kept)
        let cases: Vec<(&str, bool, Vec<(u16, String)>, ResetTicketOutcomeKind, bool)> = vec![
            ("no-ticket", true,
                vec![(200, claude_status("grant-a", serde_json::json!({"grants": []})))],
                NoTicket, false),
            ("other-account", false,
                vec![(200, owner_body("org-a").replace("account-a", "account-z"))],
                OwnerMismatch, false),
            ("no-request", true, vec![], OwnerMismatch, true),
        ];
        for (name, owner_cached, responses, expected, kept) in cases {
            let (base, received) = reset_tickets::fake_http_sequence(responses).await;
            let profile = format!("{base}/profile");
            let usage = format!("{base}/usage");
            let state = UsageState::new();
            let mut row = reset_row(CliProvider::Claude);
            let token = format!("drops-numbers-{name}");
            if owner_cached {
                cache_owner(&token);
            }
            if name == "no-request" {
                row.identity_key = Some("account-y".into());
            }
            cache_numbers(&mut *state.profile_usage_cache.lock().await);
            let outcome = use_reset_ticket_inner(&state, &row, Ok(claude_source(&token)),
                "request-a", None, &endpoints(&base, &profile, &usage, None)).await.unwrap();
            assert_eq!(outcome.kind, expected, "{name}");
            assert_eq!(cached_profile_windows(&state, &row.profile_id,
                Utc::now().timestamp_millis()).await.is_some(), kept, "{name}");
            let requests = received.await.unwrap();
            assert!(requests.iter().all(|request| !request.starts_with("POST")), "{name}");
        }
    }

    #[tokio::test]
    async fn codex_fresh_details_reuse_and_no_credit() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, serde_json::json!({"credits": [
                {"id": "credit-late", "status": "available",
                    "expires_at": "2099-02-01T00:00:00Z"},
                {"id": "credit-soon", "status": "available",
                    "expires_at": "2099-01-01T00:00:00Z"},
            ]}).to_string()),
            (500, "{}".into()),
            (200, r#"{"code":"no_credit"}"#.into()),
        ]).await;
        let usage = format!("{base}/backend-api/wham/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        state.reset_credit_details.lock().await.insert(row.profile_id.clone(), CachedCredits {
            fetched_at_ms: 0, available_count: 1, credits: vec![reset_tickets::CodexCredit {
                id: "stale-credit".into(), title: None, expires_at: None, granted_at: None,
            }],
        });
        let urls = endpoints(&base, &base, &base, Some(&usage));
        let first = use_reset_ticket_inner(&state, &row, Ok(codex_source()),
            "first-id", None, &urls).await.unwrap();
        assert_eq!(first.kind, ResetTicketOutcomeKind::Unconfirmed);
        assert_eq!(
            state.reset_unsettled.lock().await.get("codex:acct-a")
                .unwrap().target_id.as_deref(),
            Some("credit-soon"),
        );
        let cached = state.reset_credit_details.lock().await.get(&row.profile_id).cloned().unwrap();
        assert_eq!(cached.fetched_at_ms, 0);
        assert_eq!(reset_tickets::soonest_credit(&cached.credits).unwrap().id, "credit-soon");
        let second = use_reset_ticket_inner(&state, &row, Ok(codex_source()),
            "second-id", None, &urls).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::NoTicket);
        assert!(second.retry_of_unconfirmed);
        assert!(state.reset_unsettled.lock().await.is_empty());
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].starts_with("GET /backend-api/wham/rate-limit-reset-credits "));
        assert_eq!(request_body(&requests[1]), serde_json::json!({
            "redeem_request_id": "first-id", "credit_id": "credit-soon"
        }));
        assert_eq!(request_body(&requests[2]), request_body(&requests[1]));
    }

    #[tokio::test]
    async fn codex_uses_remembered_usage_url_and_expires_unsettled() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (200, r#"{"credits":[]}"#.into()),
            (200, r#"{"code":"nothing_to_reset"}"#.into()),
        ]).await;
        let usage = format!("{base}/backend-api/wham/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        state.codex_usage_urls.lock().await.insert(row.profile_id.clone(), usage);
        state.reset_unsettled.lock().await.insert("codex:acct-a".into(), UnsettledReset {
            identity: "acct-a".into(),
            request_id: "expired-id".into(), target_id: Some("old-credit".into()),
            started_at_ms: Utc::now().timestamp_millis() - 600_001,
        });
        let result = use_reset_ticket_inner(&state, &row, Ok(codex_source()),
            "fresh-id", None, &ResetEndpoints::production()).await.unwrap();
        assert_eq!(result.kind, ResetTicketOutcomeKind::NothingToReset);
        assert!(!result.retry_of_unconfirmed);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("GET /backend-api/wham/rate-limit-reset-credits "));
        assert_eq!(request_body(&requests[1]), serde_json::json!({"redeem_request_id":"fresh-id"}));
    }

    #[tokio::test]
    async fn codex_details_failure_falls_back_to_cached_credit() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![
            (500, "{}".into()),
            (200, r#"{"code":"reset"}"#.into()),
        ]).await;
        let usage = format!("{base}/backend-api/wham/usage");
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        state.reset_credit_details.lock().await.insert(row.profile_id.clone(), CachedCredits {
            fetched_at_ms: 0, available_count: 1, credits: vec![reset_tickets::CodexCredit {
                id: "cached-credit".into(), title: None, expires_at: None, granted_at: None,
            }],
        });
        let outcome = use_reset_ticket_inner(&state, &row, Ok(codex_source()),
            "fresh-id", None, &endpoints(&base, &base, &base, Some(&usage))).await.unwrap();
        assert_eq!(outcome.kind, ResetTicketOutcomeKind::Reset);
        let requests = received.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(request_body(&requests[1]), serde_json::json!({
            "redeem_request_id": "fresh-id", "credit_id": "cached-credit"
        }));
    }

    #[tokio::test]
    async fn reset_invalidation_keeps_stale_windows_for_cooldown() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        let fetched_at_ms = Utc::now().timestamp_millis();
        state.profile_usage_cache.lock().await.insert(row.profile_id.clone(), CachedWindows {
            five_hour: Some(crate::usage::WindowStat { pct: 57.0, resets_at: "later".into() }),
            seven_day: None, seven_day_sonnet: None, seven_day_opus: None,
            model_windows: Vec::new(), reset_tickets: Some(reset_tickets::codex_tickets(2, None)),
            fetched_at_ms,
            invalidated: false,
        });
        stale_reset_usage(&state, &row.profile_id).await;
        assert!(cached_profile_windows(
            &state, &row.profile_id, Utc::now().timestamp_millis(),
        ).await.is_none());
        let cooldown = cooldown_usage(&state, &row, None).await;
        assert_eq!(cooldown.five_hour.unwrap().pct, 57.0);
        assert_eq!(cooldown.reset_tickets.unwrap().available, 2);
        assert_eq!(cooldown.fetched_at, rfc3339(fetched_at_ms));
        assert!(!cooldown.fetched_at.starts_with("1970-"));
    }

    #[tokio::test]
    async fn unsettled_retry_survives_nonsettling_post_outcomes() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Claude);
        let original = UnsettledReset {
            identity: "account-a".into(),
            request_id: "original-id".into(), target_id: Some("grant-a".into()),
            started_at_ms: Utc::now().timestamp_millis() - 1_000,
        };
        state.reset_unsettled.lock().await.insert("claude:account-a".into(), original.clone());
        for kind in [ResetTicketOutcomeKind::Cooldown, ResetTicketOutcomeKind::RateLimited,
            ResetTicketOutcomeKind::AuthError] {
            settle_reset(&state, "claude:account-a", "account-a", "original-id", Some("grant-a"),
                Some(&original), Utc::now().timestamp_millis(),
                &ResetTicketOutcome::new(kind),
            ).await;
            assert_eq!(state.reset_unsettled.lock().await.get("claude:account-a"), Some(&original));
        }
        settle_reset(&state, "claude:account-a", "account-a", "fresh-id", Some("grant-b"), None,
            Utc::now().timestamp_millis(),
            &ResetTicketOutcome::new(ResetTicketOutcomeKind::RateLimited)).await;
        assert!(!state.reset_unsettled.lock().await.contains_key("claude:account-a"));
    }

    #[tokio::test]
    async fn blocked_rows_send_no_request_and_inflight_is_busy() {
        let (base, received) = reset_tickets::fake_http_sequence(vec![]).await;
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let state = UsageState::new();
        let urls = endpoints(&base, &profile, &usage, None);
        let mut row = reset_row(CliProvider::Claude);
        row.foreign_owner = Some(ForeignTokenOwner {
            account_uuid: "other".into(), email: None, detected_at: "now".into(),
        });
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(claude_source("blocked-a")),
            "request-a", None, &urls).await.unwrap().kind, ResetTicketOutcomeKind::OwnerMismatch);
        row.foreign_owner = None;
        row.needs_relogin = true;
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(claude_source("blocked-b")),
            "request-a", None, &urls).await.unwrap().kind, ResetTicketOutcomeKind::AuthError);
        row.needs_relogin = false;
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(claude_source("blocked-c")),
            "request-a", Some("other@example.test"), &urls).await.unwrap().kind,
            ResetTicketOutcomeKind::OwnerMismatch);
        assert!(received.await.unwrap().is_empty());
        state.reset_in_flight.lock().unwrap().insert(row.profile_id.clone());
        assert_eq!(use_reset_ticket_inner(&state, &row, Ok(claude_source("blocked-d")),
            "request-a", None, &urls).await.unwrap().kind, ResetTicketOutcomeKind::Busy);
        state.reset_in_flight.lock().unwrap().remove(&row.profile_id);
    }

    #[tokio::test]
    async fn second_concurrent_reset_is_busy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0u8; 4096];
            let n = stream.read(&mut buffer).await.unwrap();
            started_tx.send(()).unwrap();
            resume_rx.await.unwrap();
            stream.write_all(b"HTTP/1.1 503 Failure\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
            String::from_utf8_lossy(&buffer[..n]).into_owned()
        });
        let state = std::sync::Arc::new(UsageState::new());
        let row = reset_row(CliProvider::Claude);
        let first_state = state.clone();
        let first_row = row.clone();
        let first_base = base.clone();
        let first = tokio::spawn(async move {
            let profile = format!("{first_base}/profile");
            let usage = format!("{first_base}/usage");
            use_reset_ticket_inner(&first_state, &first_row,
                Ok(claude_source("concurrent-token")), "first-id", None,
                &endpoints(&first_base, &profile, &usage, None)).await.unwrap()
        });
        started_rx.await.unwrap();
        let profile = format!("{base}/profile");
        let usage = format!("{base}/usage");
        let second = use_reset_ticket_inner(&state, &row,
            Ok(claude_source("concurrent-token")), "second-id", None,
            &endpoints(&base, &profile, &usage, None)).await.unwrap();
        assert_eq!(second.kind, ResetTicketOutcomeKind::Busy);
        resume_tx.send(()).unwrap();
        assert_eq!(first.await.unwrap().kind, ResetTicketOutcomeKind::Unavailable);
        assert!(server.await.unwrap().starts_with("GET /profile "));
    }

    fn profile(id: &str, provider: CliProvider, label: &str, identity: &str) -> CliAccountProfile {
        CliAccountProfile {
            id: id.into(),
            provider,
            label: label.into(),
            email: None,
            identity_key: identity.into(),
            plan: None,
            org_name: None,
            captured_at: "now".into(),
            last_switched_at: None,
            needs_relogin: false,
            refresh_rejected_at: None,
            foreign_token_owner: None,
        }
    }

    fn live(provider: CliProvider, identity: Option<&str>, matched: Option<&str>) -> CliLiveLogin {
        CliLiveLogin {
            provider,
            present: true,
            email: None,
            identity_key: identity.map(str::to_string),
            plan: None,
            org_name: None,
            matched_profile_id: matched.map(str::to_string),
            error: None,
        }
    }

    #[test]
    fn summary_quota_uses_only_the_selected_services_live_account() {
        use CliProvider::{Claude, Codex};
        let profiles = [
            profile("other", Claude, "Other", "b"),
            profile("current", Claude, "Current", "a"),
        ];
        let logins = [
            live(Claude, Some("a"), Some("current")),
            live(Codex, Some("a"), None),
        ];
        let registered = summary_row(Claude, &profiles, &logins).unwrap();
        assert_eq!(registered.profile_id, "current");
        let unregistered = summary_row(Codex, &profiles, &logins).unwrap();
        assert_eq!(unregistered.profile_id, "live:codex");
        assert_eq!(unregistered.identity_key.as_deref(), Some("a"));
        assert!(summary_row(Claude, &profiles, &logins[1..]).is_err());
    }

    #[test]
    fn summary_quota_never_guesses_an_account() {
        use CliProvider::Codex;
        let mut saved = profile("a", Codex, "Saved", "account");
        let login = live(Codex, Some("account"), Some("a"));
        assert!(summary_row(Codex, &[], &[live(Codex, None, None)]).is_err());
        assert!(summary_row(Codex, &[], &[live(Codex, Some(" "), None)]).is_err());
        assert!(summary_row(Codex, &[], &[login.clone()]).is_err());
        let mut bad = login.clone();
        bad.error = Some("unreadable".into());
        assert!(summary_row(Codex, &[saved.clone()], &[bad]).is_err());
        assert!(summary_row(Codex, &[saved.clone()], &[login.clone(), login.clone()]).is_err());
        let other = profile("b", Codex, "Other", "account");
        assert!(summary_row(Codex, &[saved.clone(), other], &[login.clone()]).is_err());
        saved.needs_relogin = true;
        assert!(summary_row(Codex, &[saved], &[login]).is_err());
    }

    #[test]
    fn summary_quota_claude_requires_both_windows_and_accepts_exactly_twenty_percent_left() {
        use LiveIdentityCheck::{Active, Inactive, Unknown};
        let row = summary_row(CliProvider::Claude, &[], &[live(CliProvider::Claude, Some("a"), None)]).unwrap();
        let mut usage = profile_usage(&row, UsageRowState::Ok, None, None);
        let window = |pct| Some(crate::usage::WindowStat { pct, resets_at: String::new() });
        usage.five_hour = window(80.0);
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        usage.seven_day = window(80.0);
        assert_eq!(summary_quota_decision(&row, &usage, Active), Ok(()));
        assert_eq!(summary_quota_decision(&row, &usage, Inactive), Err(SUMMARY_ACCOUNT_UNKNOWN));
        assert_eq!(summary_quota_decision(&row, &usage, Unknown), Err(SUMMARY_ACCOUNT_UNKNOWN));

        for (short, week) in [(80.01, 2.0), (0.0, 80.01), (100.0, 100.0)] {
            usage.five_hour = window(short);
            usage.seven_day = window(week);
            assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_LOW));
        }
        usage.seven_day = window(0.0);
        for invalid in [None, window(f64::NAN), window(-1.0), window(101.0)] {
            usage.five_hour = invalid;
            assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        }
        usage.five_hour = window(0.0);
        usage.state = UsageRowState::Cooldown;
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        usage.state = UsageRowState::Error;
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        usage.state = UsageRowState::Ok;
        usage.profile_id = "another".into();
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_ACCOUNT_UNKNOWN));
    }

    #[test]
    fn summary_quota_codex_accepts_weekly_only_with_at_least_twenty_percent_left() {
        use CliProvider::Codex;
        use LiveIdentityCheck::Active;
        let row = summary_row(Codex, &[], &[live(Codex, Some("a"), None)]).unwrap();
        let mut usage = profile_usage(&row, UsageRowState::Ok, None, None);
        let window = |pct| Some(crate::usage::WindowStat { pct, resets_at: String::new() });
        for (weekly, expected) in [
            (None, Err(SUMMARY_USAGE_UNKNOWN)),
            (window(f64::NAN), Err(SUMMARY_USAGE_UNKNOWN)),
            (window(-1.0), Err(SUMMARY_USAGE_UNKNOWN)),
            (window(101.0), Err(SUMMARY_USAGE_UNKNOWN)),
            (window(80.01), Err(SUMMARY_USAGE_LOW)),
            (window(80.0), Ok(())),
            (window(1.0), Ok(())),
        ] {
            usage.seven_day = weekly;
            assert_eq!(summary_quota_decision(&row, &usage, Active), expected);
        }

        usage.seven_day = window(80.0);
        for state in [UsageRowState::Error, UsageRowState::Cooldown] {
            usage.state = state;
            assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        }
        usage.state = UsageRowState::Ok;
        usage.error_code = Some("unavailable".into());
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
        usage.error_code = None;
        usage.five_hour = window(80.01);
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_LOW));
        usage.five_hour = window(80.0);
        usage.seven_day = None;
        assert_eq!(summary_quota_decision(&row, &usage, Active), Err(SUMMARY_USAGE_UNKNOWN));
    }

    #[test]
    fn live_identity_check_table() {
        let signed_in = live(CliProvider::Claude, Some("a"), None);
        let anonymous = CliLiveLogin {
            identity_key: None,
            ..live(CliProvider::Claude, None, None)
        };
        let logged_out = CliLiveLogin {
            present: false,
            identity_key: None,
            ..live(CliProvider::Claude, None, None)
        };
        let unreadable = CliLiveLogin {
            error: Some("boom".into()),
            ..live(CliProvider::Claude, Some("a"), None)
        };

        // The account we would refresh is the one in use -- hands off.
        assert!(matches!(
            classify_live_identity(Some(&signed_in), Some("a")),
            LiveIdentityCheck::Active
        ));
        // Somebody else is signed in, so this snapshot is ours to refresh.
        assert!(matches!(
            classify_live_identity(Some(&signed_in), Some("b")),
            LiveIdentityCheck::Inactive
        ));
        // Nobody is signed in for this provider.
        assert!(matches!(
            classify_live_identity(Some(&logged_out), Some("a")),
            LiveIdentityCheck::Inactive
        ));
        // Everything below is a question we cannot answer, and answering it
        // wrong costs the user their CLI session. Refuse rather than guess.
        assert!(matches!(
            classify_live_identity(None, Some("a")),
            LiveIdentityCheck::Unknown
        ));
        assert!(matches!(
            classify_live_identity(Some(&unreadable), Some("a")),
            LiveIdentityCheck::Unknown
        ));
        assert!(matches!(
            classify_live_identity(Some(&anonymous), Some("a")),
            LiveIdentityCheck::Unknown
        ));
        assert!(matches!(
            classify_live_identity(Some(&signed_in), None),
            LiveIdentityCheck::Unknown
        ));
    }

    #[test]
    fn codex_unauthorized_retry_only_once_and_never_for_active() {
        // status, is_active, already_refreshed, has_refresh_token, disabled
        let allowed = should_retry_codex_after_unauthorized(Some(401), false, false, true, false);
        assert!(allowed);
        assert!(should_retry_codex_after_unauthorized(
            Some(403),
            false,
            false,
            true,
            false
        ));

        // Never for the account the CLI holds: that is the whole point of D5.
        assert!(!should_retry_codex_after_unauthorized(
            Some(401),
            true,
            false,
            true,
            false
        ));
        // Never twice in one poll.
        assert!(!should_retry_codex_after_unauthorized(
            Some(401),
            false,
            true,
            true,
            false
        ));
        // Nothing to refresh with.
        assert!(!should_retry_codex_after_unauthorized(
            Some(401),
            false,
            false,
            false,
            false
        ));
        // The endpoint already told us it does not accept our refresh grant.
        assert!(!should_retry_codex_after_unauthorized(
            Some(401),
            false,
            false,
            true,
            true
        ));
        // Other statuses are not an authentication problem.
        for status in [None, Some(400), Some(429), Some(500)] {
            assert!(!should_retry_codex_after_unauthorized(
                status, false, false, true, false
            ));
        }
    }

    #[test]
    fn active_claude_and_codex_wait_for_the_cli() {
        assert!(!should_retry_claude_after_unauthorized(Some(401), true, false));
        assert!(!should_retry_codex_after_unauthorized(Some(401), true, false, true, false));
    }

    #[tokio::test]
    async fn grok_billing_401_or_403_waits_for_cli_without_posting() {
        let (server, received) = reset_tickets::fake_http_sequence(vec![
            (401, "{}".into()), (403, "{}".into()),
        ]).await;
        let fixture = tempfile::tempdir().unwrap();
        let base = fixture.path().canonicalize().unwrap();
        let app = UsageApp::Test(TestUsageApp {
            base: base.clone(),
            endpoint: format!("{server}/billing"),
            claude: ClaudePaths { store: claude::CredentialStore::File,
                credentials: base.join("claude-credentials.json"), claude_json: base.join("claude.json") },
            codex: CodexPaths { auth: base.join("codex-auth.json") },
            grok: GrokPaths { auth: base.join("auth.json"), lock: base.join("auth.json.lock") },
            grok_notice: None,
        });
        let mut state = UsageState::new();
        state.http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(2)).build().unwrap();
        let source = r#"{"https://auth.x.ai::acct-a":{"oidc_issuer":"https://auth.x.ai","user_id":"acct-a","key":"synthetic-grok-access","refresh_token":"synthetic-grok-refresh","oidc_client_id":"fixture-client"}}"#;
        let mut count = 0;
        for is_active in [true, false] {
            let row = PlannedRow { is_active, ..reset_row(CliProvider::Grok) };
            let result = fetch_grok_profile(&app, &state, &row, source, "grok-fixture", &mut count).await;
            assert_eq!(result.usage.state, UsageRowState::WaitForCli);
            assert_eq!(result.usage.error_code.as_deref(), Some(ERROR_TOKEN_EXPIRED_ACTIVE));
        }
        let calls = received.await.unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|call| call.starts_with("GET /billing ")));
        assert!(!base.join("auth.json").exists());
        assert!(!base.join("grok-keepalive.json").exists());
    }

    const GROK_FIXTURE_ISSUED: i64 = 1_797_000_000;
    const GROK_FIXTURE_DUE: i64 = GROK_FIXTURE_ISSUED + 19_800;
    const GROK_BILLING_FIXTURE: &str = r#"{"config":{"creditUsagePercent":42,"currentPeriod":{"end":"2030-01-01T00:00:00Z"}}}"#;

    struct GrokListingFixture {
        _dir: tempfile::TempDir,
        base: std::path::PathBuf,
        paths: GrokPaths,
        endpoint: String,
    }

    impl GrokListingFixture {
        fn new(origin: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let base = root.join("app-data");
            std::fs::create_dir_all(base.join("cli_account_snapshots")).unwrap();
            std::fs::create_dir(root.join("cli")).unwrap();
            let paths = GrokPaths { auth: root.join("cli/auth.json"), lock: root.join("cli/auth.json.lock") };
            Self { _dir: dir, base, paths, endpoint: format!("{origin}/billing") }
        }

        fn register(&self, profiles: &[CliAccountProfile], intended: Option<&str>) {
            std::fs::write(self.base.join("cli_accounts.json"), serde_json::json!({
                "version":1,"profiles":profiles,"active":{"grok":intended},
            }).to_string()).unwrap();
            for profile in profiles {
                self.save_snapshot(&profile.id, &Self::auth(&profile.identity_key));
            }
        }

        fn save_snapshot(&self, id: &str, auth: &str) {
            let path = self.base.join("cli_account_snapshots").join(format!("{id}.json"));
            std::fs::write(path, serde_json::json!({
                "version":1,"provider":"grok","captured_at":"2026-11-27T00:00:00Z",
                "grok_auth_text":auth,
            }).to_string()).unwrap();
        }

        fn auth(user: &str) -> String {
            Self::auth_at(user, GROK_FIXTURE_ISSUED)
        }

        fn auth_at(user: &str, issued: i64) -> String {
            use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
            let claims = serde_json::json!({"sub":user,"iat":issued,"exp":issued + 21_600});
            let key = URL_SAFE_NO_PAD.encode(claims.to_string());
            let scope = format!("https://auth.x.ai::{user}");
            serde_json::json!({(scope): {
                "key":format!("e30.{key}.fixture"),"user_id":user,"refresh_token":"synthetic-grok-refresh",
                "oidc_client_id":"synthetic-grok-client","oidc_issuer":"https://auth.x.ai","auth_mode":"oidc",
            }}).to_string()
        }

        fn state() -> UsageState {
            let mut state = UsageState::new();
            state.http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(2)).build().unwrap();
            state
        }

        fn app(&self, notice: Option<GrokNoticeLookup>) -> UsageApp {
            UsageApp::Test(TestUsageApp {
                base: self.base.clone(), endpoint: self.endpoint.clone(),
                claude: ClaudePaths { store: claude::CredentialStore::File,
                    credentials: self.base.join("absent-claude-credentials.json"),
                    claude_json: self.base.join("absent-claude.json") },
                codex: CodexPaths { auth: self.base.join("absent-codex-auth.json") },
                grok: self.paths.clone(), grok_notice: notice,
            })
        }

        async fn rows(&self, state: &UsageState, notice: Option<GrokNoticeLookup>) -> Vec<ProfileUsage> {
            get_account_usage_inner(self.app(notice), state, None).await.unwrap().accounts
        }

        fn assert_same_switch_gates(&self, rows: &[ProfileUsage]) {
            let settings = self.app(None).accounts(&self.base).unwrap();
            for row in rows.iter().filter(|row| row.registered) {
                let profile = settings.profiles.iter().find(|profile| profile.id == row.profile_id).unwrap();
                assert_eq!(row.needs_relogin, profile.needs_relogin);
                assert_eq!(row.is_active, settings.live.iter().any(|login| {
                    login.matched_profile_id.as_deref() == Some(profile.id.as_str())
                }));
            }
        }

        async fn evaluate_keepalive(&self, origin: &str) -> crate::usage::grok_keepalive::FixtureOutcome {
            crate::usage::grok_keepalive::evaluate_fixture(
                self.base.parent().unwrap(), &self.base, &self.paths, origin, GROK_FIXTURE_DUE,
            ).await
        }
    }

    #[tokio::test]
    async fn lane_fb_grok_usage_listing_keeps_valid_saved_login_switchable() {
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into()); 2]).await;
        let fixture = GrokListingFixture::new(&origin);
        let state = GrokListingFixture::state();
        std::fs::write(&fixture.paths.auth, "{}").unwrap();
        assert!(fixture.rows(&state, None).await.is_empty());

        let a = profile("grok-a", CliProvider::Grok, "A", "fixture-a");
        let b = profile("grok-b", CliProvider::Grok, "B", "fixture-b");
        fixture.register(std::slice::from_ref(&a), None);
        let rows = fixture.rows(&state, None).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].error_code.as_deref(), Some(ERROR_GROK_RELOGIN));
        assert!(!rows[0].is_active && !rows[0].needs_relogin);

        fixture.register(&[a, b], Some("grok-b"));
        let rows = fixture.rows(&state, None).await;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].state, UsageRowState::Ok);
        assert_eq!(rows[1].error_code.as_deref(), Some(ERROR_GROK_RELOGIN));
        assert!(rows.iter().all(|row| !row.is_active && !row.needs_relogin));
        fixture.assert_same_switch_gates(&rows);

        std::fs::write(&fixture.paths.auth, GrokListingFixture::auth("fixture-b")).unwrap();
        let rows = fixture.rows(&state, None).await;
        assert_eq!(rows[1].profile_id, "grok-b");
        assert!(rows[1].is_active);
        assert!(rows.iter().all(|row| row.state == UsageRowState::Ok && row.error_code.is_none()));
        let calls = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|request| request.starts_with("GET /billing ")));
    }

    #[tokio::test]
    async fn lane_fb_unsupported_refresh_does_not_affect_billing_or_cache() {
        use crate::usage::grok_keepalive::{notice_for_paths, FixtureOutcome};
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into()); 2]).await;
        let fixture = GrokListingFixture::new(&origin);
        fixture.register(&[profile("grok-a", CliProvider::Grok, "A", "fixture-a")], Some("grok-a"));
        std::fs::write(&fixture.paths.auth, GrokListingFixture::auth("fixture-a")).unwrap();
        let state = GrokListingFixture::state();
        assert_eq!(fixture.rows(&state, None).await[0].seven_day.as_ref().unwrap().pct, 42.0);
        let (token_origin, posted) = reset_tickets::fake_http_sequence(vec![(415, "{}".into())]).await;
        assert_eq!(fixture.evaluate_keepalive(&token_origin).await, FixtureOutcome::Unsupported);
        let posts = tokio::time::timeout(std::time::Duration::from_secs(3), posted).await.unwrap().unwrap();
        assert_eq!(posts.len(), 1);
        assert!(posts[0].starts_with("POST /token "));
        for state in [&state, &GrokListingFixture::state()] {
            let rows = fixture.rows(state, Some(notice_for_paths)).await;
            assert_eq!(rows[0].state, UsageRowState::Ok);
            assert_eq!(rows[0].seven_day.as_ref().unwrap().pct, 42.0);
            assert!(state.profile_usage_cache.lock().await.contains_key("grok-a"));
        }
        let calls = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|request| request.starts_with("GET /billing ")));
    }

    #[tokio::test]
    async fn lane_fb_only_the_rejected_saved_issuance_disables_switching() {
        use crate::usage::grok_keepalive::{notice_for_paths, FixtureOutcome};
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into()); 2]).await;
        let fixture = GrokListingFixture::new(&origin);
        fixture.register(&[
            profile("grok-a", CliProvider::Grok, "A", "fixture-a"),
            profile("grok-b", CliProvider::Grok, "B", "fixture-b"),
        ], Some("grok-a"));
        std::fs::write(&fixture.paths.auth, GrokListingFixture::auth("fixture-a")).unwrap();
        let (token_origin, posted) = reset_tickets::fake_http_sequence(vec![
            (400, r#"{"error":"invalid_grant"}"#.into()),
        ]).await;
        assert_eq!(fixture.evaluate_keepalive(&token_origin).await, FixtureOutcome::Rejected);
        let posts = tokio::time::timeout(std::time::Duration::from_secs(3), posted).await.unwrap().unwrap();
        assert_eq!(posts.len(), 1);
        let state = GrokListingFixture::state();
        let rows = fixture.rows(&state, Some(notice_for_paths)).await;
        assert_eq!(rows[0].error_code.as_deref(), Some(ERROR_GROK_RELOGIN));
        assert!(rows[0].is_active && rows[0].needs_relogin);
        assert!(!rows[1].needs_relogin);
        fixture.assert_same_switch_gates(&rows);

        std::fs::write(&fixture.paths.auth, "{}").unwrap();
        let rows = fixture.rows(&state, Some(notice_for_paths)).await;
        assert!(rows[0].needs_relogin && !rows[0].is_active);
        assert!(!rows[1].needs_relogin);
        fixture.assert_same_switch_gates(&rows);

        let fresh = GrokListingFixture::auth_at("fixture-a", GROK_FIXTURE_DUE);
        fixture.save_snapshot("grok-a", &fresh);
        std::fs::write(&fixture.paths.auth, fresh).unwrap();
        let rows = fixture.rows(&state, Some(notice_for_paths)).await;
        assert!(rows[0].is_active && !rows[0].needs_relogin);
        assert_eq!(rows[0].state, UsageRowState::Ok);
        fixture.assert_same_switch_gates(&rows);
        let gets = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(gets.len(), 2);
    }

    #[tokio::test]
    async fn lane_fb2_unverified_and_ambiguous_billing_entries_never_send() {
        use std::time::Duration;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fixture = GrokListingFixture::new(&format!("http://{}", listener.local_addr().unwrap()));
        let user = "fixture-a";
        fixture.register(&[profile("grok-a", CliProvider::Grok, "A", user)], Some("grok-a"));
        let scope = format!("https://auth.x.ai::{user}");
        let original: serde_json::Value = serde_json::from_str(&GrokListingFixture::auth(user)).unwrap();
        for entries in [
            serde_json::json!({"aaa": {}, "https://other.example.test::fixture-a": {
                "oidc_issuer":"https://other.example.test","key":"synthetic-access","user_id":user,
                "refresh_token":"synthetic-refresh","oidc_client_id":"synthetic-client","auth_mode":"oidc"
            }}),
            serde_json::json!({ (scope.clone()): original[&scope], "https://auth.x.ai::duplicate": original[&scope] }),
        ] {
            let input = entries.to_string();
            fixture.save_snapshot("grok-a", &input);
            std::fs::write(&fixture.paths.auth, &input).unwrap();
            let rows = fixture.rows(&GrokListingFixture::state(), None).await;
            assert!(rows.iter().all(|row| row.seven_day.is_none()));
            assert!(tokio::time::timeout(Duration::from_millis(80), listener.accept()).await.is_err());
        }
    }

    #[tokio::test]
    async fn lane_fb2_billing_uses_verified_access_without_the_optional_refresh_fields() {
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into())]).await;
        let fixture = GrokListingFixture::new(&origin);
        let mut document: serde_json::Value = serde_json::from_str(&GrokListingFixture::auth("fixture-a")).unwrap();
        let entry = document["https://auth.x.ai::fixture-a"].as_object_mut().unwrap();
        entry.remove("refresh_token");
        entry.remove("oidc_client_id");
        document["aaa"] = serde_json::json!({"key":"synthetic-auxiliary", "user_id":"auxiliary-user"});
        std::fs::write(&fixture.paths.auth, document.to_string()).unwrap();
        let rows = fixture.rows(&GrokListingFixture::state(), None).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].seven_day.as_ref().unwrap().pct, 42.0);
        let calls = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].starts_with("GET /billing "));
        assert!(!calls[0].contains("synthetic-auxiliary"));
    }

    #[tokio::test]
    async fn lane_fb2_grok_legacy_owner_flag_does_not_split_the_switch_gates() {
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into()); 2]).await;
        let fixture = GrokListingFixture::new(&origin);
        let active = profile("grok-a", CliProvider::Grok, "A", "fixture-a");
        let mut saved = profile("grok-b", CliProvider::Grok, "B", "fixture-b");
        saved.foreign_token_owner = Some(crate::cli_accounts::ForeignTokenOwner {
            account_uuid: "fixture-other".into(), email: None, detected_at: "fixture".into(),
        });
        fixture.register(&[active, saved], Some("grok-a"));
        let state = GrokListingFixture::state();
        std::fs::write(&fixture.paths.auth, GrokListingFixture::auth("fixture-a")).unwrap();
        let rows = fixture.rows(&state, None).await;
        fixture.assert_same_switch_gates(&rows);
        let saved = rows.iter().find(|row| row.profile_id == "grok-b").unwrap();
        assert!(saved.error_code.as_deref() != Some("usage.error.foreign_token"));
        assert!(!saved.needs_relogin);
        let calls = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(calls.len(), 2);
    }

    #[tokio::test]
    async fn lane_fb2_grok_listing_uses_one_history_observation_for_live_and_saved_rows() {
        use crate::usage::grok_keepalive::{fixture_hooks, notice_for_paths};
        let (origin, _) = reset_tickets::fake_http_sequence(vec![]).await;
        let fixture = GrokListingFixture::new(&origin);
        fixture.register(&[
            profile("grok-a", CliProvider::Grok, "A", "fixture-a"),
            profile("grok-b", CliProvider::Grok, "B", "fixture-b"),
        ], Some("grok-a"));
        std::fs::write(&fixture.paths.auth, GrokListingFixture::auth("fixture-a")).unwrap();
        fixture_hooks::count_history_reads(&fixture.base);
        let rows = fixture.rows(&GrokListingFixture::state(), Some(notice_for_paths)).await;
        assert_eq!(rows.len(), 2);
        assert!(rows[0].is_active);
        assert_eq!(fixture_hooks::take_history_reads(), 1);

        fixture_hooks::count_history_reads(&fixture.base);
        assert_eq!(fixture.app(None).accounts(&fixture.base).unwrap().profiles.len(), 2);
        assert_eq!(fixture_hooks::take_history_reads(), 1);
    }

    #[tokio::test]
    async fn lane_fb2_unsupported_notice_survives_a_failed_final_save() {
        use crate::usage::grok_keepalive::{fixture_hooks, notice_for_paths, FixtureOutcome, FixtureWorker};
        let (origin, received) = reset_tickets::fake_http_sequence(vec![(200, GROK_BILLING_FIXTURE.into()); 2]).await;
        let fixture = GrokListingFixture::new(&origin);
        fixture.register(&[profile("grok-a", CliProvider::Grok, "A", "fixture-a")], Some("grok-a"));
        let issued = Utc::now().timestamp() - 21_601;
        let expired = GrokListingFixture::auth_at("fixture-a", issued);
        std::fs::write(&fixture.paths.auth, &expired).unwrap();
        let state = GrokListingFixture::state();
        assert_eq!(fixture.rows(&state, None).await[0].seven_day.as_ref().unwrap().pct, 42.0);
        let (origin, posted) = reset_tickets::fake_http_sequence(vec![(415, "{}".into())]).await;
        let mut worker = FixtureWorker::new(fixture.base.parent().unwrap(), &fixture.base, &fixture.paths, &origin);
        fixture_hooks::fail_next_unsupported_save(&fixture.base);
        assert_eq!(worker.evaluate(issued + 21_601).await, FixtureOutcome::Unsupported);
        let marker = fixture.base.join("grok-keepalive.json");
        assert!(std::fs::read_to_string(&marker).unwrap().contains(r#""result":"pending""#));

        for state in [&state, &GrokListingFixture::state()] {
            let rows = fixture.rows(state, Some(notice_for_paths)).await;
            assert_eq!(rows[0].seven_day.as_ref().map(|week| week.pct), Some(42.0));
            assert!(state.profile_usage_cache.lock().await.contains_key("grok-a"));
        }
        assert_eq!(worker.evaluate(issued + 21_621).await, FixtureOutcome::Paused);
        assert!(std::fs::read_to_string(marker).unwrap().contains(r#""result":"unsupported""#));
        let posts = tokio::time::timeout(std::time::Duration::from_secs(3), posted).await.unwrap().unwrap();
        let gets = tokio::time::timeout(std::time::Duration::from_secs(3), received).await.unwrap().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(gets.len(), 2);
    }

    #[test]
    fn missing_grok_login_selects_only_one_registered_row() {
        let saved_a = PlannedRow { profile_id: "saved-a".into(), ..reset_row(CliProvider::Grok) };
        let saved_b = PlannedRow { profile_id: "saved-b".into(), ..reset_row(CliProvider::Grok) };
        let live = PlannedRow { registered: false, ..reset_row(CliProvider::Grok) };
        assert_eq!(logged_out_grok_row(&[live.clone()], None), None);
        let rows = [live, saved_a, saved_b];
        assert_eq!(logged_out_grok_row(&rows, Some("saved-b")), Some("saved-b"));
        assert_eq!(logged_out_grok_row(&rows, Some("absent")), Some("saved-a"));
    }

    #[test]
    fn planned_rows_include_unregistered_live_login() {
        let rows = planned_rows(&[], &[live(CliProvider::Claude, Some("a"), None)]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].profile_id, "live:claude");
        let rows = planned_rows(
            &[profile("claude-a", CliProvider::Claude, "A", "a")],
            &[live(CliProvider::Claude, Some("a"), Some("claude-a"))],
        );
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn planned_rows_mark_active_by_identity() {
        let profiles = [
            profile("a", CliProvider::Claude, "A", "a"),
            profile("b", CliProvider::Claude, "B", "b"),
        ];
        let rows = planned_rows(
            &profiles,
            &[live(CliProvider::Claude, Some("b"), Some("b"))],
        );
        assert!(
            !rows
                .iter()
                .find(|row| row.profile_id == "a")
                .unwrap()
                .is_active
        );
        assert!(
            rows.iter()
                .find(|row| row.profile_id == "b")
                .unwrap()
                .is_active
        );
        assert!(planned_rows(&profiles, &[])
            .iter()
            .all(|row| !row.is_active));
    }

    #[test]
    fn planned_rows_are_stable_order() {
        let first = planned_rows(
            &[
                profile("c", CliProvider::Codex, "B", "c"),
                profile("a", CliProvider::Claude, "Z", "a"),
                profile("b", CliProvider::Claude, "A", "b"),
            ],
            &[],
        )
        .into_iter()
        .map(|row| row.profile_id)
        .collect::<Vec<_>>();
        let second = planned_rows(
            &[
                profile("b", CliProvider::Claude, "A", "b"),
                profile("a", CliProvider::Claude, "Z", "a"),
                profile("c", CliProvider::Codex, "B", "c"),
            ],
            &[],
        )
        .into_iter()
        .map(|row| row.profile_id)
        .collect::<Vec<_>>();
        assert_eq!(first, second);
        assert_eq!(first, vec!["b", "a", "c"]);
    }

    #[test]
    fn cooldown_keys_separate_profiles_from_providers() {
        // A profile called "claude" must not be able to pause the whole
        // provider by colliding with its key.
        assert_ne!(
            profile_cooldown_key("claude"),
            provider_cooldown_key(CliProvider::Claude)
        );
        assert_ne!(
            provider_cooldown_key(CliProvider::Claude),
            provider_cooldown_key(CliProvider::Codex)
        );
        assert_eq!(profile_cooldown_key("abc"), "profile:abc");
    }

    #[tokio::test]
    async fn provider_pause_starts_on_the_second_rate_limited_account() {
        let state = UsageState::new();
        let key = provider_cooldown_key(CliProvider::Claude);
        let now = 1_000;

        // One account hitting a 429 says nothing about the address.
        let mut seen = 0usize;
        seen += 1;
        assert!(seen < PROVIDER_PAUSE_THRESHOLD);
        assert!(active_cooldown(&state, &key, now).await.is_none());

        // The second one does, and the provider goes quiet for the base window.
        seen += 1;
        assert!(seen >= PROVIDER_PAUSE_THRESHOLD);
        apply_429_cooldown(&state, &key, now).await;
        let paused = active_cooldown(&state, &key, now).await.expect("paused");
        assert_eq!(paused.until_ms, now + 300_000);
        // Other providers are unaffected.
        assert!(
            active_cooldown(&state, &provider_cooldown_key(CliProvider::Codex), now)
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn cooldown_rows_keep_last_successful_numbers() {
        use crate::usage::WindowStat;
        let state = UsageState::new();
        let row = PlannedRow {
            profile_id: "p".into(),
            provider: CliProvider::Claude,
            label: "L".into(),
            email: None,
            plan: None,
            identity_key: None,
            registered: true,
            is_active: false,
            needs_relogin: false,
            foreign_owner: None,
        };

        // Nothing fetched yet: the cooldown row is honestly blank.
        let blank = cooldown_usage(&state, &row, Some("soon".into())).await;
        assert_eq!(blank.state, UsageRowState::Cooldown);
        assert!(blank.five_hour.is_none());

        state.profile_usage_cache.lock().await.insert(
            "p".into(),
            CachedWindows {
                five_hour: Some(WindowStat {
                    pct: 12.0,
                    resets_at: "r".into(),
                }),
                seven_day: None,
                seven_day_sonnet: None,
                seven_day_opus: None,
                model_windows: Vec::new(),
                reset_tickets: Some(reset_tickets::codex_tickets(1, None)),
                fetched_at_ms: 1,
                invalidated: false,
            },
        );

        // The fresh path refuses an expired entry...
        let long_after = 1 + USAGE_CACHE_TTL_MS * 10;
        assert!(cached_profile_windows(&state, "p", long_after)
            .await
            .is_none());
        // ...but the cooldown row still carries it, dated by its own fetch time.
        let usage = cooldown_usage(&state, &row, Some("soon".into())).await;
        assert_eq!(usage.state, UsageRowState::Cooldown);
        assert_eq!(usage.error_code.as_deref(), Some(ERROR_RATE_LIMITED));
        assert_eq!(usage.retry_at.as_deref(), Some("soon"));
        assert_eq!(usage.five_hour.as_ref().map(|stat| stat.pct), Some(12.0));
        assert_eq!(usage.reset_tickets.as_ref().map(|tickets| tickets.available), Some(1));
        assert_eq!(usage.fetched_at, rfc3339(1));
    }

    #[tokio::test]
    async fn codex_plan_downgrade_clears_paid_dates_without_bypassing_failed_billing_backoff() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        let info = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-11-01T00:00:00Z"
        }), "previous-check".into()).unwrap();
        let retry_at = Utc::now().timestamp_millis() + 1_800_000;
        state.account_subscriptions.lock().await.insert(row.profile_id.clone(), CachedSubscription {
            identity_key: row.identity_key.clone(),
            info: Some(info), next_check_at_ms: retry_at, last_usage_plan: Some("pro".into()),
            last_attempt_failed: true, usage_plan_revision: 0,
        });
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
            plan: Some("free".into()), reset_count: None,
            usage_url: "https://example.test/backend-api/wham/usage".into() };
        let mut count = 0;
        update_codex_subscription(&state, &row, &usage, "synthetic-token", Some("acct-a"),
            &mut count, true).await;
        let table = state.account_subscriptions.lock().await;
        let cached = &table[&row.profile_id];
        assert_eq!(cached.info.as_ref().unwrap().plan.as_deref(), Some("free"));
        assert!(cached.info.as_ref().unwrap().renews_at.is_none());
        assert!(cached.info.as_ref().unwrap().ends_at.is_none());
        assert_eq!(cached.next_check_at_ms, retry_at);
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn first_codex_usage_plan_replaces_an_older_paid_contract_without_bypassing_backoff() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        let info = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-11-01T00:00:00Z"
        }), "previous-check".into()).unwrap();
        let retry_at = Utc::now().timestamp_millis() + 1_800_000;
        state.account_subscriptions.lock().await.insert(row.profile_id.clone(), CachedSubscription {
            identity_key: row.identity_key.clone(),
            info: Some(info), next_check_at_ms: retry_at, last_usage_plan: None,
            last_attempt_failed: true, usage_plan_revision: 0,
        });
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
            plan: Some("free".into()), reset_count: None,
            usage_url: "https://example.test/backend-api/wham/usage".into() };
        let mut count = 0;
        update_codex_subscription(&state, &row, &usage, "synthetic-token", Some("acct-a"),
            &mut count, true).await;
        let table = state.account_subscriptions.lock().await;
        let cached = &table[&row.profile_id];
        assert_eq!(cached.info.as_ref().unwrap().plan.as_deref(), Some("free"));
        assert!(cached.info.as_ref().unwrap().renews_at.is_none());
        assert!(cached.info.as_ref().unwrap().ends_at.is_none());
        assert_eq!(cached.last_usage_plan.as_deref(), Some("free"));
        assert_eq!(cached.next_check_at_ms, retry_at);
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn unavailable_codex_billing_preserves_the_last_successful_contract_timestamp() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        let info = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":false, "active_until":"2026-11-01T00:00:00Z"
        }), "previous-check".into()).unwrap();
        state.account_subscriptions.lock().await.insert(row.profile_id.clone(), CachedSubscription {
            identity_key: row.identity_key.clone(),
            info: Some(info.clone()), next_check_at_ms: i64::MAX,
            last_usage_plan: Some("pro".into()), last_attempt_failed: true, usage_plan_revision: 0,
        });
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
            plan: Some("pro".into()), reset_count: None,
            usage_url: "https://example.test/backend-api/wham/usage".into() };
        let mut count = 0;
        update_codex_subscription(&state, &row, &usage, "synthetic-token", Some("acct-a"),
            &mut count, true).await;
        assert_eq!(state.account_subscriptions.lock().await[&row.profile_id].info, Some(info));
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn late_codex_contract_cannot_restore_a_changed_plan_but_retry_after_still_applies() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        prepare_subscription_cache(&state, &[row.clone()]).await;
        {
            let mut table = state.account_subscriptions.lock().await;
            table.get_mut(&row.profile_id).unwrap().last_usage_plan = Some("pro".into());
        }
        let prior = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-11-01T00:00:00Z"
        }), "earlier-billing-response".into()).unwrap();
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
            plan: Some("free".into()), reset_count: None,
            usage_url: "https://example.test/backend-api/wham/usage".into() };
        let mut count = 0;
        update_codex_subscription(&state, &row, &usage, "synthetic-token", Some("acct-a"),
            &mut count, false).await;
        let mut table = state.account_subscriptions.lock().await;
        apply_subscription_result(&mut table, &row, Ok(prior), 1000, 0);
        let cached = &table[&row.profile_id];
        assert_eq!(cached.info.as_ref().unwrap().plan.as_deref(), Some("free"));
        assert!(cached.info.as_ref().unwrap().renews_at.is_none());
        assert!(!cached.last_attempt_failed);
        apply_subscription_result(&mut table, &row, Err((Some(429), Some(1800))), 2000, 0);
        let cached = &table[&row.profile_id];
        assert_eq!(cached.info.as_ref().unwrap().plan.as_deref(), Some("free"));
        assert!(cached.last_attempt_failed);
        assert!(cached.next_check_at_ms >= 1_802_000);
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn old_contract_stays_rejected_when_the_plan_returns_to_its_previous_name() {
        let state = UsageState::new();
        let row = reset_row(CliProvider::Codex);
        prepare_subscription_cache(&state, &[row.clone()]).await;
        state.account_subscriptions.lock().await.get_mut(&row.profile_id).unwrap()
            .last_usage_plan = Some("pro".into());
        let old = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-11-01T00:00:00Z"
        }), "old-billing-response".into()).unwrap();
        let mut count = 0;
        for plan in ["free", "pro"] {
            let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
                plan: Some(plan.into()), reset_count: None,
                usage_url: "https://example.test/backend-api/wham/usage".into() };
            update_codex_subscription(&state, &row, &usage, "synthetic-token", Some("acct-a"),
                &mut count, false).await;
        }
        let mut table = state.account_subscriptions.lock().await;
        let latest_usage = table[&row.profile_id].info.clone();
        apply_subscription_result(&mut table, &row, Ok(old), 3000, 0);
        assert_eq!(table[&row.profile_id].info, latest_usage);
        let current = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-12-01T00:00:00Z"
        }), "current-billing-response".into()).unwrap();
        let revision = table[&row.profile_id].usage_plan_revision;
        apply_subscription_result(&mut table, &row, Ok(current.clone()), 4000, revision);
        assert_eq!(table[&row.profile_id].info, Some(current));
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn live_account_changes_drop_previous_subscription_and_late_responses() {
        let state = UsageState::new();
        let mut previous = reset_row(CliProvider::Codex);
        previous.profile_id = "live:codex".into();
        previous.registered = false;
        previous.is_active = true;
        let mut current = previous.clone();
        current.identity_key = Some("acct-b".into());
        let prior_info = subscription::codex_subscription(&serde_json::json!({
            "plan_type":"pro", "will_renew":true, "active_until":"2026-11-01T00:00:00Z"
        }), "previous-owner-check".into()).unwrap();
        prepare_subscription_cache(&state, &[previous.clone()]).await;
        apply_subscription_result(&mut *state.account_subscriptions.lock().await,
            &previous, Ok(prior_info.clone()), 1000, 0);
        prepare_subscription_cache(&state, &[current.clone()]).await;
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None,
            plan: Some("pro".into()), reset_count: None,
            usage_url: "https://example.test/backend-api/wham/usage".into() };
        let mut count = 0;
        update_codex_subscription(&state, &previous, &usage, "synthetic-token",
            Some("acct-a"), &mut count, false).await;
        let mut table = state.account_subscriptions.lock().await;
        apply_subscription_result(&mut table, &previous, Ok(prior_info), 2000, 0);
        apply_subscription_result(&mut table, &previous, Err((Some(429), Some(1800))), 2000, 0);
        let cached = &table[&current.profile_id];
        assert_eq!(cached.identity_key, current.identity_key);
        assert!(cached.info.is_none());
        assert!(!cached.last_attempt_failed);
        assert_eq!(cached.next_check_at_ms, 0);
        assert_eq!(count, 0);
        let current_info = subscription::codex_usage("pro".into(), "current-owner-check".into());
        apply_subscription_result(&mut table, &current, Ok(current_info.clone()), 3000, 0);
        assert_eq!(table[&current.profile_id].info, Some(current_info));
    }

    #[tokio::test]
    async fn subscription_cache_retains_known_rows_and_drops_unknown_or_removed_owners() {
        let state = UsageState::new();
        let known = reset_row(CliProvider::Claude);
        prepare_subscription_cache(&state, &[known.clone()]).await;
        let info = subscription::claude_profile(&serde_json::json!({
            "organization":{"organization_type":"claude_pro"}
        }), "verified-check".into());
        apply_subscription_result(&mut *state.account_subscriptions.lock().await,
            &known, Ok(info.clone()), 1000, 0);
        prepare_subscription_cache(&state, &[known.clone()]).await;
        assert_eq!(state.account_subscriptions.lock().await[&known.profile_id].info, Some(info));
        for identity_key in [None, Some(String::new())] {
            let mut unknown = known.clone();
            unknown.identity_key = identity_key;
            prepare_subscription_cache(&state, &[unknown]).await;
            assert!(state.account_subscriptions.lock().await.is_empty());
        }
        prepare_subscription_cache(&state, &[known]).await;
        prepare_subscription_cache(&state, &[]).await;
        assert!(state.account_subscriptions.lock().await.is_empty());
    }

    #[tokio::test]
    async fn codex_details_use_round_budget_and_cache() {
        let (base, request) = reset_tickets::fake_http_once(r#"{"credits":[{"id":"credit-1","status":"available","expires_at":"2026-10-22T00:00:00Z","title":"Full"}]}"#).await;
        let state = UsageState::new();
        let row = PlannedRow { profile_id: "p".into(), provider: CliProvider::Codex, label: "P".into(),
            email: None, plan: None, identity_key: None, registered: true, is_active: false,
            needs_relogin: false, foreign_owner: None };
        let usage = oauth_codex::CodexUsage { five_hour: None, seven_day: None, plan: None, reset_count: Some(1),
            usage_url: format!("{base}/backend-api/wham/usage") };
        let mut count = 0;
        let tickets = codex_reset_tickets(&state, &row, &usage, "synthetic-token", None, &mut count).await.unwrap();
        assert_eq!(count, 1);
        assert_eq!(tickets.expires_at.as_deref(), Some("2026-10-22T00:00:00Z"));
        assert!(request.await.unwrap().starts_with("GET /backend-api/wham/rate-limit-reset-credits HTTP/1.1"));
        let again = codex_reset_tickets(&state, &row, &usage, "synthetic-token", None, &mut count).await.unwrap();
        assert_eq!(again.available, 1);
        assert_eq!(count, 1);
        let empty = oauth_codex::CodexUsage { reset_count: Some(0), ..usage };
        assert_eq!(codex_reset_tickets(&state, &row, &empty, "synthetic-token", None, &mut count).await.unwrap().available, 0);
        assert!(state.reset_credit_details.lock().await.get("p").is_none());
    }

    #[test]
    fn claude_unauthorized_retry_only_once_and_never_for_active() {
        // status, is_active, already_refreshed
        assert!(should_retry_claude_after_unauthorized(
            Some(401),
            false,
            false
        ));
        assert!(should_retry_claude_after_unauthorized(
            Some(403),
            false,
            false
        ));
        // The CLI holds this account; it rotates its own tokens.
        assert!(!should_retry_claude_after_unauthorized(
            Some(401),
            true,
            false
        ));
        // Never twice in one poll.
        assert!(!should_retry_claude_after_unauthorized(
            Some(401),
            false,
            true
        ));
        // Other statuses are not an authentication problem.
        for status in [None, Some(400), Some(429), Some(500)] {
            assert!(!should_retry_claude_after_unauthorized(
                status, false, false
            ));
        }
    }

    #[test]
    fn processing_order_puts_deferred_rows_first_without_reordering_output() {
        let row = |id: &str| PlannedRow {
            profile_id: id.into(),
            provider: CliProvider::Claude,
            label: id.into(),
            email: None,
            plan: None,
            identity_key: None,
            registered: true,
            is_active: false,
            needs_relogin: false,
            foreign_owner: None,
        };
        let rows = vec![row("a"), row("b"), row("c"), row("d")];

        // No history: planned order.
        assert_eq!(processing_order(&rows, &[]), vec![0, 1, 2, 3]);
        // Deferred rows jump the queue in their deferred order; the rest keep
        // their planned positions. Ids that no longer exist are ignored.
        let priority = vec!["c".to_string(), "b".to_string(), "gone".to_string()];
        assert_eq!(processing_order(&rows, &priority), vec![2, 1, 0, 3]);

        // The logged-in account goes ahead of everything, deferred rows
        // included: it is the row the title bar and the auto-switch read.
        let mut with_active = rows.clone();
        with_active[3].is_active = true;
        assert_eq!(processing_order(&with_active, &[]), vec![3, 0, 1, 2]);
        assert_eq!(processing_order(&with_active, &priority), vec![3, 2, 1, 0]);
        let active_and_deferred = vec!["d".to_string(), "b".to_string()];
        assert_eq!(
            processing_order(&with_active, &active_and_deferred),
            vec![3, 1, 0, 2]
        );
    }

    #[test]
    fn round_budget_is_counted_per_provider() {
        let mut budget = RoundBudget::default();
        // Every Codex and Grok request of a round spent...
        for _ in 0..MAX_FETCH_PER_ROUND {
            *budget.counter(CliProvider::Codex) += 1;
            *budget.counter(CliProvider::Grok) += 1;
        }
        assert!(budget.exhausted(CliProvider::Codex));
        assert!(budget.exhausted(CliProvider::Grok));
        // ...leaves Claude's untouched: they never reach Anthropic's limit.
        assert!(!budget.exhausted(CliProvider::Claude));
        for _ in 0..MAX_FETCH_PER_ROUND - 1 {
            *budget.counter(CliProvider::Claude) += 1;
        }
        assert!(!budget.exhausted(CliProvider::Claude));
        *budget.counter(CliProvider::Claude) += 1;
        assert!(budget.exhausted(CliProvider::Claude));
        assert_eq!(budget.summary(), "claude:12 codex:12 grok:12");
    }

    #[tokio::test]
    async fn deferred_rows_keep_recent_numbers() {
        use crate::usage::WindowStat;
        let state = UsageState::new();
        let row = PlannedRow {
            profile_id: "p".into(),
            provider: CliProvider::Claude,
            label: "L".into(),
            email: None,
            plan: None,
            identity_key: None,
            registered: true,
            is_active: false,
            needs_relogin: false,
            foreign_owner: None,
        };
        let fetched_at_ms = 1_000_000;
        let cached = |invalidated: bool| CachedWindows {
            five_hour: Some(WindowStat {
                pct: 40.0,
                resets_at: "r".into(),
            }),
            seven_day: Some(WindowStat {
                pct: 9.0,
                resets_at: "r".into(),
            }),
            seven_day_sonnet: None,
            seven_day_opus: None,
            model_windows: Vec::new(),
            reset_tickets: Some(reset_tickets::codex_tickets(1, None)),
            fetched_at_ms,
            invalidated,
        };

        // Never fetched (the first round after a start): honestly blank.
        let blank = deferred_usage(&state, &row, fetched_at_ms).await;
        assert_eq!(blank.state, UsageRowState::Error);
        assert_eq!(blank.error_code.as_deref(), Some(ERROR_DEFERRED));
        assert!(blank.five_hour.is_none() && blank.seven_day.is_none());

        state
            .profile_usage_cache
            .lock()
            .await
            .insert("p".into(), cached(false));
        // One poll interval later the fresh path has let go of the entry...
        let next_round = fetched_at_ms + 180_000;
        assert!(cached_profile_windows(&state, "p", next_round).await.is_none());
        // ...but a deferred row still shows it, as a cache hit would: no error,
        // dated by its own fetch time rather than by this round.
        let shown = deferred_usage(&state, &row, next_round).await;
        assert_eq!(shown.state, UsageRowState::Ok);
        assert_eq!(shown.error_code, None);
        assert_eq!(shown.five_hour.as_ref().map(|stat| stat.pct), Some(40.0));
        assert_eq!(shown.seven_day.as_ref().map(|stat| stat.pct), Some(9.0));
        assert_eq!(shown.reset_tickets.as_ref().map(|tickets| tickets.available), Some(1));
        assert_eq!(shown.fetched_at, rfc3339(fetched_at_ms));

        // Too old to pass for current (a wake from sleep): blank again.
        let after_sleep = fetched_at_ms + DEFERRED_STALE_MAX_MS;
        let stale = deferred_usage(&state, &row, after_sleep).await;
        assert_eq!(stale.error_code.as_deref(), Some(ERROR_DEFERRED));
        assert!(stale.five_hour.is_none());

        // A spent reset ticket makes the old numbers wrong, not just old.
        state
            .profile_usage_cache
            .lock()
            .await
            .insert("p".into(), cached(true));
        let reset = deferred_usage(&state, &row, next_round).await;
        assert_eq!(reset.error_code.as_deref(), Some(ERROR_DEFERRED));
        assert!(reset.five_hour.is_none());
    }

    #[tokio::test]
    async fn success_clears_profile_and_provider_cooldowns() {
        let state = UsageState::new();
        let row = PlannedRow {
            profile_id: "p".into(),
            provider: CliProvider::Claude,
            label: "L".into(),
            email: None,
            plan: None,
            identity_key: None,
            registered: true,
            is_active: false,
            needs_relogin: false,
            foreign_owner: None,
        };
        let profile_key = profile_cooldown_key("p");
        let provider_key = provider_cooldown_key(CliProvider::Claude);
        apply_429_cooldown(&state, &profile_key, 1).await;
        apply_429_cooldown(&state, &provider_key, 1).await;
        apply_429_cooldown(&state, &provider_key, 1).await; // backoff has grown

        successful_fetch(
            &state,
            &row,
            None,
            None,
            None,
            None,
            Vec::new(),
            None,
            &profile_key,
        )
        .await;

        // Both entries are gone, so the next 429 starts from the base backoff
        // instead of resuming a stale doubled one.
        let cooldowns = state.cooldowns.lock().await;
        assert!(!cooldowns.contains_key(&profile_key));
        assert!(!cooldowns.contains_key(&provider_key));
    }

    #[tokio::test]
    async fn cooldown_backoff_doubles_and_caps() {
        let state = UsageState::new();
        let key = "profile:claude-a";
        let mut values = Vec::new();
        for _ in 0..5 {
            apply_429_cooldown(&state, key, 1).await;
            values.push(state.cooldowns.lock().await[key].backoff_ms);
        }
        assert_eq!(
            values,
            vec![300_000, 600_000, 1_200_000, 1_800_000, 1_800_000]
        );
    }
    #[test]
    fn claude_owner_gate_table() {
        let owner = TokenOwner { account_uuid: "X".into(), email: Some("x@example.test".into()), organization_uuid: None };
        for active in [true, false] {
            for registered in [true, false] {
                let check = OwnerCheck::Owner(owner.clone());
                for identity in [Some("X"), None] {
                    assert_eq!(claude_owner_gate(identity, active, registered, &check), OwnerGate::Proceed);
                }
                let expected = if active || !registered { OwnerGate::LiveForeign(owner.clone()) }
                    else { OwnerGate::SnapshotForeign(owner.clone()) };
                assert_eq!(claude_owner_gate(Some("P"), active, registered, &check), expected);
                for (check, expected) in [
                    (OwnerCheck::Rejected { status: 401 }, Some(401)),
                    (OwnerCheck::Rejected { status: 403 }, Some(403)),
                    (OwnerCheck::RateLimited { retry_after_secs: Some(600) }, Some(429)),
                    (OwnerCheck::Unavailable, None),
                ] {
                    assert_eq!(claude_owner_gate(Some("P"), active, registered, &check), OwnerGate::AsFailure(expected));
                }
            }
        }
    }

    #[test]
    fn shares_live_refresh_token_table() {
        let live = include_str!("../cli_accounts/fixtures/claude_credentials_sample.json");
        assert!(shares_live_refresh_token("synthetic-refresh", Some(live)));
        assert!(!shares_live_refresh_token("another-refresh", Some(live)));
        assert!(!shares_live_refresh_token("synthetic-refresh", None));
        assert!(!shares_live_refresh_token("synthetic-refresh", Some("broken")));
        assert!(!shares_live_refresh_token("", Some("{}")));
    }

    #[test]
    fn foreign_token_rows_never_carry_usage_windows() {
        let mut p = profile("claude-p", CliProvider::Claude, "P", "P");
        p.foreign_token_owner = Some(ForeignTokenOwner {
            account_uuid: "X".into(), email: Some("x@example.test".into()), detected_at: "now".into(),
        });
        let rows = planned_rows(&[p], &[live(CliProvider::Claude, Some("P"), Some("claude-p"))]);
        let row = &rows[0];
        assert!(row.foreign_owner.is_some());
        for snapshot in [true, false] {
            let usage = foreign_token_usage(row, Some("x@example.test".into()), snapshot);
            assert_eq!(usage.state, if snapshot { UsageRowState::NeedsRelogin } else { UsageRowState::Error });
            assert_eq!(usage.error_code.as_deref(), Some(if snapshot { ERROR_FOREIGN_TOKEN } else { ERROR_LIVE_TOKEN_FOREIGN }));
            assert_eq!(usage.needs_relogin, snapshot);
            assert!(usage.five_hour.is_none() && usage.seven_day.is_none());
            assert!(usage.seven_day_sonnet.is_none() && usage.seven_day_opus.is_none() && usage.model_windows.is_empty());
            assert_eq!(serde_json::to_value(&usage).unwrap()["token_owner_email"], "x@example.test");
        }
        assert!(planned_rows(&[], &[live(CliProvider::Claude, Some("P"), None)])[0].foreign_owner.is_none());
    }

}

#[cfg(test)]
#[path = "usage_privacy_tests.rs"]
mod privacy_tests;
