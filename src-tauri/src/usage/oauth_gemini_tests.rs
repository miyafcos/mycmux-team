use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex as StdMutex;

impl UsageCache {
    async fn fetch_with(
        &self, source: &impl Source, now: impl Fn() -> DateTime<Utc>, explicit: bool,
    ) -> ProfileUsage {
        self.fetch_snapshot_with(source, &now, explicit).await.report_at(now()).1
    }
}

const CREDENTIAL: &[u8] = br#"{
    "token": {
        "access_token": "fixture-access",
        "token_type": "Bearer",
        "refresh_token": "fixture-refresh",
        "expiry": "2026-11-19T00:01:50.7892918+09:00",
        "expires_in": 3600
    },
    "auth_method": "consumer",
    "id_token_email": "agy@example.test"
}"#;

fn utc(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value)
        .unwrap()
        .with_timezone(&Utc)
}

fn before_expiry() -> DateTime<Utc> {
    utc("2026-11-18T15:01:50.7892917Z")
}

fn at_expiry() -> DateTime<Utc> {
    utc("2026-11-18T15:01:50.7892918Z")
}

type Exchange = (&'static str, Value, Result<Value, UsageError>);

struct Fixture {
    credentials: Result<&'static [u8], UsageError>,
    refreshed_credentials: Option<&'static [u8]>,
    refresh_result: Option<RefreshOutcome>,
    refresh_release: Option<tokio::sync::Notify>,
    refreshes: AtomicUsize,
    reads: AtomicUsize,
    posts: AtomicUsize,
    exchanges: StdMutex<VecDeque<Exchange>>,
}

impl Fixture {
    fn new(exchanges: Vec<Exchange>) -> Self {
        Self {
            credentials: Ok(CREDENTIAL),
            refreshed_credentials: None,
            refresh_result: None,
            refresh_release: None,
            refreshes: AtomicUsize::new(0),
            reads: AtomicUsize::new(0),
            posts: AtomicUsize::new(0),
            exchanges: StdMutex::new(exchanges.into()),
        }
    }

    fn assert_finished(&self) {
        assert!(self.exchanges.lock().unwrap().is_empty());
    }
}

impl Source for Fixture {
    fn credentials(&self) -> Result<Credentials, UsageError> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        let blob = if self.refreshes.load(Ordering::Relaxed) == 0 { None } else { self.refreshed_credentials };
        parse_credentials(blob.map_or(self.credentials, Ok)?)
    }

    fn refresh_program(&self) -> Option<PathBuf> {
        self.refresh_result.map(|_| PathBuf::from("agy-fixture"))
    }

    async fn refresh(&self, program: &Path, timeout: Duration) -> RefreshOutcome {
        assert_eq!(program, Path::new("agy-fixture"));
        assert_eq!(timeout, Duration::from_secs(60));
        self.refreshes.fetch_add(1, Ordering::Relaxed);
        if let Some(release) = &self.refresh_release {
            release.notified().await;
        }
        self.refresh_result.expect("unexpected refresh")
    }

    async fn post(
        &self,
        method: &'static str,
        token: &str,
        body: Value,
    ) -> Result<Value, UsageError> {
        tokio::task::yield_now().await;
        let (expected_method, expected_body, response) = self
            .exchanges
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected network request");
        assert_eq!(method, expected_method);
        assert_eq!(body, expected_body);
        assert!(token == "fixture-access");
        self.posts.fetch_add(1, Ordering::Relaxed);
        response
    }
}

fn load(response: Result<Value, UsageError>) -> Exchange {
    (
        LOAD_PROJECT,
        json!({"metadata": {"ideType": "ANTIGRAVITY"}}),
        response,
    )
}

fn default_models() -> Value {
    serde_json::from_str(include_str!("testdata/gemini_models_default.json")).unwrap()
}

fn project_models() -> Value {
    serde_json::from_str(include_str!("testdata/gemini_models_project.json")).unwrap()
}

fn summary(row: &ProfileUsage) -> Vec<(&str, f64, &str)> {
    row.model_windows
        .iter()
        .map(|item| {
            (
                item.key.as_str(),
                item.window.pct,
                item.window.resets_at.as_str(),
            )
        })
        .collect()
}

const REFRESHED_CREDENTIAL: &[u8] = br#"{
    "token": {"access_token": "fixture-access", "expiry": "2026-11-18T16:01:50Z"},
    "id_token_email": "agy@example.test"
}"#;

#[tokio::test]
async fn gemini_rereads_credentials_after_local_expiry() {
    let source = Fixture {
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        refresh_result: Some(RefreshOutcome::Success),
        ..Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))])
    };
    let cache = UsageCache::default();
    let row = cache.fetch_with(&source, at_expiry, false).await;
    assert_eq!(row.state, UsageRowState::Ok);
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
    assert!(!row.model_windows.is_empty());
    source.assert_finished();
}

#[tokio::test]
async fn gemini_reports_expiry_when_refresh_fails_or_times_out() {
    for result in [RefreshOutcome::Failed, RefreshOutcome::TimedOut] {
        let source = Fixture { refresh_result: Some(result), ..Fixture::new(vec![]) };
        let cache = UsageCache::default();
        let row = cache.fetch_with(&source, at_expiry, false).await;
        assert_eq!(row.error_code.as_deref(), Some(EXPIRED_CODE), "{result:?}");
        assert!(row.model_windows.is_empty());
        assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
        assert_eq!(source.reads.load(Ordering::Relaxed), 1);
        source.assert_finished();
    }
}

