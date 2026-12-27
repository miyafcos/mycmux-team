use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::Client;

use crate::cli_accounts::grok::{self, GrokPaths};
use crate::util::atomic_write::DiskStamp;

use super::refresh::{self, GrokFailure};
use auth::{AuthFile, ClaimError, Generation, Grant, PreparedWrite, ReadError, Rotation, WriteError};
use state::{Attempt, History, Recovery, Stage};

mod auth;
mod state;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
const CONNECT_TIMEOUT_MARGIN: Duration = Duration::from_millis(250);
const POST_TIMEOUT: Duration = Duration::from_secs(2);
const LOCK_BUDGET: Duration = Duration::from_secs(3);
const LONG_GAP: Duration = Duration::from_secs(10 * 60);
const RENEWAL_COOLDOWN: Duration = Duration::from_secs(5 * 60 * 60);
#[cfg(windows)]
const ERROR_SHARING_VIOLATION: i32 = 32;

#[cfg(all(windows, not(test)))]
static GROK_REFRESH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn post_deadline(
    now: tokio::time::Instant, lock_deadline: tokio::time::Instant,
) -> Option<tokio::time::Instant> {
    let deadline = (now + POST_TIMEOUT).min(lock_deadline);
    (deadline.saturating_duration_since(now) >= CONNECT_TIMEOUT + CONNECT_TIMEOUT_MARGIN).then_some(deadline)
}

#[cfg(test)]
std::thread_local! {
    static SEND_BUDGET: std::cell::Cell<Option<Duration>> = const { std::cell::Cell::new(None) };
}

pub(super) fn send_clock(_lock_deadline: tokio::time::Instant) -> tokio::time::Instant {
    #[cfg(test)]
    if let Some(remaining) = SEND_BUDGET.take() {
        return _lock_deadline - remaining;
    }
    tokio::time::Instant::now()
}