#[tokio::test]
async fn gemini_reports_expiry_when_agy_does_not_replace_the_credential() {
    let source = Fixture { refresh_result: Some(RefreshOutcome::Success), ..Fixture::new(vec![]) };
    let (row, _) = fetch_row(&source, at_expiry()).await;
    assert_eq!(row.error_code.as_deref(), Some(EXPIRED_CODE));
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_does_not_rerun_agy_until_ten_minutes_pass() {
    let source = Fixture { refresh_result: Some(RefreshOutcome::Failed), ..Fixture::new(vec![]) };
    let cache = UsageCache::default();
    cache.fetch_with(&source, at_expiry, false).await;
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);

    for (seconds, expected_attempts) in [(599, 1), (600, 2)] {
        cache.schedule.lock().await.last_refresh_attempt = Some(Instant::now() - Duration::from_secs(seconds));
        cache.fetch_with(&source, at_expiry, true).await;
        assert_eq!(source.refreshes.load(Ordering::Relaxed), expected_attempts);
    }
}

#[tokio::test]
async fn gemini_runs_only_one_agy_refresh_during_concurrent_polls() {
    let source = Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refresh_release: Some(tokio::sync::Notify::new()),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))])
    };
    let cache = UsageCache::default();
    let release = async {
        while source.refreshes.load(Ordering::Relaxed) == 0 {
            tokio::task::yield_now().await;
        }
        tokio::task::yield_now().await;
        assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
        assert_eq!(source.reads.load(Ordering::Relaxed), 1);
        source.refresh_release.as_ref().unwrap().notify_one();
    };
    let (first, second, _) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(
            cache.fetch_with(&source, at_expiry, false),
            cache.fetch_with(&source, at_expiry, true),
            release,
        )
    }).await.expect("the second poll did not reuse the first result");
    assert_eq!(first.state, UsageRowState::Ok);
    assert_eq!(summary(&first), summary(&second));
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_refreshes_when_the_credential_expires_during_a_request() {
    let source = Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(vec![
            load(Ok(json!({}))),
            load(Ok(json!({}))),
            (FETCH_MODELS, json!({}), Ok(default_models())),
        ])
    };
    let cache = UsageCache::default();
    let row = cache.fetch_with(&source, || {
        if source.posts.load(Ordering::Relaxed) == 0 { before_expiry() } else { at_expiry() }
    }, false).await;
    assert_eq!(row.state, UsageRowState::Ok);
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_retries_empty_windows_without_the_normal_cache() {
    for explicit in [false, true] {
        let source = Fixture::new(vec![
            load(Ok(json!({}))),
            (FETCH_MODELS, json!({}), Ok(json!({"models": {}}))),
            load(Ok(json!({}))),
            (FETCH_MODELS, json!({}), Ok(default_models())),
        ]);
        let cache = UsageCache::default();
        let empty = cache.fetch_with(&source, before_expiry, false).await;
        assert_eq!(empty.error_code.as_deref(), Some("usage.error.gemini_no_usage"));
        let recovered = cache.fetch_with(&source, before_expiry, explicit).await;
        assert_eq!(recovered.state, UsageRowState::Ok);
        assert!(!recovered.model_windows.is_empty());
        source.assert_finished();
    }
}

#[tokio::test]
async fn gemini_reports_missing_quota_windows_separately_from_zero_usage() {
    for models in [
        json!({}),
        json!({
            "tab_ignored": {"quotaInfo": {"remainingFraction": 0.5}},
            "gemini-3-flash": {"quotaInfo": {}},
        }),
    ] {
        let exchanges = [
            load(Ok(json!({}))),
            (FETCH_MODELS, json!({}), Ok(json!({"models": models}))),
        ];
        let source = Fixture::new(exchanges.iter().chain(&exchanges).cloned().collect());
        let cache = UsageCache::default();
        for _ in 0..2 {
            let row = cache.fetch_with(&source, before_expiry, false).await;
            assert_eq!(row.state, UsageRowState::Error);
            assert_eq!(row.error_code.as_deref(), Some("usage.error.gemini_no_usage"));
            assert!(row.model_windows.is_empty());
        }
        assert_eq!(source.posts.load(Ordering::Relaxed), 4);
        source.assert_finished();
    }

    let source = Fixture::new(vec![
        load(Ok(json!({}))),
        (FETCH_MODELS, json!({}), Ok(json!({"models": {
            "gemini-3-pro": {"quotaInfo": {}},
            "gemini-3-flash": {"quotaInfo": {"remainingFraction": 1.0}},
        }}))),
    ]);
    let (row, _) = fetch_row(&source, before_expiry()).await;
    assert_eq!(row.state, UsageRowState::Ok);
    assert_eq!(summary(&row), vec![("Flash", 0.0, "")]);
    source.assert_finished();
}

async fn fetch_row_with_clock(
    source: &impl Source,
    now: impl Fn() -> DateTime<Utc>,
) -> (ProfileUsage, Option<DateTime<FixedOffset>>) {
    let cache = UsageCache::default();
    let row = cache.fetch_with(source, now, false).await;
    (row, cache.snapshot().and_then(|entry| entry.expiry))
}

async fn fetch_row(source: &impl Source, now: DateTime<Utc>) -> (ProfileUsage, Option<DateTime<FixedOffset>>) {
    fetch_row_with_clock(source, || now).await
}

async fn advance_cache(cache: &UsageCache, elapsed: Duration) {
    let mut schedule = cache.schedule.lock().await;
    if let Some(at) = schedule.next_request_at.as_mut() { *at -= elapsed; }
    if let Some(at) = schedule.denial.as_mut().and_then(|denial| denial.next_probe_at.as_mut()) {
        *at -= elapsed;
    }
    if let Some(entry) = cache.latest.lock().unwrap().as_mut() { entry.fresh_until -= elapsed; }
}