fn auth_lock(paths: &GrokPaths) -> io::Result<fs::File> {
    // On Unix a process that another test starts at this moment shares the lock
    // just dropped here, until it runs its program. The app runs this on Windows only.
    #[cfg(all(test, unix))]
    for _ in 0..40 {
        if let Ok(lock) = grok::try_auth_lock(paths) {
            return Ok(lock);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    grok::try_auth_lock(paths)
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Idle,
    Busy,
    Applied,
    Rejected,
    Paused,
    Conflict,
    Unconfirmed,
    Unsupported,
}

impl Outcome {
    fn log_result(&self) -> Option<&'static str> {
        match self {
            Self::Applied => Some("grok_refresh_applied"),
            Self::Rejected => Some("grok_refresh_rejected"),
            Self::Conflict => Some("grok_refresh_conflict"),
            Self::Unconfirmed => Some("grok_refresh_unconfirmed"),
            Self::Unsupported => Some("grok_refresh_unsupported"),
            _ => None,
        }
    }
}

// A successful reply can outlive a sharing violation. It never goes into the
// durable attempt history, and every write retries the same physical CAS.
struct WaitingWrite {
    expected: Grant,
    disk: DiskStamp,
    rotation: Option<Rotation>,
    received_at: Instant,
    placement: PreparedWrite,
}

impl WaitingWrite {
    fn within_deadline(&self, now: Instant, immediate: bool) -> bool {
        self.rotation.as_ref().is_some_and(|rotation| {
            rotation.hold_for.map_or(immediate, |limit| now.saturating_duration_since(self.received_at) < limit)
        })
    }

    fn drop_expired(&mut self, now: Instant, immediate: bool) {
        if !self.within_deadline(now, immediate) {
            self.rotation = None;
        }
    }
}

struct Keepalive {
    paths: GrokPaths,
    base: PathBuf,
    endpoint: String,
    client: Client,
    waiting_write: Option<WaitingWrite>,
    last_check: Option<Instant>,
    last_success: HashMap<Generation, Instant>,
    stopped: HashSet<Generation>,
    input_warning: Option<&'static str>,
    unsupported: bool,
    pending_unsupported: Option<Attempt>,
    #[cfg(test)]
    safety: tests::TestScope,
    #[cfg(test)]
    fail_auth_write: bool,
    #[cfg(test)]
    fail_rollback_preparation: bool,
    #[cfg(test)]
    displace_auth_to: Option<PathBuf>,
    #[cfg(test)]
    interrupt_history_recovery: bool,
    #[cfg(test)]
    reservation_budget: Option<Duration>,
    #[cfg(test)]
    send_budget: Option<Duration>,
    #[cfg(test)]
    pause_before_send: bool,
    #[cfg(test)]
    fail_next_retry_save: bool,
}

impl Keepalive {
    fn production(paths: GrokPaths, base: PathBuf, client: Client) -> Self {
        Self {
            paths, base, client, endpoint: refresh::GROK_TOKEN_URL.to_string(),
            waiting_write: None, last_check: None, last_success: HashMap::new(),
            stopped: HashSet::new(), input_warning: None, unsupported: false, pending_unsupported: None,
            #[cfg(test)]
            safety: tests::TestScope::unconfigured(),
            #[cfg(test)]
            fail_auth_write: false,
            #[cfg(test)]
            fail_rollback_preparation: false,
            #[cfg(test)]
            displace_auth_to: None,
            #[cfg(test)]
            interrupt_history_recovery: false,
            #[cfg(test)]
            reservation_budget: None,
            #[cfg(test)]
            send_budget: None,
            #[cfg(test)]
            pause_before_send: false,
            #[cfg(test)]
            fail_next_retry_save: false,
        }
    }

    fn refresh_request(&self, grant: &Grant) -> reqwest::RequestBuilder {
        refresh::grok_refresh_request(&self.client, &self.endpoint, &grant.refresh_token, &grant.client_id)
    }

    async fn tick(&mut self, now: i64) -> Outcome {
        self.tick_at(now, Instant::now()).await
    }

    async fn tick_at(&mut self, now: i64, checked_at: Instant) -> Outcome {
        #[cfg(test)]
        self.safety.check(&self.paths, &self.base, &self.endpoint);
        let evaluation_started = Instant::now();
        let clock = || checked_at + evaluation_started.elapsed();
        let after_gap = self.last_check.replace(checked_at).is_some_and(|previous| {
            checked_at.saturating_duration_since(previous) > LONG_GAP
        });
        self.last_success.retain(|_, success| {
            checked_at.saturating_duration_since(*success) < RENEWAL_COOLDOWN
        });
        if let Some(waiting) = self.waiting_write.as_mut() {
            waiting.drop_expired(clock(), false);
        }
        if self.unsupported && self.pending_unsupported.is_none() {
            return Outcome::Paused;
        }
        if !auth::compatible_paths(&self.paths) {
            return Outcome::Idle;
        }
        if self.waiting_write.is_none() && self.pending_unsupported.is_none() {
            match Recovery::pending(&self.base) {
                Ok(Some(_)) => {}
                Err(_) => return Outcome::Paused,
                Ok(None) => {
                    let current = match self.read_current(now) {
                        Ok(current) => current,
                        Err(outcome) => return outcome,
                    };
                    if (current.read_only || !current.grant.due(now)) && !History::read(&self.base).is_err_and(|error| {
                        error.kind() == io::ErrorKind::InvalidData
                    }) {
                        return Outcome::Idle;
                    }
                }
            }
        }

        let started = Instant::now();
        let Ok(lock) = auth_lock(&self.paths) else { return Outcome::Busy };
        let outcome = self.tick_locked(now, &clock, started, after_gap).await;
        drop(lock);
        if let Some(result) = outcome.log_result() {
            record_result(&self.base, now, result);
        }
        outcome
    }

    async fn tick_locked(&mut self, now: i64, clock: &impl Fn() -> Instant, started: Instant, after_gap: bool) -> Outcome {
        if let Some(waiting) = self.waiting_write.take() {
            return self.place(waiting, clock, false);
        }
        if let Some(attempt) = self.pending_unsupported.as_ref() {
            if let Ok(mut history) = History::read(&self.base) {
                history.record(attempt.clone());
                if history.save(&self.base).is_ok() {
                    self.pending_unsupported = None;
                }
            }
            return Outcome::Paused;
        }
        match Recovery::pending(&self.base) {
            Ok(Some(recovery)) => {
                self.finish_recovery(recovery, now);
                return Outcome::Paused;
            }
            Err(_) => return Outcome::Paused,
            Ok(None) => {}
        }
        // The CLI may have rotated after the first read and before we got the lock.
        let current = match self.read_current(now) {
            Ok(current) => current,
            Err(outcome) => return outcome,
        };
        let generation = &current.grant.generation;
        let mut history = match History::read(&self.base) {
            Ok(history) => history,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                let attempt = Attempt {
                    generation: generation.clone(), attempted_at: now, after_sleep: after_gap, stage: Stage::Pending,
                };
                if let Ok(recovery) = Recovery::prepare(&self.base, attempt) {
                    self.finish_recovery(recovery, now);
                }
                return Outcome::Paused;
            }
            Err(_) => return Outcome::Paused,
        };
        if current.read_only || !current.grant.due(now) {
            return Outcome::Idle;
        }
        if self.last_success.contains_key(generation) || self.stopped.contains(generation) {
            return Outcome::Paused;
        }
        let previous_delay = match history.get(generation).map(|attempt| attempt.stage) {
            Some(Stage::Pending | Stage::Rejected) => return Outcome::Paused,
            Some(Stage::Retry { after, .. }) if now < after => return Outcome::Paused,
            Some(Stage::Retry { delay, .. }) => Some(delay),
            _ => None,
        };
        if started.elapsed() >= LOCK_BUDGET {
            return Outcome::Busy;
        }
        #[cfg(test)]
        if self.fail_rollback_preparation {
            return Outcome::Paused;
        }
        #[cfg(windows)]
        match current.open_for_replacement(&self.paths.auth) {
            Ok(file) => drop(file),
            Err(error) if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => return Outcome::Busy,
            Err(_) => return Outcome::Paused,
        }
        let Ok(placement) = PreparedWrite::new(&self.paths.auth) else { return Outcome::Paused };
        let mut attempt = Attempt {
            generation: generation.clone(), attempted_at: now, after_sleep: after_gap, stage: Stage::Pending,
        };
        let lock_deadline = tokio::time::Instant::from_std(started + LOCK_BUDGET);
        // Defer if the total budget cannot leave room for the connector to
        // finish or time out before the request deadline.
        let before_reservation = tokio::time::Instant::now();
        #[cfg(test)]
        let before_reservation = self.reservation_budget.take()
            .map_or(before_reservation, |remaining| lock_deadline - remaining);
        if post_deadline(before_reservation, lock_deadline).is_none() {
            return self.backoff(history, attempt, previous_delay, None);
        }
        // A crash after the request may leave a consumed refresh token on disk.
        // Install the durable reservation before any bytes are sent.
        history.record(attempt.clone());
        if history.save(&self.base).is_err() {
            return Outcome::Paused;
        }
        #[cfg(test)]
        crate::util::atomic_write::fixture_io::record(
            &self.base.join(state::ATTEMPT_FILE), crate::util::atomic_write::fixture_io::Event::BeforePost,
        );
        #[cfg(test)]
        if std::mem::take(&mut self.pause_before_send) {
            tests::pause_across_post_budget();
        }
        #[cfg(test)]
        SEND_BUDGET.set(self.send_budget.take());
        let result = refresh::refresh_grok_at(self.refresh_request(&current.grant), lock_deadline, now).await;
        match result {
            Ok(response) => {
                let received_at = clock();
                let Some(rotation) = Rotation::validate(response, &current.grant, now) else {
                    self.stopped.insert(attempt.generation);
                    return Outcome::Unconfirmed;
                };
                if rotation.clock_mismatch {
                    record_result(&self.base, now, "grok_refresh_clock_mismatch");
                }
                let outcome = self.place(WaitingWrite {
                    expected: current.grant, disk: current.disk, rotation: Some(rotation), received_at, placement,
                }, clock, true);
                if outcome == Outcome::Paused {
                    record_result(&self.base, now, "grok_refresh_write_deferred");
                }
                outcome
            }
            Err(GrokFailure::InvalidGrant) => {
                self.stopped.insert(attempt.generation.clone());
                attempt.stage = Stage::Rejected;
                history.record(attempt);
                let _ = history.save(&self.base);
                Outcome::Rejected
            }
            Err(GrokFailure::Unsupported) => {
                attempt.stage = Stage::Unsupported;
                observe_unsupported(&self.base, attempt.generation.clone());
                history.record(attempt.clone());
                if history.save(&self.base).is_err() {
                    self.pending_unsupported = Some(attempt);
                }
                self.unsupported = true;
                Outcome::Unsupported
            }
            Err(GrokFailure::RateLimited(retry_after)) => {
                self.backoff(history, attempt, previous_delay, retry_after)
            }
            Err(GrokFailure::Connection) => self.backoff(history, attempt, previous_delay, None),
            Err(GrokFailure::Unconfirmed) => {
                self.stopped.insert(attempt.generation);
                Outcome::Unconfirmed
            }
        }
    }

    fn read_current(&mut self, now: i64) -> Result<AuthFile, Outcome> {
        let (outcome, warning) = match AuthFile::try_read(&self.paths) {
            Ok(Some(current)) => {
                self.input_warning = None;
                return Ok(current);
            }
            Err(ReadError::Claims(ClaimError::UnverifiedIssuer)) => (Outcome::Idle, "grok_refresh_issuer_unverified"),
            Err(ReadError::Claims(ClaimError::UnverifiedIdentifier)) => (Outcome::Paused, "grok_refresh_identifier_unverified"),
            _ => return Err(Outcome::Idle),
        };
        if self.input_warning != Some(warning) {
            record_result(&self.base, now, warning);
            self.input_warning = Some(warning);
        }
        Err(outcome)
    }

    fn finish_recovery(&self, recovery: Recovery, now: i64) {
        let Ok(archived) = recovery.archive(&self.base) else { return };
        if archived {
            record_result(&self.base, now, "grok_refresh_state_unreadable");
        }
        #[cfg(test)]
        if self.interrupt_history_recovery {
            return;
        }
        let _ = recovery.finish(&self.base);
    }

    fn backoff(
        &mut self, mut history: History, mut attempt: Attempt, previous_delay: Option<i64>, retry_after: Option<i64>,
    ) -> Outcome {
        let delay = previous_delay.map_or(300, |delay| delay.saturating_mul(2).clamp(300, 1_800));
        let after = attempt.attempted_at.saturating_add(delay.max(retry_after.unwrap_or(0)));
        attempt.stage = Stage::Retry { after, delay };
        history.record(attempt);
        let _ = self.save_retry(&history);
        Outcome::Paused
    }

    fn save_retry(&mut self, history: &History) -> io::Result<()> {
        #[cfg(test)]
        if std::mem::take(&mut self.fail_next_retry_save) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        history.save(&self.base)
    }

    fn place(&mut self, mut waiting: WaitingWrite, clock: &impl Fn() -> Instant, immediate: bool) -> Outcome {
        waiting.drop_expired(clock(), immediate);
        match self.apply(&mut waiting, clock, immediate) {
            Ok(generation) => {
                if let Some(generation) = generation {
                    self.last_success.insert(generation, clock());
                }
                Outcome::Applied
            }
            Err(WriteError::Conflict) => Outcome::Conflict,
            Err(WriteError::Expired) if !immediate => Outcome::Paused,
            Err(WriteError::Invalid | WriteError::Expired) => {
                self.stopped.insert(waiting.expected.generation);
                Outcome::Unconfirmed
            }
            Err(WriteError::Disk) => {
                // Only keep an auth reply with a trustworthy remaining duration.
                // A displaced old file must still be restored after that duration.
                waiting.drop_expired(clock(), false);
                if waiting.rotation.is_some() || waiting.placement.displaced.is_some() {
                    self.waiting_write = Some(waiting);
                    Outcome::Paused
                } else if immediate {
                    self.stopped.insert(waiting.expected.generation);
                    Outcome::Unconfirmed
                } else {
                    Outcome::Paused
                }
            }
        }
    }

    fn apply(&self, waiting: &mut WaitingWrite, clock: &impl Fn() -> Instant, immediate: bool) -> Result<Option<Generation>, WriteError> {
        if !waiting.placement.restore_displaced(&self.paths.auth, waiting.disk)? {
            return Err(WriteError::Conflict);
        }
        let rotation = waiting.rotation.as_ref().ok_or(WriteError::Expired)?;
        let fresh = match AuthFile::try_read(&self.paths) {
            Ok(Some(fresh)) => fresh,
            Ok(None) | Err(ReadError::Claims(_)) => return Err(WriteError::Conflict),
            Err(ReadError::Io(error)) if error.kind() == io::ErrorKind::NotFound => return Err(WriteError::Conflict),
            Err(_) => return Err(WriteError::Disk),
        };
        if fresh.disk != waiting.disk || fresh.grant != waiting.expected {
            return Err(WriteError::Conflict);
        }
        let received_at = waiting.received_at;
        let hold_for = rotation.hold_for;
        let before_deadline = || hold_for.map_or(immediate, |limit| clock().saturating_duration_since(received_at) < limit);
        if !before_deadline() {
            return Err(WriteError::Expired);
        }
        #[cfg(test)]
        {
            if self.fail_auth_write {
                return Err(WriteError::Disk);
            }
            if let Some(backup) = &self.displace_auth_to {
                fs::rename(&self.paths.auth, backup).unwrap();
                waiting.placement.displaced = Some(backup.clone());
                return Err(WriteError::Disk);
            }
        }
        fresh.replace(&self.paths.auth, rotation, &mut waiting.placement, before_deadline)
    }
}