#[tokio::test]
async fn default_request_falls_back_when_project_is_unavailable() {
    for loaded in [
        Err(UsageError::Fetch),
        Err(http_error(reqwest::StatusCode::FORBIDDEN)),
        Ok(json!({"cloudaicompanionProject": {"id": ""}})),
    ] {
        let source = Fixture::new(vec![
            load(loaded),
            (FETCH_MODELS, json!({}), Ok(default_models())),
        ]);
        let (row, _) = fetch_row(&source, before_expiry()).await;
        assert_eq!(row.email.as_deref(), Some("agy@example.test"));
        assert_eq!(row.state, UsageRowState::Ok);
        assert_eq!(
            summary(&row),
            vec![
                ("Pro", 25.0, "2026-11-20T00:00:00+00:00"),
                ("Flash", 50.0, "")
            ]
        );
        let json = serde_json::to_value(&row).unwrap();
        assert_eq!(json["provider"], "gemini");
        assert_eq!(json["label"], "Gemini");
        assert!(!json.to_string().contains("fixture-access"));
        assert!(!json.to_string().contains("fixture-refresh"));
        source.assert_finished();
    }
}

#[tokio::test]
async fn project_request_takes_the_minimum_remaining_fraction_per_group() {
    for project in [json!("fixture-project"), json!({"id": "fixture-project"})] {
        let source = Fixture::new(vec![
            load(Ok(json!({"cloudaicompanionProject": project}))),
            (
                FETCH_MODELS,
                json!({"project": "fixture-project"}),
                Ok(project_models()),
            ),
        ]);
        let (row, _) = fetch_row(&source, before_expiry()).await;
        assert_eq!(row.state, UsageRowState::Ok);
        assert_eq!(
            summary(&row),
            vec![
                ("Pro", 75.0, "2026-11-21T11:00:00+00:00"),
                ("Flash", 87.5, "2026-11-21T12:00:00+00:00"),
                ("Claude", 100.0, ""),
            ]
        );
        source.assert_finished();
    }
}

#[tokio::test]
async fn seven_digit_expiry_is_checked_before_any_request() {
    let source = Fixture::new(vec![]);
    assert_eq!(
        parse_credentials(CREDENTIAL).unwrap().token.expiry,
        at_expiry()
    );
    let (row, expiry) = fetch_row(&source, at_expiry()).await;
    assert_eq!(expiry.unwrap(), at_expiry());
    assert_eq!(row.state, UsageRowState::WaitForCli);
    assert_eq!(
        row.error_code.as_deref(),
        Some("usage.error.gemini_expired")
    );
    assert_eq!(row.email.as_deref(), Some("agy@example.test"));
    assert!(row.model_windows.is_empty());
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 0);
    source.assert_finished();
}

#[tokio::test]
async fn authentication_status_and_other_failures_are_distinct() {
    for (source, error_code) in [
        (
            Fixture::new(vec![load(Err(http_error(
                reqwest::StatusCode::UNAUTHORIZED,
            )))]),
            "usage.error.gemini_expired",
        ),
        (
            Fixture::new(vec![
                load(Ok(json!({}))),
                (
                    FETCH_MODELS,
                    json!({}),
                    Err(http_error(reqwest::StatusCode::FORBIDDEN)),
                ),
            ]),
            "usage.error.gemini_denied",
        ),
        (
            Fixture::new(vec![
                load(Ok(json!({}))),
                (FETCH_MODELS, json!({}), Ok(json!({}))),
            ]),
            "usage.error.gemini_fetch",
        ),
        (
            Fixture {
                credentials: Ok(b"invalid blob"),
                ..Fixture::new(vec![])
            },
            "usage.error.gemini_credentials",
        ),
        (
            Fixture {
                credentials: Err(UsageError::NotSignedIn),
                ..Fixture::new(vec![])
            },
            "usage.error.gemini_not_signed_in",
        ),
        (
            Fixture {
                credentials: Err(UsageError::Unsupported),
                ..Fixture::new(vec![])
            },
            "usage.error.gemini_unsupported",
        ),
    ] {
        let (row, _) = fetch_row(&source, before_expiry()).await;
        assert_eq!(row.error_code.as_deref(), Some(error_code));
        assert!(row.model_windows.is_empty());
        source.assert_finished();
    }
}

#[tokio::test]
async fn concurrent_polls_share_the_cache_and_do_not_hide_expiry() {
    let source = Fixture::new(vec![
        load(Err(UsageError::Fetch)),
        (FETCH_MODELS, json!({}), Ok(default_models())),
        load(Ok(json!({}))),
        (FETCH_MODELS, json!({}), Ok(default_models())),
    ]);
    let cache = UsageCache::default();
    let (first, second) = tokio::join!(
        cache.fetch_with(&source, before_expiry, false),
        cache.fetch_with(&source, before_expiry, false),
    );
    assert_eq!(summary(&first), summary(&second));
    assert_eq!(source.reads.load(Ordering::Relaxed), 1);
    let expired = cache.fetch_with(&source, at_expiry, false).await;
    assert_eq!(
        expired.error_code.as_deref(),
        Some("usage.error.gemini_expired")
    );
    assert!(expired.model_windows.is_empty());
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
    advance_cache(&cache, CACHE_TTL).await;
    assert_eq!(
        cache.fetch_with(&source, before_expiry, false).await.state,
        UsageRowState::Ok
    );
    assert_eq!(source.reads.load(Ordering::Relaxed), 3);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_checks_expiry_before_each_post_and_before_returning() {
    for post_count in 0..=2 {
        let mut exchanges = vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))];
        exchanges.truncate(post_count);
        let source = Fixture::new(exchanges);
        let (row, _) = fetch_row_with_clock(&source, || {
            if source.reads.load(Ordering::Relaxed) > 0 && source.posts.load(Ordering::Relaxed) >= post_count {
                at_expiry()
            } else {
                before_expiry()
            }
        }).await;
        assert_eq!(row.error_code.as_deref(), Some("usage.error.gemini_expired"));
        assert!(row.model_windows.is_empty());
        assert_eq!(source.posts.load(Ordering::Relaxed), post_count);
        source.assert_finished();
    }
}

#[tokio::test]
async fn gemini_project_429_does_not_attempt_the_empty_body_fallback() {
    let source = Fixture::new(vec![load(Err(http_error(reqwest::StatusCode::TOO_MANY_REQUESTS)))]);
    let row = UsageCache::default().fetch_with(&source, before_expiry, false).await;
    assert_eq!(row.error_code.as_deref(), Some("usage.error.rate_limited"));
    assert_eq!(row.state, UsageRowState::Cooldown);
    assert_eq!(row.retry_at, Some((before_expiry() + chrono::TimeDelta::seconds(300)).to_rfc3339()));
    assert_eq!(source.posts.load(Ordering::Relaxed), 1);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_429_uses_the_existing_backoff_and_clears_it_on_success() {
    let limited = http_error(reqwest::StatusCode::TOO_MANY_REQUESTS);
    let source = Fixture::new(vec![
        load(Err(limited)),
        load(Ok(json!({}))), (FETCH_MODELS, json!({}), Err(limited)),
        load(Err(limited)),
        load(Err(limited)),
        load(Err(limited)),
        load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models())),
        load(Err(limited)),
    ]);
    let cache = UsageCache::default();
    for (delay, posts) in [(300, 1), (600, 3), (1200, 4), (1800, 5), (1800, 6)] {
        let row = cache.fetch_with(&source, before_expiry, false).await;
        assert_eq!(row.error_code.as_deref(), Some("usage.error.rate_limited"));
        assert_eq!(row.retry_at, Some((before_expiry() + chrono::TimeDelta::seconds(delay)).to_rfc3339()));
        assert_eq!(cache.schedule.lock().await.backoff_ms, Some(delay * 1_000));
        advance_cache(&cache, Duration::from_secs(delay as u64 - 5)).await;
        for explicit in [false, true] {
            cache.fetch_with(&source, before_expiry, explicit).await;
            assert_eq!(source.posts.load(Ordering::Relaxed), posts);
        }
        advance_cache(&cache, Duration::from_secs(6)).await;
    }
    assert_eq!(cache.fetch_with(&source, before_expiry, false).await.state, UsageRowState::Ok);
    assert_eq!(cache.schedule.lock().await.backoff_ms, None);
    advance_cache(&cache, CACHE_TTL).await;
    cache.fetch_with(&source, before_expiry, false).await;
    assert_eq!(cache.schedule.lock().await.backoff_ms, Some(300_000));
    source.assert_finished();
}

#[tokio::test]
async fn gemini_manual_refresh_drops_quota_from_a_previous_login() {
    let replacement = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-20T15:00:00Z"},"id_token_email":"agy@example.test"}"#;
    let changed_email = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-19T00:01:50.7892918+09:00"},"id_token_email":"other@example.test"}"#;
    for (credentials, expected_email) in [(replacement.as_slice(), "agy@example.test"), (changed_email.as_slice(), "other@example.test")] {
        let original = Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))]);
        let cache = UsageCache::default();
        assert!(!cache.fetch_with(&original, before_expiry, false).await.model_windows.is_empty());
        original.assert_finished();

        let changed = Fixture { credentials: Ok(credentials), ..Fixture::new(vec![
            load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models())),
        ]) };
        let row = cache.fetch_with(&changed, before_expiry, true).await;
        assert_eq!(row.email.as_deref(), Some(expected_email));
        assert!(row.model_windows.is_empty());
        assert_eq!(row.error_code.as_deref(), Some("usage.error.deferred"));
        assert!(row.retry_at.is_none());
        assert_eq!(row.state, UsageRowState::Cooldown);
        assert_eq!(changed.reads.load(Ordering::Relaxed), 1);
        assert_eq!(changed.posts.load(Ordering::Relaxed), 0);
        advance_cache(&cache, CACHE_TTL - Duration::from_secs(5)).await;
        let waiting = cache.fetch_with(&changed, before_expiry, false).await;
        assert_eq!(waiting.error_code, row.error_code);
        assert_eq!(waiting.email.as_deref(), Some(expected_email));
        assert!(waiting.model_windows.is_empty());
        assert_eq!(changed.posts.load(Ordering::Relaxed), 0);
        advance_cache(&cache, Duration::from_secs(6)).await;
        let resumed = cache.fetch_with(&changed, before_expiry, false).await;
        assert_eq!(resumed.state, UsageRowState::Ok);
        assert!(!resumed.model_windows.is_empty());
        changed.assert_finished();
    }
}

#[tokio::test]
async fn gemini_changed_login_keeps_the_429_resume_time_past_the_next_poll() {
    let started = utc("2026-11-18T15:00:00Z");
    let resume_time = (started + chrono::TimeDelta::seconds(300)).to_rfc3339();
    let original = Fixture::new(vec![load(Err(UsageError::RateLimited))]);
    let cache = UsageCache::default();
    let limited = cache.fetch_with(&original, || started, false).await;
    original.assert_finished();

    let replacement = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-20T15:00:00Z"},"id_token_email":"other@example.test"}"#;
    let changed = Fixture { credentials: Ok(replacement), ..Fixture::new(vec![
        load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models())),
    ]) };
    let waiting = cache.fetch_with(&changed, || started, true).await;
    assert_eq!(waiting.email.as_deref(), Some("other@example.test"));
    assert_eq!(waiting.state, UsageRowState::Cooldown);
    assert_eq!(waiting.error_code.as_deref(), Some("usage.error.rate_limited"));
    assert_eq!(waiting.retry_at.as_deref(), Some(resume_time.as_str()));
    assert_eq!(limited.retry_at, waiting.retry_at);
    assert!(waiting.model_windows.is_empty());
    assert_eq!(changed.posts.load(Ordering::Relaxed), 0);

    advance_cache(&cache, Duration::from_secs(180)).await;
    let next_poll = || started + chrono::TimeDelta::seconds(180);
    let waiting_next_poll = cache.fetch_with(&changed, next_poll, false).await;
    assert_eq!(waiting_next_poll.retry_at, waiting.retry_at);
    assert!(waiting_next_poll.model_windows.is_empty());
    assert_eq!(changed.posts.load(Ordering::Relaxed), 0);

    advance_cache(&cache, Duration::from_secs(120)).await;
    let resumed = cache.fetch_with(&changed, || started + chrono::TimeDelta::seconds(300), false).await;
    assert_eq!(resumed.state, UsageRowState::Ok);
    assert!(resumed.retry_at.is_none());
    assert!(!resumed.model_windows.is_empty());
    assert_eq!(changed.posts.load(Ordering::Relaxed), 2);
    changed.assert_finished();
}