fn record_result(base: &Path, now: i64, result: &str) {
    let Some(time) = DateTime::<Utc>::from_timestamp(now, 0) else { return };
    let directory = base.join("logs");
    if !super::logging::private_allowed() || fs::create_dir_all(&directory).is_err() {
        return;
    }
    if let Ok(mut log) = OpenOptions::new().create(true).append(true).open(directory.join("grok-keepalive.log")) {
        let line = format!("{} {result}\n", time.to_rfc3339_opts(SecondsFormat::Secs, true));
        let _ = log.write_all(line.as_bytes());
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoginNotice {
    Relogin,
    ReloginAfterSleep,
}

static UNSUPPORTED_ISSUANCES: LazyLock<Mutex<HashMap<PathBuf, Generation>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn observe_unsupported(base: &Path, generation: Generation) {
    UNSUPPORTED_ISSUANCES.lock().unwrap_or_else(|error| error.into_inner())
        .insert(base.to_path_buf(), generation);
}

#[derive(Default)]
pub(crate) struct HistoryObservation {
    history: Option<History>,
    unsupported: Option<Generation>,
}

impl HistoryObservation {
    pub(crate) fn read(base: &Path) -> Self {
        let history = History::read(base).ok();
        let unsupported = UNSUPPORTED_ISSUANCES.lock().unwrap_or_else(|error| error.into_inner()).get(base).cloned();
        Self { history, unsupported }
    }

    pub(crate) fn snapshot_was_rejected(&self, text: &str, identity: &str) -> bool {
        let Ok(grant) = auth::parse_grant(text) else { return false };
        grant.generation.user_id == identity && self.get(&grant.generation)
            .is_some_and(|attempt| matches!(attempt.stage, Stage::Rejected))
    }

    fn get(&self, generation: &Generation) -> Option<&Attempt> {
        if self.unsupported.as_ref() == Some(generation) {
            return None;
        }
        self.history.as_ref()?.get(generation)
    }

    fn notice(&self, current: &AuthFile, now: i64) -> Option<LoginNotice> {
        let attempt = self.get(&current.grant.generation)?;
        if matches!(attempt.stage, Stage::Rejected)
            || (matches!(attempt.stage, Stage::Pending) && current.grant.expires_at <= now)
        {
            Some(if attempt.after_sleep { LoginNotice::ReloginAfterSleep } else { LoginNotice::Relogin })
        } else {
            None
        }
    }
}

#[cfg(test)]
fn attempt_notice(base: &Path, current: &AuthFile, now: i64) -> Option<LoginNotice> {
    HistoryObservation::read(base).notice(current, now)
}

pub(crate) fn enabled_for_environment(env: &[(OsString, OsString)]) -> bool {
    !env.iter().any(|(name, value)| {
        let name = name.as_os_str();
        if name.eq_ignore_ascii_case(OsStr::new("MYCMUX_GROK_KEEPALIVE")) {
            !enabled(Some(value.as_os_str()))
        } else {
            !value.is_empty() && (name.eq_ignore_ascii_case(OsStr::new("GROK_HOME"))
                || name.eq_ignore_ascii_case(OsStr::new("GROK_AUTH_PATH")))
        }
    })
}

fn enabled(switch: Option<&OsStr>) -> bool {
    switch != Some(OsStr::new("off"))
}

fn http_client() -> Result<Client, reqwest::Error> {
    http_client_builder().build()
}

fn http_client_builder() -> reqwest::ClientBuilder {
    let builder = Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never());
    #[cfg(test)]
    let builder = builder.no_proxy();
    builder
}

#[cfg(all(windows, not(test)))]
fn live_paths(base: &Path) -> Option<GrokPaths> {
    let paths = GrokPaths::resolve().ok()?;
    if let (Ok(app_data), Ok(home)) = (base.canonicalize(), paths.auth.parent()?.canonicalize()) {
        if home.starts_with(app_data) {
            return None;
        }
    }
    Some(paths)
}

pub(crate) fn notice_for_paths(
    history: &HistoryObservation, paths: &GrokPaths, identity: &str, now: i64,
) -> Option<LoginNotice> {
    if !auth::compatible_paths(paths) {
        return None;
    }
    let current = AuthFile::read(paths)?;
    if current.grant.generation.user_id != identity {
        return None;
    }
    history.notice(&current, now)
}

#[cfg(all(windows, not(test)))]
pub(crate) fn live_notice(base: &Path, history: &HistoryObservation, identity: &str, now: i64) -> Option<LoginNotice> {
    notice_for_paths(history, &live_paths(base)?, identity, now)
}

#[cfg(all(windows, not(test)))]
pub(crate) fn start(base: PathBuf) {
    let (Some(paths), Ok(client)) = (live_paths(&base), http_client()) else { return };
    let mut keepalive = Keepalive::production(paths, base, client);
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(20));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if let Ok(_guard) = GROK_REFRESH_LOCK.try_lock() {
                keepalive.tick(Utc::now().timestamp()).await;
                if keepalive.unsupported && keepalive.pending_unsupported.is_none() {
                    break;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use state::fixture_hooks;
#[cfg(test)]
pub(crate) use tests::{evaluate_fixture, FixtureOutcome, FixtureWorker};