#[tokio::test]
async fn gemini_manual_refresh_rereads_a_logout_and_keeps_the_http_interval() {
    let cache = UsageCache::default();
    let source = Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))]);
    cache.fetch_with(&source, before_expiry, false).await;
    assert_eq!(cache.fetch_with(&source, before_expiry, true).await.state, UsageRowState::Ok);
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
    let signed_out = Fixture { credentials: Err(UsageError::NotSignedIn), ..Fixture::new(vec![]) };
    let row = cache.fetch_with(&signed_out, before_expiry, true).await;
    assert_eq!(row.error_code.as_deref(), Some("usage.error.gemini_not_signed_in"));
    assert!(row.model_windows.is_empty());
    assert!(row.email.is_none());
    cache.fetch_with(&source, before_expiry, true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 2);
    source.assert_finished();
}

#[tokio::test]
async fn gemini_refreshes_after_google_rejects_an_unexpired_login() {
    for status in [reqwest::StatusCode::UNAUTHORIZED, reqwest::StatusCode::FORBIDDEN] {
        let rejected = Err(http_error(status));
        let mut exchanges = if status == reqwest::StatusCode::UNAUTHORIZED {
            vec![load(rejected)]
        } else {
            vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), rejected)]
        };
        exchanges.extend([load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))]);
        let source = Fixture {
            refresh_result: Some(RefreshOutcome::Success),
            refreshed_credentials: Some(REFRESHED_CREDENTIAL),
            ..Fixture::new(exchanges)
        };
        let row = UsageCache::default().fetch_with(&source, before_expiry, false).await;
        assert_eq!(source.refreshes.load(Ordering::Relaxed), 1, "{status}");
        assert_eq!(source.reads.load(Ordering::Relaxed), 2, "{status}");
        assert_eq!(row.state, UsageRowState::Ok, "{status}");
        assert!(!row.model_windows.is_empty(), "{status}");
        source.assert_finished();
    }
}

#[tokio::test]
async fn gemini_rejects_a_second_unauthorized_response_without_running_agy_again() {
    let rejected = http_error(reqwest::StatusCode::UNAUTHORIZED);
    let source = Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(vec![load(Err(rejected)), load(Err(rejected))])
    };
    let cache = UsageCache::default();
    for explicit in [false, true] {
        let row = cache.fetch_with(&source, before_expiry, explicit).await;
        assert_eq!(row.error_code.as_deref(), Some(EXPIRED_CODE));
        assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    }
    source.assert_finished();
}

const DENIAL_CODE: &str = "usage.error.gemini_denied";

fn rejected_models() -> [Exchange; 2] {
    [
        load(Ok(json!({}))),
        (FETCH_MODELS, json!({}), Err(http_error(reqwest::StatusCode::FORBIDDEN))),
    ]
}

fn denied_source(further: impl IntoIterator<Item = Exchange>) -> Fixture {
    let exchanges = rejected_models().into_iter().chain(rejected_models()).chain(further);
    Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(exchanges.collect())
    }
}

async fn advance_denial_clock(cache: &UsageCache, seconds: u64) {
    let elapsed = Duration::from_secs(seconds);
    advance_cache(cache, elapsed).await;
    if let Some(at) = cache.schedule.lock().await.last_refresh_attempt.as_mut() {
        *at -= elapsed;
    }
}

#[tokio::test]
async fn lane_a_0917_gemini_repeated_forbidden_reports_denied() {
    let source = denied_source([]);
    let row = UsageCache::default().fetch_with(&source, before_expiry, false).await;
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.posts.load(Ordering::Relaxed), 4);
    assert_ne!(row.state, UsageRowState::WaitForCli);
    assert_eq!(row.error_code.as_deref(), Some(DENIAL_CODE));
    assert!(!row.needs_relogin);
    source.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_limits_background_probes_even_after_token_renewal() {
    let source = denied_source([]);
    let renewed = Fixture {
        credentials: Ok(br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-18T18:00:00Z"},"id_token_email":"agy@example.test"}"#),
        refresh_result: Some(RefreshOutcome::Success),
        ..Fixture::new(rejected_models().into())
    };
    let cache = UsageCache::default();
    let started = utc("2026-11-18T15:00:00Z");
    cache.fetch_with(&source, || started, false).await;
    source.assert_finished();

    let mut previous = 0;
    for seconds in [155, 720, 1200, 1795, 1805] {
        advance_denial_clock(&cache, seconds - previous).await;
        previous = seconds;
        let now = || started + chrono::TimeDelta::seconds(seconds as i64);
        let row = cache.fetch_with(&renewed, now, false).await;
        let expected_posts = if seconds < 1800 { 0 } else { 2 };
        assert_eq!(renewed.posts.load(Ordering::Relaxed), expected_posts, "{seconds}s");
        assert_eq!(row.error_code.as_deref(), Some(DENIAL_CODE));
        assert_eq!(renewed.refreshes.load(Ordering::Relaxed), 0, "{seconds}s");
    }
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    renewed.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_keeps_denial_at_local_expiry_without_running_agy() {
    let source = denied_source([]);
    let cache = UsageCache::default();
    cache.fetch_with(&source, before_expiry, false).await;
    advance_denial_clock(&cache, 7200).await;
    let after_expiry = || utc("2026-11-18T17:01:50Z");
    let snapshot = cache.snapshot().unwrap();
    let row = cache.fetch_with(&source, after_expiry, false).await;
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.posts.load(Ordering::Relaxed), 4);
    assert_eq!(row.error_code.as_deref(), Some(DENIAL_CODE));
    assert!(!snapshot.expired_since_fetch(after_expiry()));
    assert_eq!(snapshot.report_at(after_expiry()).1.error_code.as_deref(), Some(DENIAL_CODE));
    source.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_explicit_probe_obeys_the_request_interval_and_429() {
    let limited = http_error(reqwest::StatusCode::TOO_MANY_REQUESTS);
    let source = denied_source(
        [load(Err(limited))].into_iter().chain(rejected_models())
    );
    let cache = UsageCache::default();
    let started = utc("2026-11-18T15:00:00Z");
    cache.fetch_with(&source, || started, false).await;
    cache.fetch_with(&source, || started, true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 4);

    advance_denial_clock(&cache, 155).await;
    let limited_at = started + chrono::TimeDelta::seconds(155);
    let paused = cache.fetch_with(&source, || limited_at, true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 5);
    assert_eq!(paused.error_code.as_deref(), Some("usage.error.rate_limited"));
    assert_eq!(paused.retry_at, Some((limited_at + chrono::TimeDelta::seconds(300)).to_rfc3339()));

    advance_denial_clock(&cache, 155).await;
    let before_resume = || limited_at + chrono::TimeDelta::seconds(155);
    for explicit in [false, true] {
        let row = cache.fetch_with(&source, before_resume, explicit).await;
        assert_eq!(row.retry_at, paused.retry_at);
        assert_eq!(source.posts.load(Ordering::Relaxed), 5);
    }
    advance_denial_clock(&cache, 150).await;
    let resumed = cache.fetch_with(&source, || limited_at + chrono::TimeDelta::seconds(305), true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 7);
    assert_eq!(resumed.error_code.as_deref(), Some(DENIAL_CODE));
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    source.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_429_after_recovery_keeps_the_normal_resume_time() {
    let limited = http_error(reqwest::StatusCode::TOO_MANY_REQUESTS);
    let source = Fixture {
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        refresh_result: Some(RefreshOutcome::Success),
        ..Fixture::new(rejected_models().into_iter().chain([
            load(Err(limited)),
            load(Ok(json!({}))),
            (FETCH_MODELS, json!({}), Err(http_error(reqwest::StatusCode::FORBIDDEN))),
        ]).collect())
    };
    let cache = UsageCache::default();
    let started = utc("2026-11-18T15:00:00Z");
    let paused = cache.fetch_with(&source, || started, false).await;
    assert_eq!(paused.error_code.as_deref(), Some("usage.error.rate_limited"));
    assert_eq!(paused.retry_at, Some((started + chrono::TimeDelta::seconds(300)).to_rfc3339()));

    advance_denial_clock(&cache, 605).await;
    let resumed = cache.fetch_with(&source, || started + chrono::TimeDelta::seconds(605), false).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 5);
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(resumed.error_code.as_deref(), Some(DENIAL_CODE));
    source.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_changed_email_is_probed_without_waiting_for_denial() {
    let other = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-18T16:01:50Z"},"id_token_email":"other@example.test"}"#;
    for explicit in [false, true] {
        let source = denied_source([]);
        let cache = UsageCache::default();
        cache.fetch_with(&source, before_expiry, false).await;
        let changed = Fixture {
            credentials: Ok(other),
            ..Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))])
        };
        let row = cache.fetch_with(&changed, before_expiry, explicit).await;
        assert_eq!(changed.posts.load(Ordering::Relaxed), 2, "explicit={explicit}");
        assert_eq!(row.email.as_deref(), Some("other@example.test"));
        assert_eq!(row.state, UsageRowState::Ok);
        changed.assert_finished();
        source.assert_finished();
    }
}

#[tokio::test]
async fn lane_fa_gemini_retries_cooldown_skipped_recovery_for_changed_email() {
    let other = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-18T18:00:00Z"},"id_token_email":"other@example.test"}"#;
    let renewed = br#"{"token":{"access_token":"fixture-access","expiry":"2026-11-18T19:00:00Z"},"id_token_email":"other@example.test"}"#;
    let started = utc("2026-11-18T15:00:00Z");
    for (explicit, retry_at) in [(true, 605), (false, 1815)] {
        let cache = UsageCache::default();
        let original = denied_source([]);
        cache.fetch_with(&original, || started, false).await;
        assert_eq!(original.refreshes.load(Ordering::Relaxed), 1);
        original.assert_finished();

        let changed = Fixture {
            credentials: Ok(other),
            refreshed_credentials: Some(renewed),
            refresh_result: Some(RefreshOutcome::Success),
            ..Fixture::new((0..3).flat_map(|_| rejected_models()).collect())
        };
        advance_denial_clock(&cache, 10).await;
        let first = cache.fetch_with(&changed, || started + chrono::TimeDelta::seconds(10), false).await;
        assert_eq!(first.email.as_deref(), Some("other@example.test"));
        assert_eq!(first.error_code.as_deref(), Some(DENIAL_CODE));
        assert_eq!(changed.posts.load(Ordering::Relaxed), 2);
        assert_eq!(changed.refreshes.load(Ordering::Relaxed), 0);

        advance_denial_clock(&cache, retry_at - 10).await;
        let retry = started + chrono::TimeDelta::seconds(retry_at as i64);
        let row = cache.fetch_with(&changed, || retry, explicit).await;
        assert_eq!(row.error_code.as_deref(), Some(DENIAL_CODE));
        assert_eq!(changed.posts.load(Ordering::Relaxed), 4);
        assert_eq!(changed.refreshes.load(Ordering::Relaxed), 1, "explicit={explicit}");

        advance_denial_clock(&cache, 1795).await;
        cache.fetch_with(&changed, || retry + chrono::TimeDelta::seconds(1795), false).await;
        assert_eq!(changed.posts.load(Ordering::Relaxed), 4);
        advance_denial_clock(&cache, 10).await;
        cache.fetch_with(&changed, || retry + chrono::TimeDelta::seconds(1805), false).await;
        assert_eq!(changed.posts.load(Ordering::Relaxed), 6);
        assert_eq!(changed.refreshes.load(Ordering::Relaxed), 1);
        changed.assert_finished();
    }
}

#[tokio::test]
async fn lane_fa2_gemini_same_login_expiry_recovery_counts_before_first_denial() {
    let source = Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(rejected_models().into_iter().chain(rejected_models()).collect())
    };
    let cache = UsageCache::default();
    let first = cache.fetch_with(&source, at_expiry, false).await;
    assert_eq!(first.email.as_deref(), Some("agy@example.test"));
    assert_eq!(first.error_code.as_deref(), Some(DENIAL_CODE));
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(source.posts.load(Ordering::Relaxed), 2);

    advance_denial_clock(&cache, 1805).await;
    let next = cache.fetch_with(&source, || at_expiry() + chrono::TimeDelta::seconds(1805), false).await;
    assert_eq!(next.error_code.as_deref(), Some(DENIAL_CODE));
    assert_eq!(source.posts.load(Ordering::Relaxed), 4);
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    source.assert_finished();
}

#[tokio::test]
async fn lane_fa_gemini_empty_denied_probe_keeps_manual_request_interval() {
    let empty_probe = || [load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(json!({"models": {}})))];
    let source = denied_source(empty_probe().into_iter().chain(empty_probe()));
    let cache = UsageCache::default();
    let started = utc("2026-11-18T15:00:00Z");
    cache.fetch_with(&source, || started, false).await;

    advance_denial_clock(&cache, 155).await;
    let probe_time = started + chrono::TimeDelta::seconds(155);
    let row = cache.fetch_with(&source, || probe_time, true).await;
    assert_eq!(row.error_code.as_deref(), Some("usage.error.gemini_no_usage"));
    assert_eq!(source.posts.load(Ordering::Relaxed), 6);

    cache.fetch_with(&source, || probe_time, true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 6);
    advance_denial_clock(&cache, 145).await;
    cache.fetch_with(&source, || probe_time + chrono::TimeDelta::seconds(145), true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 6);
    advance_denial_clock(&cache, 10).await;
    cache.fetch_with(&source, || probe_time + chrono::TimeDelta::seconds(155), true).await;
    assert_eq!(source.posts.load(Ordering::Relaxed), 8);
    assert_eq!(source.refreshes.load(Ordering::Relaxed), 1);
    source.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_manual_refresh_can_run_agy_for_expiry_but_keeps_the_gate() {
    let source = Fixture::new(rejected_models().into());
    let cache = UsageCache::default();
    cache.fetch_with(&source, before_expiry, false).await;
    let refresh = Fixture {
        refresh_result: Some(RefreshOutcome::Success),
        refreshed_credentials: Some(REFRESHED_CREDENTIAL),
        ..Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))])
    };
    cache.fetch_with(&refresh, at_expiry, true).await;
    assert_eq!(refresh.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(refresh.posts.load(Ordering::Relaxed), 0);

    advance_denial_clock(&cache, 155).await;
    let row = cache.fetch_with(&refresh, || at_expiry() + chrono::TimeDelta::seconds(155), true).await;
    assert_eq!(row.state, UsageRowState::Ok);
    assert_eq!(refresh.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(refresh.posts.load(Ordering::Relaxed), 2);
    refresh.assert_finished();
}

#[tokio::test]
async fn lane_a_0917_gemini_success_clears_the_denial_for_the_same_email() {
    let source = denied_source([]);
    let cache = UsageCache::default();
    let started = utc("2026-11-18T15:00:00Z");
    cache.fetch_with(&source, || started, false).await;
    advance_denial_clock(&cache, 1805).await;
    let recovered = Fixture {
        credentials: Ok(REFRESHED_CREDENTIAL),
        ..Fixture::new(vec![load(Ok(json!({}))), (FETCH_MODELS, json!({}), Ok(default_models()))])
    };
    let row = cache.fetch_with(&recovered, || started + chrono::TimeDelta::seconds(1805), false).await;
    assert_eq!(row.state, UsageRowState::Ok);
    recovered.assert_finished();

    advance_denial_clock(&cache, 155).await;
    let denied_again = Fixture {
        credentials: Ok(REFRESHED_CREDENTIAL),
        ..denied_source([])
    };
    let row = cache.fetch_with(&denied_again, || started + chrono::TimeDelta::seconds(1960), false).await;
    assert_eq!(denied_again.posts.load(Ordering::Relaxed), 4);
    assert_eq!(denied_again.refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(row.error_code.as_deref(), Some(DENIAL_CODE));
    denied_again.assert_finished();
    source.assert_finished();
}

/// agy itself reads these two methods on the daily host with the same consumer
/// login (its own logs: 198 loadCodeAssist and 148 fetchAvailableModels there,
/// none on cloudcode-pa, 2026-12-02). mycmux asked the production host and was
/// refused with 403, so the usage row never showed a number.
#[test]
fn gemini_quota_methods_use_the_host_agy_uses() {
    assert_eq!(quota_url(LOAD_PROJECT), "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
    assert_eq!(quota_url(FETCH_MODELS), "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
}

/// With the real login (2026-12-03) the daily host answered 403 to
/// fetchAvailableModels until the request carried an `antigravity/` User-Agent;
/// with it, loadCodeAssist returned the project and all three groups had quota.
#[test]
fn gemini_quota_requests_identify_as_antigravity() {
    assert_eq!(client_user_agent("windows", "x86_64"), "antigravity/1.5.22 windows/amd64");
    assert_eq!(client_user_agent("macos", "aarch64"), "antigravity/1.5.22 darwin/arm64");
    assert!(client_user_agent(std::env::consts::OS, std::env::consts::ARCH).starts_with("antigravity/"));
}

/// Real check, run only by name on a Windows PC signed in to agy:
/// asks the same two methods agy asks with the signed-in login and prints
/// only the HTTP outcome and the quota group names (never the token,
/// account or project).
#[cfg(windows)]
#[tokio::test]
#[ignore = "uses the real agy login and network"]
async fn real_agy_login_reads_quota_from_the_host_agy_uses() {
    let credentials = Antigravity.credentials().unwrap_or_else(|_| panic!("agy login unreadable"));
    let windows = fetch_windows(&Antigravity, &credentials.token, &Utc::now).await;
    match &windows {
        Ok(rows) => println!("REAL_GEMINI_QUOTA ok groups={:?}", rows.iter().map(|row| row.key.as_str()).collect::<Vec<_>>()),
        Err(error) => println!("REAL_GEMINI_QUOTA error={error:?}"),
    }
    assert!(windows.is_ok_and(|rows| !rows.is_empty()));
}

/// Shape of `agy usage --json` (agy 1.5.22, 2026-12-03, Google AI Ultra login;
/// descriptions shortened). agy's /quota shows the same four limits.
const AGY_USAGE: &str = r#"{
  "conversation_id": "", "status": "SUCCESS", "response": "text form",
  "command": {"name": "usage", "data": {"description": "shared limits", "groups": [
    {"name": "Gemini Models", "description": "Gemini 4", "buckets": [
      {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
       "remaining_fraction": 0.9011790156364441, "reset_time": "2026-12-09T00:14:26Z"},
      {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h",
       "remaining_fraction": 1, "reset_time": "2026-12-03T06:06:46Z"}]},
    {"name": "Claude and GPT models", "description": "Claude", "buckets": [
      {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
       "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"},
      {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h",
       "remaining_fraction": 0.25, "reset_time": "2026-12-03T07:00:00Z"}]}]}}
}"#;

struct AgyUsageFixture(Result<&'static str, UsageError>);

impl Source for AgyUsageFixture {
    fn credentials(&self) -> Result<Credentials, UsageError> {
        parse_credentials(CREDENTIAL)
    }

    async fn post(&self, _method: &'static str, _token: &str, _body: Value) -> Result<Value, UsageError> {
        panic!("with agy installed, usage comes from agy usage, not the per-model quotas");
    }

    fn usage_program(&self) -> Option<PathBuf> {
        Some(PathBuf::from("agy-fixture"))
    }

    async fn usage_report(&self, program: &Path, timeout: Duration) -> Result<Vec<u8>, UsageError> {
        assert_eq!(program, Path::new("agy-fixture"));
        assert_eq!(timeout, Duration::from_secs(60));
        self.0.map(|text| text.as_bytes().to_vec())
    }
}

/// The HTTP per-model quotas read 0% for every group on an Ultra login while
/// agy's /quota showed the Gemini weekly limit 10% used (2026-12-03). The row
/// now carries agy's own limits, each group week first (as /quota shows them).
#[tokio::test]
async fn gemini_row_shows_the_limits_agy_usage_reports() {
    let row = UsageCache::default().fetch_with(&AgyUsageFixture(Ok(AGY_USAGE)), before_expiry, true).await;
    assert_eq!(row.state, UsageRowState::Ok);
    assert_eq!(row.email.as_deref(), Some("agy@example.test"));
    assert!(row.five_hour.is_none() && row.seven_day.is_none());
    let windows: Vec<_> = row.model_windows.iter()
        .map(|named| (named.key.as_str(), (named.window.pct * 1e6).round() / 1e6, named.window.resets_at.as_str()))
        .collect();
    assert_eq!(windows, vec![
        ("Gemini 7d", 9.882098, "2026-12-09T00:14:26+00:00"),
        ("Gemini 5h", 0.0, "2026-12-03T06:06:46+00:00"),
        ("Claude 7d", 0.0, ""),
        ("Claude 5h", 75.0, "2026-12-03T07:00:00+00:00"),
    ]);
}

#[test]
fn agy_usage_groups_read_week_first_whatever_order_agy_lists() {
    let report = AGY_USAGE.replace("\"window\": \"weekly\"", "\"window\": \"tmp\"")
        .replace("\"window\": \"5h\"", "\"window\": \"weekly\"")
        .replace("\"window\": \"tmp\"", "\"window\": \"5h\"");
    let keys: Vec<_> = parse_agy_usage(report.as_bytes()).unwrap().into_iter().map(|named| named.key).collect();
    assert_eq!(keys, ["Gemini 7d", "Gemini 5h", "Claude 7d", "Claude 5h"]);
}

#[tokio::test]
async fn a_failed_agy_usage_is_a_fetch_error_not_zero_usage() {
    let row = UsageCache::default().fetch_with(&AgyUsageFixture(Err(UsageError::Fetch)), before_expiry, true).await;
    assert_eq!(row.error_code.as_deref(), Some("usage.error.gemini_fetch"));
    assert!(row.model_windows.is_empty());
    assert_eq!(parse_agy_usage(br#"{"status": "ERROR"}"#).unwrap_err(), UsageError::Fetch);
    assert_eq!(parse_agy_usage(br#"{"status": "SUCCESS", "command": {"data": {"groups": []}}}"#).unwrap_err(), UsageError::NoUsage);
}
