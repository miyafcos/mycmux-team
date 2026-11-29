use super::*;
use crate::usage::reset_tickets::{fake_http_sequence, fake_http_sequence_with_headers};
use crate::util::atomic_write::AtomicWrite;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::path::{Component, Path};
use std::time::Duration;

const ISSUED: i64 = 1_797_000_000;
const SIX_HOURS: i64 = 6 * 60 * 60;
const DUE: i64 = ISSUED + SIX_HOURS - 30 * 60;
const SLOT: &str = "https://auth.x.ai::fixture";
const ORIGINAL: &str = "synthetic-original/+&";
const ROTATED: &str = "synthetic-rotated";

#[derive(Clone)]
pub(super) struct TestScope {
    root: PathBuf,
    endpoint: String,
}

impl TestScope {
    pub(super) fn unconfigured() -> Self {
        Self { root: PathBuf::new(), endpoint: String::new() }
    }

    pub(super) fn check(&self, paths: &GrokPaths, base: &Path, endpoint: &str) {
        let url = reqwest::Url::parse(endpoint).expect("a test token URL");
        assert!(endpoint == self.endpoint && url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1") && url.port().is_some()
            && url.path() == "/token" && url.query().is_none() && url.fragment().is_none()
            && url.username().is_empty() && url.password().is_none(),
            "Grok test token endpoint must be the fixture loopback server");
        assert!(base == self.root.join("app-data") && paths.auth == self.root.join("cli/auth.json")
            && paths.lock == self.root.join("cli/auth.json.lock")
            && !self.root.components().any(|component| matches!(component,
                Component::Normal(name) if name.eq_ignore_ascii_case(".grok"))),
            "Grok test paths must stay inside the owned temporary fixture");
        for path in [self.root.as_path(), &self.root.join("cli"), base, &paths.auth, &paths.lock,
            &base.join(state::ATTEMPT_FILE), &base.join(state::RECOVERY_FILE),
            &base.join("logs"), &base.join("logs/grok-keepalive.log")] {
            match fs::symlink_metadata(path) {
                Ok(meta) => {
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        assert_eq!(meta.file_attributes() & 0x400, 0, "test reparse point");
                    }
                    assert!(!meta.file_type().is_symlink(), "test symbolic link");
                    assert!(path.canonicalize().unwrap().starts_with(&self.root), "test path escape");
                }
                Err(err) => assert_eq!(err.kind(), std::io::ErrorKind::NotFound),
            }
        }
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    paths: GrokPaths,
    base: PathBuf,
    scope: TestScope,
}

impl Fixture {
    fn new(origin: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let base = root.join("app-data");
        fs::create_dir_all(base.join("logs")).unwrap();
        fs::create_dir(root.join("cli")).unwrap();
        let paths = GrokPaths { auth: root.join("cli/auth.json"), lock: root.join("cli/auth.json.lock") };
        let scope = TestScope { root, endpoint: format!("{origin}/token") };
        Self { _dir: dir, paths, base, scope }
    }

    fn worker(&self) -> Keepalive {
        test_worker(&self.paths, &self.base, self.scope.clone())
    }

    fn put_auth(&self, issue: i64, refresh: &str) {
        fs::write(&self.paths.auth, auth(issue, refresh)).unwrap();
    }

    fn marker(&self) -> PathBuf {
        self.base.join("grok-keepalive.json")
    }

    fn log(&self) -> PathBuf {
        self.base.join("logs/grok-keepalive.log")
    }
}

fn test_worker(paths: &GrokPaths, base: &Path, safety: TestScope) -> Keepalive {
    Keepalive {
        endpoint: safety.endpoint.clone(), safety,
        ..Keepalive::production(paths.clone(), base.to_path_buf(), http_client().unwrap())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FixtureOutcome {
    Rejected,
    Unsupported,
    Paused,
}

pub(crate) struct FixtureWorker(Keepalive);

impl FixtureWorker {
    pub(crate) fn new(root: &Path, base: &Path, paths: &GrokPaths, origin: &str) -> Self {
        let safety = TestScope { root: root.to_path_buf(), endpoint: format!("{origin}/token") };
        Self(test_worker(paths, base, safety))
    }

    pub(crate) async fn evaluate(&mut self, now: i64) -> FixtureOutcome {
        match self.0.tick(now).await {
            Outcome::Rejected => FixtureOutcome::Rejected,
            Outcome::Unsupported => FixtureOutcome::Unsupported,
            Outcome::Paused => FixtureOutcome::Paused,
            outcome => panic!("Unexpected Grok fixture result: {outcome:?}"),
        }
    }
}

// Use the same authenticated file, worker, and network guards in the usage
// command fixture. The caller retains its TempDir for the whole evaluation.
pub(crate) async fn evaluate_fixture(
    root: &Path, base: &Path, paths: &GrokPaths, origin: &str, now: i64,
) -> FixtureOutcome {
    FixtureWorker::new(root, base, paths, origin).evaluate(now).await
}

fn timestamp(at: i64) -> String {
    DateTime::<Utc>::from_timestamp(at, 0).unwrap().to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn jwt(issue: i64) -> String {
    jwt_for(issue, "fixture-user")
}

fn jwt_for(issue: i64, user: &str) -> String {
    let claims = json!({"sub":user, "iat": issue, "exp": issue + SIX_HOURS});
    format!("e30.{}.fixture", URL_SAFE_NO_PAD.encode(claims.to_string()))
}

fn auth(issue: i64, refresh: &str) -> String {
    json!({(SLOT): {
        "key": jwt(issue), "oidc_client_id": "fixture-client", "user_id": "fixture-user",
        "expires_at": timestamp(issue + SIX_HOURS), "refresh_token": refresh,
        "auth_mode": "oauth", "oidc_issuer": "https://auth.x.ai", "extra": "retain",
    }}).to_string()
}

fn success(issue: i64, refresh: &str) -> String {
    json!({"access_token": jwt(issue), "refresh_token": refresh, "expires_in": SIX_HOURS}).to_string()
}

async fn requests(server: tokio::task::JoinHandle<Vec<String>>) -> Vec<String> {
    tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap()
}

#[tokio::test]
async fn lane_b_grok_renews_at_thirty_minutes_and_persists_matching_expiry() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();

    assert_eq!(worker.tick(DUE - 1).await, Outcome::Idle);
    assert_eq!(worker.tick(DUE).await, Outcome::Applied);
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Idle);

    let calls = requests(server).await;
    assert_eq!(calls.len(), 1);
    assert!(calls[0].starts_with("POST /token "));
    assert!(calls[0].contains("refresh_token=synthetic-original%2F%2B%26"));
    let fresh: Value = serde_json::from_str(&fs::read_to_string(&fixture.paths.auth).unwrap()).unwrap();
    assert_eq!(fresh[SLOT]["key"], jwt(DUE));
    assert_eq!(fresh[SLOT]["refresh_token"], ROTATED);
    assert_eq!(fresh[SLOT]["expires_at"], timestamp(DUE + SIX_HOURS));
    assert_eq!(fresh[SLOT]["extra"], "retain");
}

#[tokio::test]
async fn lane_b_grok_first_tick_after_sleep_runs_one_update_and_logs_only_time_and_result() {
    let resume = ISSUED + 25 * 60 * 60;
    let (origin, server) = fake_http_sequence(vec![(200, success(resume, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(resume).await, Outcome::Applied);
    assert_eq!(worker.tick(resume + 20).await, Outcome::Idle);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(fixture.log()).unwrap(), format!("{} grok_refresh_applied\n", timestamp(resume)));
    let marker = fs::read_to_string(fixture.marker()).unwrap();
    assert!(!marker.contains(ORIGINAL) && !marker.contains(ROTATED) && !marker.contains(&jwt(resume)));
}

#[tokio::test]
async fn lane_b_grok_leaves_cli_lock_owner_alone_and_reads_the_newer_file() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE + 60, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let cli = File::options().read(true).write(true).create_new(true).open(&fixture.paths.lock).unwrap();
    cli.try_lock().unwrap();
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Busy);
    assert!(!fixture.marker().exists());

    fixture.put_auth(ISSUED + 60, "synthetic-cli-fresh");
    drop(cli);
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Idle);
    assert_eq!(worker.tick(DUE + 60).await, Outcome::Applied);
    let calls = requests(server).await;
    assert_eq!(calls.len(), 1);
    assert!(calls[0].contains("refresh_token=synthetic-cli-fresh"));
}

#[tokio::test]
async fn lane_b_grok_invalid_grant_pauses_same_generation_even_after_restart() {
    let (origin, server) = fake_http_sequence(vec![
        (400, json!({"error":"invalid_grant", "error_description":"synthetic-upstream-detail"}).to_string()),
        (200, success(DUE + 360, ROTATED)),
    ]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Rejected);
    assert_eq!(worker.tick(DUE + 180).await, Outcome::Paused);
    drop(worker);
    let mut restarted = fixture.worker();
    assert_eq!(restarted.tick(DUE + 200).await, Outcome::Paused);
    let rejected = AuthFile::read(&fixture.paths).unwrap();
    assert_eq!(attempt_notice(&fixture.base, &rejected, DUE + 200), Some(LoginNotice::Relogin));
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    let diary = fs::read_to_string(fixture.log()).unwrap();
    assert_eq!(diary, format!("{} grok_refresh_rejected\n", timestamp(DUE)));

    fixture.put_auth(ISSUED + 360, "synthetic-new-login");
    let live = AuthFile::read(&fixture.paths).unwrap();
    assert_eq!(attempt_notice(&fixture.base, &live, DUE + 360), None);
    assert_eq!(restarted.tick(DUE + 360).await, Outcome::Applied);
    let calls = requests(server).await;
    assert_eq!(calls.len(), 2);
    assert!(calls[1].contains("refresh_token=synthetic-new-login"));
}

#[tokio::test]
async fn lane_b_grok_unconfirmed_response_is_not_resent() {
    let (origin, server) = fake_http_sequence(vec![(500, "{}".into())]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Unconfirmed);
    assert_eq!(fixture.worker().tick(DUE + 180).await, Outcome::Paused);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_b_grok_rejected_after_a_long_gap_reports_the_sleep_message() {
    let resume = ISSUED + 25 * 60 * 60;
    let (origin, server) = fake_http_sequence(vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    let first_check = Instant::now();
    assert_eq!(worker.tick_at(ISSUED, first_check).await, Outcome::Idle);
    assert_eq!(
        worker.tick_at(resume, first_check + Duration::from_secs((resume - ISSUED) as u64)).await,
        Outcome::Rejected,
    );
    let file = AuthFile::read(&fixture.paths).unwrap();
    assert_eq!(attempt_notice(&fixture.base, &file, resume), Some(LoginNotice::ReloginAfterSleep));
    assert_eq!(requests(server).await.len(), 1);
}

#[tokio::test]
async fn lane_b_grok_applies_expiry_when_the_response_keeps_the_refresh_token() {
    let body = json!({"access_token": jwt(DUE), "expires_in": SIX_HOURS}).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, body)]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    let current: Value = serde_json::from_slice(&fs::read(&fixture.paths.auth).unwrap()).unwrap();
    assert_eq!(current[SLOT]["key"], jwt(DUE));
    assert_eq!(current[SLOT]["refresh_token"], ORIGINAL);
    assert_eq!(current[SLOT]["expires_at"], timestamp(DUE + SIX_HOURS));
}

#[tokio::test]
async fn lane_b_grok_unsupported_stops_this_worker_and_is_logged_once() {
    let (origin, server) = fake_http_sequence(vec![
        (415, "{}".into()), (200, success(DUE + 120, ROTATED)),
    ]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Unsupported);
    assert_eq!(worker.tick(DUE + 60).await, Outcome::Paused);
    assert_eq!(fs::read_to_string(fixture.log()).unwrap(), format!("{} grok_refresh_unsupported\n", timestamp(DUE)));
    assert_eq!(fixture.worker().tick(DUE + 120).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);
}

#[tokio::test]
async fn lane_b_grok_honors_retry_after_for_a_definitive_rate_limit() {
    let (origin, server) = fake_http_sequence_with_headers(vec![
        (429, "Retry-After: 900\r\n".into(), "{}".into()),
        (200, String::new(), success(DUE + 900, ROTATED)),
    ]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Paused);
    assert_eq!(fixture.worker().tick(DUE + 899).await, Outcome::Paused);
    assert_eq!(fixture.worker().tick(DUE + 900).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);
}

#[tokio::test]
async fn lane_b_grok_compare_and_swap_refuses_an_external_change_in_flight() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fixture = Fixture::new(&format!("http://{}", listener.local_addr().unwrap()));
    fixture.put_auth(ISSUED, ORIGINAL);
    let paths = fixture.paths.clone();
    let replacement = auth(DUE, "synthetic-external-change");
    let expected = replacement.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0u8; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        let separate = File::options().read(true).write(true).open(&paths.lock).unwrap();
        assert!(separate.try_lock().is_err());
        fs::write(&paths.auth, replacement).unwrap();
        let body = success(DUE, ROTATED);
        let header = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        stream.write_all(header.as_bytes()).await.unwrap();
        stream.write_all(body.as_bytes()).await.unwrap();
    });
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Conflict);
    tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), expected);
    assert!(!fs::read_to_string(fixture.log()).unwrap().contains("grok_refresh_applied"));
}

#[tokio::test]
async fn lane_b_grok_empty_cli_file_does_not_create_an_attempt() {
    let (origin, server) = fake_http_sequence(vec![]).await;
    let fixture = Fixture::new(&origin);
    fs::write(&fixture.paths.auth, "{}").unwrap();
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Idle);
    assert!(requests(server).await.is_empty());
    assert!(!fixture.marker().exists());
    assert!(!fixture.log().exists());
}

#[tokio::test]
#[should_panic(expected = "Grok test paths must stay inside the owned temporary fixture")]
async fn lane_b_grok_guard_refuses_real_home_path_before_reading() {
    let (origin, _server) = fake_http_sequence(vec![]).await;
    let fixture = Fixture::new(&origin);
    let mut worker = fixture.worker();
    worker.paths.auth = dirs::home_dir().unwrap().join(".grok/auth.json");
    worker.tick(DUE).await;
}

#[tokio::test]
#[should_panic(expected = "Grok test token endpoint must be the fixture loopback server")]
async fn lane_b_grok_guard_refuses_real_token_endpoint_before_network() {
    let (origin, _server) = fake_http_sequence(vec![]).await;
    let fixture = Fixture::new(&origin);
    let mut worker = fixture.worker();
    worker.endpoint = crate::usage::refresh::GROK_TOKEN_URL.to_string();
    worker.tick(DUE).await;
}

#[test]
fn lane_b_grok_off_switch_disables_startup() {
    assert!(!enabled(Some(OsStr::new("off"))));
    assert!(enabled(None));
}

fn auth_for(user: &str, issue: i64, refresh: &str) -> String {
    let mut document: Value = serde_json::from_str(&auth(issue, refresh)).unwrap();
    let entry = document[SLOT].as_object_mut().unwrap();
    entry.insert("key".into(), jwt_for(issue, user).into());
    entry.insert("user_id".into(), user.into());
    document.to_string()
}

async fn idle_listener() -> (String, tokio::net::TcpListener) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    (format!("http://{}", listener.local_addr().unwrap()), listener)
}

async fn no_request(listener: &tokio::net::TcpListener) {
    assert!(tokio::time::timeout(Duration::from_millis(80), listener.accept()).await.is_err());
}

#[test]
fn lane_fb_startup_respects_custom_auth_paths_and_the_off_switch() {
    let enabled = |env: &[(&str, &str)]| {
        let snapshot: Vec<_> = env.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect();
        enabled_for_environment(&snapshot)
    };
    assert!(enabled(&[]));
    assert!(enabled(&[("GROK_HOME", ""), ("grok_auth_path", "")]));
    assert!(!enabled(&[("GROK_HOME", "synthetic-home")]));
    assert!(!enabled(&[("gRoK_aUtH_pAtH", "synthetic-auth")]));
    assert!(!enabled(&[("mycmux_grok_keepalive", "off")]));
}

#[tokio::test]
async fn lane_fb_auth_preserves_unrelated_bytes() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    let template = r#"  {
  "z": {"big": 18446744073709551635, "decimal": 0.0100000023456789123000},
  "https://auth.x.ai::fixture" : {
    "key" : "ACCESS", "auth_mode":"oauth", "user_id":"fixture-user",
    "refresh_token" : "REFRESH", "extra": [ 90071992547409931, 2.1e+10 ],
    "oidc_issuer":"https://auth.x.ai/", "expires_at" : "EXPIRY", "oidc_client_id":"fixture-client"
  },
  "a": [false, {"nested":true}]
}  "#;
    let format = |issue, refresh| template.replace("ACCESS", &jwt(issue))
        .replace("REFRESH", refresh).replace("EXPIRY", &timestamp(issue + SIX_HOURS));
    fs::write(&fixture.paths.auth, format(ISSUED, ORIGINAL)).unwrap();
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), format(DUE, ROTATED));
}

#[tokio::test]
async fn lane_fb_duplicate_auth_members_prevent_post_and_write() {
    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    let original = auth(ISSUED, ORIGINAL);
    for poisoned in [
        original.replacen("\"extra\":\"retain\"", "\"extra\":{\"meta\":1,\"meta\":2}", 1),
        original.replacen("\"extra\":\"retain\"", "\"refresh\\u005ftoken\":\"another\"", 1),
        format!("{{\"{SLOT}\":{{}},{}", &original[1..]),
    ] {
        assert_ne!(original, poisoned);
        fs::write(&fixture.paths.auth, &poisoned).unwrap();
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Idle);
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), poisoned);
        assert!(!fixture.marker().exists());
    }
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb_readers_share_refreshed_entry() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    let mut doc: Value = serde_json::from_str(&auth(ISSUED, ORIGINAL)).unwrap();
    doc["auxiliary"] = json!({"key": jwt_for(ISSUED, "auxiliary-user"), "user_id": "auxiliary-user"});
    fs::write(&fixture.paths.auth, doc.to_string()).unwrap();

    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    let written = fs::read_to_string(&fixture.paths.auth).unwrap();
    let billing = crate::usage::credentials::grok_tokens(&written).unwrap();
    assert_eq!(billing.access_token, jwt(DUE));
    assert_eq!(billing.client_id, "fixture-client");
    let identity = grok::read_live_identity(&fixture.paths);
    assert!(identity.present && identity.error.is_none());
    assert_eq!(identity.identity_key.as_deref(), Some("fixture-user"));
}

#[tokio::test]
async fn lane_fb_unverified_issuer_and_scope_never_send() {
    let (origin, listener) = idle_listener().await;
    for (scope, issuer) in [
        (SLOT, None),
        (SLOT, Some(json!("https://other.example.test"))),
        (SLOT, Some(json!(false))),
        ("foreign::fixture", Some(json!("https://auth.x.ai"))),
    ] {
        let fixture = Fixture::new(&origin);
        let doc: Value = serde_json::from_str(&auth(ISSUED, ORIGINAL)).unwrap();
        let mut entry = doc[SLOT].as_object().unwrap().clone();
        entry.remove("oidc_issuer");
        if let Some(issuer) = issuer { entry.insert("oidc_issuer".into(), issuer); }
        let input = json!({(scope): entry}).to_string();
        fs::write(&fixture.paths.auth, &input).unwrap();
        let mut worker = fixture.worker();
        assert_eq!(worker.tick(DUE).await, Outcome::Idle);
        assert_eq!(worker.tick(DUE + 20).await, Outcome::Idle);
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), input);
        assert!(!fixture.marker().exists());
        assert_eq!(fs::read_to_string(fixture.log()).unwrap(),
            format!("{} grok_refresh_issuer_unverified\n", timestamp(DUE)));
    }
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb_success_for_a_different_subject_cannot_replace_auth() {
    let different_user = json!({"access_token":jwt_for(DUE, "different-user"), "refresh_token":ROTATED});
    let (origin, server) = fake_http_sequence(vec![(200, different_user.to_string())]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Unconfirmed);
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Paused);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fb_success_survives_clock_skew_and_has_monotonic_cooldown() {
    let first = json!({"access_token":jwt(DUE), "refresh_token":ROTATED, "expires_in":19});
    let next = success(DUE + 5 * 60 * 60, "synthetic-next-refresh");
    let (origin, server) = fake_http_sequence(vec![(200, first.to_string()), (200, next)]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let wall = DUE + 24 * 60 * 60;
    let start = Instant::now();
    let mut worker = fixture.worker();
    assert_eq!(worker.tick_at(wall, start).await, Outcome::Applied);
    let saved = fs::read_to_string(&fixture.paths.auth).unwrap();
    assert_eq!(crate::usage::credentials::grok_tokens(&saved).unwrap().access_token, jwt(DUE));
    assert_eq!(worker.tick_at(wall + 999_999, start + Duration::from_secs(20)).await, Outcome::Paused);
    assert_eq!(worker.tick_at(wall, start + Duration::from_secs(5 * 60 * 60 + 1)).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);
    let log = fs::read_to_string(fixture.log()).unwrap();
    assert_eq!(log.lines().filter(|line| line.ends_with("grok_refresh_clock_mismatch")).count(), 2);
}

#[tokio::test]
async fn lane_fb_failed_placement_retries_only_writing_the_received_response() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    worker.fail_auth_write = true;
    assert_ne!(worker.tick(DUE).await, Outcome::Applied);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert_eq!(requests(server).await.len(), 1);
    let (unused_origin, listener) = idle_listener().await;
    worker.endpoint = format!("{unused_origin}/token");
    worker.safety.endpoint = worker.endpoint.clone();
    let lock = grok::try_auth_lock(&fixture.paths).unwrap();
    worker.fail_auth_write = false;
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Busy);
    drop(lock);
    assert_eq!(worker.tick(DUE + 40).await, Outcome::Applied);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(DUE, ROTATED));
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb_pending_placement_yields_to_external_generation() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    worker.fail_auth_write = true;
    assert_ne!(worker.tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    let external = auth(DUE + 10, "synthetic-external");
    fs::write(&fixture.paths.auth, &external).unwrap();
    worker.fail_auth_write = false;
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Conflict);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), external);
}

#[tokio::test]
async fn lane_fb_stopped_issuance_survives_atomic_replacement() {
    let (origin, server) = fake_http_sequence(vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
    let mut fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Rejected);
    assert_eq!(requests(server).await.len(), 1);
    AtomicWrite::new("synthetic temp", "synthetic replace")
        .write_bytes(&fixture.paths.auth, auth(ISSUED, ORIGINAL).as_bytes()).unwrap();
    let (unused_origin, listener) = idle_listener().await;
    fixture.scope.endpoint = format!("{unused_origin}/token");
    assert_eq!(fixture.worker().tick(DUE + 20).await, Outcome::Paused);
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb_stopped_issuance_survives_a_b_a_switching() {
    let (origin, server) = fake_http_sequence(vec![
        (400, r#"{"error":"invalid_grant"}"#.into()),
        (500, "{}".into()),
    ]).await;
    let mut fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Rejected);
    fs::write(&fixture.paths.auth, auth_for("fixture-b", ISSUED, "synthetic-b")).unwrap();
    assert_eq!(fixture.worker().tick(DUE + 20).await, Outcome::Unconfirmed);
    assert_eq!(requests(server).await.len(), 2);

    fixture.put_auth(ISSUED, ORIGINAL);
    let (origin, listener) = idle_listener().await;
    fixture.scope.endpoint = format!("{origin}/token");
    let outcome = fixture.worker().tick(DUE + 40).await;
    no_request(&listener).await;
    assert_eq!(outcome, Outcome::Paused);
    let saved = AuthFile::read(&fixture.paths).unwrap();
    assert_eq!(attempt_notice(&fixture.base, &saved, DUE + 40), Some(LoginNotice::Relogin));
}

#[tokio::test]
async fn lane_fb_unreadable_state_is_preserved_and_only_blocks_current_issuance() {
    for unreadable in ["{broken", r#"{"version":999,"attempts":[]}"#] {
        let (origin, server) = fake_http_sequence(vec![(200, success(DUE + 20, ROTATED))]).await;
        let fixture = Fixture::new(&origin);
        fs::write(fixture.marker(), unreadable).unwrap();
        fixture.put_auth(ISSUED, ORIGINAL);
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Paused);
        let archives: Vec<_> = fs::read_dir(&fixture.base).unwrap().filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("grok-keepalive.json.unreadable-"))
            .collect();
        assert_eq!(archives.len(), 1);
        assert_eq!(fs::read_to_string(archives[0].path()).unwrap(), unreadable);
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Paused);
        fixture.put_auth(ISSUED + 20, "synthetic-relogin");
        assert_eq!(fixture.worker().tick(DUE + 20).await, Outcome::Applied);
        assert_eq!(requests(server).await.len(), 1);
        let entries = fs::read_to_string(fixture.log()).unwrap();
        assert_eq!(entries.lines().filter(|line| line.ends_with("grok_refresh_state_unreadable")).count(), 1);
    }
}

#[tokio::test]
async fn lane_fb_old_login_with_regular_evaluations_uses_normal_relogin_notice() {
    let (origin, server) = fake_http_sequence(vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
    let fixture = Fixture::new(&origin);
    let now = DUE + 25 * 60 * 60;
    let check = Instant::now();
    let mut worker = fixture.worker();
    assert_eq!(worker.tick_at(now - 20, check).await, Outcome::Idle);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(worker.tick_at(now, check + Duration::from_secs(20)).await, Outcome::Rejected);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(attempt_notice(&fixture.base, &AuthFile::read(&fixture.paths).unwrap(), now), Some(LoginNotice::Relogin));
}

#[tokio::test]
async fn lane_fb_measured_gap_over_ten_minutes_uses_sleep_notice() {
    for (gap, notice) in [(600, LoginNotice::Relogin), (601, LoginNotice::ReloginAfterSleep)] {
        let (origin, server) = fake_http_sequence(vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let mut worker = fixture.worker();
        let check = Instant::now();
        assert_eq!(worker.tick_at(DUE - gap, check).await, Outcome::Idle);
        assert_eq!(worker.tick_at(DUE, check + Duration::from_secs(gap as u64)).await, Outcome::Rejected);
        assert_eq!(requests(server).await.len(), 1);
        assert_eq!(attempt_notice(&fixture.base, &AuthFile::read(&fixture.paths).unwrap(), DUE), Some(notice));
    }
}

#[tokio::test]
async fn lane_fb_malformed_auth_causes_no_request_write_or_state() {
    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    let malformed = b"{invalid: [";
    fs::write(&fixture.paths.auth, malformed).unwrap();
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Idle);
    assert_eq!(fs::read(&fixture.paths.auth).unwrap(), malformed);
    assert!(!fixture.marker().exists() && !fixture.log().exists() && !fixture.paths.lock.exists());
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb_connection_refused_can_be_retried_after_backoff() {
    let (closed, listener) = idle_listener().await;
    drop(listener);
    let mut fixture = Fixture::new(&closed);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Paused);

    let (origin, server) = fake_http_sequence(vec![(200, success(DUE + 300, ROTATED))]).await;
    fixture.scope.endpoint = format!("{origin}/token");
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE + 299).await, Outcome::Paused);
    assert_eq!(worker.tick(DUE + 300).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
}


#[tokio::test]
async fn lane_fx_stalled_tls_connection_enters_backoff() {
    use tokio::io::AsyncReadExt;

    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    // Keep the token URL under the HTTP loopback guard. The loopback proxy
    // accepts TCP and reads the ClientHello without completing TLS.
    let proxy_url = format!("https://{}", listener.local_addr().unwrap());
    worker.client = http_client_builder()
        .proxy(reqwest::Proxy::http(proxy_url).unwrap())
        .build()
        .unwrap();
    let (finished, hold_open) = tokio::sync::oneshot::channel();
    let peer = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut hello = [0; 6];
        stream.read_exact(&mut hello).await.unwrap();
        assert_eq!((hello[0], hello[5]), (0x16, 0x01), "expected a TLS ClientHello");
        hold_open.await.unwrap();
    };
    let evaluate = async {
        let outcome = worker.tick(DUE).await;
        let _ = finished.send(());
        outcome
    };
    let (outcome, observed) = tokio::join!(
        evaluate, tokio::time::timeout(LOCK_BUDGET + Duration::from_secs(1), peer)
    );
    observed.expect("the TLS handshake must have stalled on loopback");
    no_request(&listener).await;
    assert_eq!(outcome, Outcome::Paused);
    let saved = AuthFile::read(&fixture.paths).unwrap();
    let history = History::read(&fixture.base).unwrap();
    assert!(matches!(history.get(&saved.grant.generation).unwrap().stage,
        Stage::Retry { after, delay: 300 } if after == DUE + 300));
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fx_post_timeout_remains_unconfirmed_after_sending() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    for send_headers in [false, true] {
        let (origin, listener) = idle_listener().await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let mut worker = fixture.worker();
        let (finished, hold_open) = tokio::sync::oneshot::channel();
        let peer = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = BufReader::new(&mut stream);
            let mut line = String::new();
            request.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /token "));
            let mut content_length = None;
            loop {
                line.clear();
                assert_ne!(request.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((_, value)) = line.split_once(':')
                    .filter(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                {
                    content_length = Some(value.trim().parse::<usize>().unwrap());
                }
            }
            let mut body = vec![0; content_length.expect("expected the form length")];
            request.read_exact(&mut body).await.unwrap();
            assert!(std::str::from_utf8(&body).unwrap().contains("refresh_token=synthetic-original%2F%2B%26"));
            if send_headers {
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{").await.unwrap();
            }
            hold_open.await.unwrap();
        };
        let evaluate = async {
            let outcome = worker.tick(DUE).await;
            let _ = finished.send(());
            outcome
        };
        let (outcome, observed) = tokio::join!(
            evaluate, tokio::time::timeout(LOCK_BUDGET + Duration::from_secs(1), peer)
        );
        observed.expect("the loopback server must have received the complete POST");
        assert_eq!(outcome, Outcome::Unconfirmed, "sent response headers: {send_headers}");
        assert_eq!(worker.tick(DUE + 300).await, Outcome::Paused);
        assert_eq!(fixture.worker().tick(DUE + 301).await, Outcome::Paused);
        no_request(&listener).await;
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    }
}

#[test]
fn lane_fx_post_deadline_checks_connector_budget_boundaries() {
    let now = tokio::time::Instant::now();
    for (lock_deadline, expected) in [
        (now + Duration::from_millis(1749), None),
        (now + Duration::from_millis(1750), Some(now + Duration::from_millis(1750))),
        (now + Duration::from_millis(1751), Some(now + Duration::from_millis(1751))),
        (now, None),
        (now - Duration::from_millis(1), None),
        (now + Duration::from_secs(3), Some(now + Duration::from_secs(2))),
    ] {
        assert_eq!(post_deadline(now, lock_deadline), expected, "lock deadline {lock_deadline:?}, now {now:?}");
    }
}

#[tokio::test]
async fn lane_fx_short_lock_budget_enters_backoff_without_posting() {
    use crate::util::atomic_write::fixture_io::{self, Event::*};

    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    // Leave a positive request budget, but less than the connection window.
    worker.reservation_budget = Some(Duration::from_secs(1));
    fixture_io::watch(&fixture.marker());

    let outcome = worker.tick(DUE).await;
    assert_eq!(outcome, Outcome::Paused);
    no_request(&listener).await;
    let saved = AuthFile::read(&fixture.paths).unwrap();
    let history = History::read(&fixture.base).unwrap();
    assert!(matches!(history.get(&saved.grant.generation).unwrap().stage,
        Stage::Retry { after, delay: 300 } if after == DUE + 300));
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert_eq!(fixture_io::take(), [ContentsSynced, NameInstalled { flags: 0x1 | 0x8, replaced: false }]);
}

pub(super) fn pause_across_post_budget() {
    std::thread::sleep(Duration::from_millis(1550));
}

fn fx_attempt_stage(fixture: &Fixture) -> Option<Stage> {
    let saved = AuthFile::read(&fixture.paths).unwrap();
    History::read(&fixture.base).unwrap().get(&saved.grant.generation).map(|attempt| attempt.stage)
}

#[tokio::test]
async fn lane_fx_send_budget_is_rechecked_after_reservation() {
    assert_send_budget_rechecked_after_reservation(Duration::from_millis(1_000)).await;
}

#[tokio::test]
async fn lane_fx_send_budget_zero_is_rechecked_after_reservation() {
    assert_send_budget_rechecked_after_reservation(Duration::ZERO).await;
}

async fn assert_send_budget_rechecked_after_reservation(remaining: Duration) {
    use tokio::io::AsyncReadExt;

    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    let proxy_url = format!("https://{}", listener.local_addr().unwrap());
    worker.client = http_client_builder()
        .proxy(reqwest::Proxy::http(proxy_url).unwrap())
        .build()
        .unwrap();
    worker.reservation_budget = Some(Duration::from_millis(2_500));
    worker.send_budget = Some(remaining);
    worker.pause_before_send = true;

    let (finished, mut evaluated) = tokio::sync::oneshot::channel();
    let peer = async {
        let mut stream = tokio::select! {
            biased;
            connection = listener.accept() => connection.unwrap().0,
            _ = &mut evaluated => return false,
        };
        let mut hello = [0; 6];
        stream.read_exact(&mut hello).await.unwrap();
        assert_eq!((hello[0], hello[5]), (0x16, 0x01), "expected a TLS ClientHello");
        evaluated.await.unwrap();
        true
    };
    let evaluate = async {
        let outcome = worker.tick(DUE).await;
        let _ = finished.send(());
        outcome
    };
    let (outcome, observed) = tokio::join!(
        evaluate, tokio::time::timeout(LOCK_BUDGET + Duration::from_secs(1), peer)
    );
    let saw_tls = observed.expect("the loopback peer did not finish");
    assert!(!worker.pause_before_send, "the pre-send pause must have run after reservation");
    no_request(&listener).await;
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert_eq!((outcome, saw_tls), (Outcome::Paused, false), "outcome and observed TLS handshake");
    assert!(matches!(fx_attempt_stage(&fixture),
        Some(Stage::Retry { after, delay: 300 }) if after == DUE + 300));
}

#[tokio::test]
async fn lane_fx_short_lock_budget_does_not_reserve_on_retry_save_failure() {
    use crate::util::atomic_write::fixture_io;

    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    worker.reservation_budget = Some(Duration::from_secs(1));
    worker.fail_next_retry_save = true;
    fixture_io::watch(&fixture.marker());

    assert_eq!(worker.tick(DUE).await, Outcome::Paused);
    assert!(!worker.fail_next_retry_save, "the Retry save must have failed once");
    let writes = fixture_io::take();
    no_request(&listener).await;
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert!(!fixture.marker().exists() && writes.is_empty(),
        "the unsent refresh installed a reservation: {writes:?}");
}

async fn fx_post_count(origin: &str, server: tokio::task::JoinHandle<Vec<String>>) -> usize {
    // A GET lets the fixture finish even if the worker never uses its success response.
    let client = http_client().unwrap();
    let probe = client.get(format!("{origin}/token")).send();
    let (_, calls) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(3), probe),
        requests(server),
    );
    calls.iter().filter(|call| call.starts_with("POST /token ")).count()
}

#[tokio::test]
async fn lane_fx_post_reservation_retry_save_failure_never_resends() {
    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let generation = AuthFile::read(&fixture.paths).unwrap().grant.generation;
    let mut worker = fixture.worker();
    worker.reservation_budget = Some(Duration::from_millis(2_500));
    worker.send_budget = Some(Duration::from_millis(1_000));
    worker.fail_next_retry_save = true;

    assert_eq!(worker.tick(DUE).await, Outcome::Paused);
    assert!(!worker.fail_next_retry_save, "the Retry save must have failed once");
    assert!(matches!(fx_attempt_stage(&fixture), Some(Stage::Pending)));
    no_request(&listener).await;

    let (origin, server) = fake_http_sequence(vec![(200, success(DUE + 300, ROTATED))]).await;
    worker.endpoint = format!("{origin}/token");
    worker.safety.endpoint = worker.endpoint.clone();
    let mut applied = false;
    let mut remained_pending = true;
    for elapsed in [20, 299, 300, 900] {
        applied |= worker.tick(DUE + elapsed).await == Outcome::Applied;
        let history = History::read(&fixture.base).unwrap();
        remained_pending &= matches!(history.get(&generation).map(|attempt| attempt.stage), Some(Stage::Pending));
    }

    assert_eq!(fx_post_count(&origin, server).await, 0, "no POST after the Retry save failed");
    assert!(!applied, "no evaluation may apply a refresh after the Retry save failed");
    assert!(remained_pending, "the original issuance must remain Pending");
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fx_rate_limit_retry_save_failure_never_resends() {
    let (origin, server) = fake_http_sequence_with_headers(vec![
        (429, "Retry-After: 900\r\n".into(), "{}".into()),
        (200, String::new(), success(DUE + 900, ROTATED)),
    ]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let generation = AuthFile::read(&fixture.paths).unwrap().grant.generation;
    let mut worker = fixture.worker();
    worker.fail_next_retry_save = true;

    assert_eq!(worker.tick(DUE).await, Outcome::Paused);
    assert!(!worker.fail_next_retry_save, "the Retry save must have failed once");
    assert!(matches!(fx_attempt_stage(&fixture), Some(Stage::Pending)));

    let mut remained_pending = true;
    for elapsed in [900, 900, 1800] {
        worker.tick(DUE + elapsed).await;
        let history = History::read(&fixture.base).unwrap();
        remained_pending &= matches!(history.get(&generation).map(|attempt| attempt.stage), Some(Stage::Pending));
    }

    assert_eq!(fx_post_count(&origin, server).await, 1, "only the POST that received 429 may be sent");
    assert!(remained_pending, "the original issuance must remain Pending");
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fb_plain_401_stops_only_the_issuance_that_received_it() {
    let (origin, server) = fake_http_sequence(vec![(401, "{}".into()), (200, success(DUE + 20, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Unconfirmed);
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Paused);
    fixture.put_auth(ISSUED + 20, "synthetic-new");
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);
}

#[test]
fn lane_fb_product_refresh_request_uses_the_expected_https_endpoint() {
    let fixture = Fixture::new("http://127.0.0.1:1");
    let worker = Keepalive::production(fixture.paths.clone(), fixture.base.clone(), http_client().unwrap());
    let grant = auth::parse_grant(&auth(ISSUED, ORIGINAL)).unwrap();
    let request = worker.refresh_request(&grant).build().unwrap();
    assert_eq!(request.method(), reqwest::Method::POST);
    assert_eq!(request.url().scheme(), "https");
    assert_eq!(request.url().host_str(), Some("auth.x.ai"));
    assert_eq!(request.url().path(), "/oauth2/token");
    assert_eq!(request.url().port(), None);
    assert_eq!(request.url().query(), None);
}

#[cfg(windows)]
mod windows_acl {
    use super::*;
    use crate::util::windows_file_information::{FileInformation, GetFileInformationByHandle};
    use std::{ffi::c_void, os::windows::{ffi::OsStrExt, io::AsRawHandle}, ptr};
    use windows::Win32::Foundation::{LocalFree, HLOCAL};

    const DACL_INFORMATION: u32 = 4;
    const PROTECTED_DACL_INFORMATION: u32 = 0x8000_0000;

    #[link(name = "advapi32")]
    extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl: *const u16, revision: u32, descriptor: *mut *mut c_void, size: *mut u32,
        ) -> i32;
        fn SetFileSecurityW(path: *const u16, information: u32, descriptor: *const c_void) -> i32;
        fn GetFileSecurityW(
            path: *const u16, information: u32, descriptor: *mut c_void, size: u32, required: *mut u32,
        ) -> i32;
        fn GetKernelObjectSecurity(
            handle: *mut c_void, information: u32, descriptor: *mut c_void, size: u32, required: *mut u32,
        ) -> i32;
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    fn set_distinct_file_dacl(path: &Path) {
        // Protected DACL giving full access to this fixture's owner and SYSTEM.
        let sddl: Vec<_> = "D:P(A;;FA;;;OW)(A;;FA;;;SY)".encode_utf16().chain(Some(0)).collect();
        let mut descriptor = ptr::null_mut();
        assert_ne!(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut descriptor, ptr::null_mut())
        }, 0);
        let result = unsafe {
            let result = SetFileSecurityW(wide(path).as_ptr(), DACL_INFORMATION | PROTECTED_DACL_INFORMATION, descriptor);
            LocalFree(HLOCAL(descriptor));
            result
        };
        assert_ne!(result, 0);
    }

    fn dacl(path: &Path) -> (bool, Vec<u8>) {
        let path = wide(path);
        let mut required = 0;
        unsafe { GetFileSecurityW(path.as_ptr(), DACL_INFORMATION, ptr::null_mut(), 0, &mut required) };
        assert!(required > 0);
        let mut descriptor = vec![0_u32; (required as usize).div_ceil(4)];
        assert_ne!(unsafe {
            GetFileSecurityW(path.as_ptr(), DACL_INFORMATION, descriptor.as_mut_ptr().cast(), required, &mut required)
        }, 0);
        read_dacl(descriptor)
    }

    fn read_dacl(descriptor: Vec<u32>) -> (bool, Vec<u8>) {
        // The self-relative descriptor also has control bookkeeping that
        // ReplaceFileW can update. Compare the DACL and its protection bit.
        let bytes: Vec<u8> = descriptor.into_iter().flat_map(u32::to_le_bytes).collect();
        let control = u16::from_le_bytes(bytes[2..4].try_into().unwrap());
        let offset = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
        let acl = if offset == 0 {
            Vec::new()
        } else {
            let size = u16::from_le_bytes(bytes[offset + 2..offset + 4].try_into().unwrap()) as usize;
            bytes[offset..offset + size].to_vec()
        };
        (control & 0x1000 != 0, acl)
    }

    #[tokio::test]
    async fn lane_fb2_windows_auth_temp_has_the_protected_dacl_before_first_write() {
        use crate::util::atomic_write::fixture_io;
        use std::{cell::Cell, rc::Rc};

        let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let path = &fixture.paths.auth;
        set_distinct_file_dacl(path);
        let expected = dacl(path);
        assert!(expected.0 && expected.1 != dacl(path.parent().unwrap()).1);
        let observed = Rc::new(Cell::new(false));
        let seen = observed.clone();
        let protected = expected.clone();
        fixture_io::watch_temp(path, move |file| {
            assert_eq!(file.metadata().unwrap().len(), 0);
            let handle = file.as_raw_handle();
            let mut required = 0;
            unsafe { GetKernelObjectSecurity(handle, DACL_INFORMATION, ptr::null_mut(), 0, &mut required) };
            assert!(required > 0);
            let mut descriptor = vec![0_u32; (required as usize).div_ceil(4)];
            assert_ne!(unsafe {
                GetKernelObjectSecurity(handle, DACL_INFORMATION, descriptor.as_mut_ptr().cast(), required, &mut required)
            }, 0);
            assert_eq!(read_dacl(descriptor), protected);
            seen.set(true);
        });
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
        assert!(observed.get());
        assert_eq!(requests(server).await.len(), 1);
        assert_eq!(fs::read_to_string(path).unwrap(), auth(DUE, ROTATED));
        assert_eq!(dacl(path), expected);
    }

    fn hold_without_delete_sharing(path: &Path) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        File::options().read(true).share_mode(0x1 | 0x2).open(path).unwrap()
    }

    #[tokio::test]
    async fn lane_fb_windows_retries_placement_after_real_sharing_violation() {
        let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        use crate::util::atomic_write::fixture_io;
        use std::{cell::RefCell, rc::Rc};

        // Open the real sharing blocker after the POST, during placement.
        let reader = Rc::new(RefCell::new(None));
        let held = reader.clone();
        let auth_path = fixture.paths.auth.clone();
        fixture_io::watch_temp(&fixture.paths.auth, move |_| {
            held.replace(Some(hold_without_delete_sharing(&auth_path)));
        });
        let mut worker = fixture.worker();
        assert_eq!(worker.tick(DUE).await, Outcome::Paused);
        assert!(reader.borrow().is_some());
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
        assert_eq!(requests(server).await.len(), 1);
        drop(reader.take());
        assert_eq!(worker.tick(DUE + 20).await, Outcome::Applied);
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(DUE, ROTATED));
    }

    #[tokio::test]
    async fn lane_fb4_windows_refresh_probe_releases_readers_before_post_reply() {
        use crate::util::atomic_write::fixture_io;
        use std::{
            cell::RefCell,
            os::windows::fs::OpenOptionsExt,
            rc::Rc,
            sync::{atomic::{AtomicBool, Ordering}, Arc},
        };
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let (origin, listener) = idle_listener().await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let path = &fixture.paths.auth;
        let retry = Arc::new(AtomicBool::new(false));
        let retry_on_sharing_violation = retry.clone();
        let retry_reader = Rc::new(RefCell::new(None));
        let held = retry_reader.clone();
        let auth_path = path.clone();
        fixture_io::watch_temp(path, move |_| {
            if retry_on_sharing_violation.load(Ordering::Relaxed) {
                held.replace(Some(hold_without_delete_sharing(&auth_path)));
            }
        });

        let auth_path = path.clone();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = BufReader::new(&mut stream);
            let mut line = String::new();
            request.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /token "));
            let mut content_length = 0;
            loop {
                line.clear();
                assert_ne!(request.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, length)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = length.trim().parse::<usize>().unwrap();
                    }
                }
            }
            assert!(content_length > 0);
            request.read_exact(&mut vec![0; content_length]).await.unwrap();

            // Try while the POST is waiting for its reply. Only error 32
            // schedules a retry, at the placement boundary after the reply.
            let first_open = File::options().read(true).share_mode(0x1 | 0x2).open(auth_path);
            let first_error = match first_open {
                Ok(mut reader) => {
                    let mut text = String::new();
                    std::io::Read::read_to_string(&mut reader, &mut text).unwrap();
                    assert_eq!(text, auth(ISSUED, ORIGINAL));
                    None
                }
                Err(error) => {
                    assert_eq!(error.raw_os_error(), Some(ERROR_SHARING_VIOLATION));
                    retry.store(true, Ordering::Relaxed);
                    error.raw_os_error()
                }
            };
            let body = json!({"access_token": jwt(DUE), "refresh_token": ROTATED}).to_string();
            let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            stream.write_all(reply.as_bytes()).await.unwrap();
            first_error
        });

        let outcome = fixture.worker().tick(DUE).await;
        let first_error = tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
        assert_eq!(first_error, None, "the in-flight read should succeed on its first open");
        assert!(retry_reader.borrow().is_none());
        assert_eq!(outcome, Outcome::Applied);
        assert_eq!(fs::read_to_string(path).unwrap(), auth(DUE, ROTATED));
    }

    #[tokio::test]
    async fn lane_fb4_windows_partial_replace_does_not_restore_a_different_backup() {
        use crate::util::atomic_write::simulate_partial_replace;
        use std::{cell::RefCell, rc::Rc};

        let response = json!({"access_token": jwt(DUE), "refresh_token": ROTATED}).to_string();
        let (origin, server) = fake_http_sequence(vec![(200, response)]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let path = &fixture.paths.auth;
        let alternate = auth(ISSUED + 5, "synthetic-alternate");
        let backup_path = Rc::new(RefCell::new(None));
        let observed = backup_path.clone();
        let alternate_bytes = alternate.clone();
        simulate_partial_replace(path, move |_, backup| {
            fs::rename(backup, backup.with_file_name("retained-original")).unwrap();
            fs::write(backup, &alternate_bytes).unwrap();
            observed.replace(Some(backup.to_path_buf()));
        });

        let mut worker = fixture.worker();
        let outcome = worker.tick(DUE).await;
        assert_eq!(requests(server).await.len(), 1);
        let backup = backup_path.take().unwrap();
        let original = backup.with_file_name("retained-original");
        assert!(!path.exists() && original.is_file(),
            "the alternate backup must stay out of the live name and the original must survive");
        assert_eq!(outcome, Outcome::Paused);
        let waiting = worker.waiting_write.as_ref().unwrap();
        assert_eq!(waiting.placement.displaced.as_deref(), Some(backup.as_path()));
        assert!(waiting.rotation.is_none(), "a reply without time hints must not be retained");
        assert_eq!(fs::read_to_string(&original).unwrap(), auth(ISSUED, ORIGINAL));
        assert_eq!(fs::read_to_string(&backup).unwrap(), alternate);

        let (origin, listener) = idle_listener().await;
        worker.endpoint = format!("{origin}/token");
        worker.safety.endpoint = worker.endpoint.clone();
        assert_eq!(worker.tick(DUE + 20).await, Outcome::Conflict);
        no_request(&listener).await;
        assert!(!path.exists());
        assert_eq!(fs::read_to_string(&original).unwrap(), auth(ISSUED, ORIGINAL));
        assert_eq!(fs::read_to_string(&backup).unwrap(), alternate);
    }

    #[tokio::test]
    async fn lane_fb3_windows_existing_sharing_violation_defers_post_without_time_hints() {
        let reply = json!({"access_token": jwt(DUE), "refresh_token": ROTATED}).to_string();
        let (origin, mut server) = fake_http_sequence(vec![(200, reply)]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let reader = hold_without_delete_sharing(&fixture.paths.auth);
        let mut worker = fixture.worker();
        let result = worker.tick(DUE).await;
        let received = tokio::time::timeout(Duration::from_millis(250), &mut server).await;
        assert!(received.is_err(), "POST reached the server while replacement was already blocked");
        assert_eq!(result, Outcome::Busy);
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
        assert!(!fixture.marker().exists());

        drop(reader);
        assert_eq!(worker.tick(DUE + 20).await, Outcome::Applied);
        assert_eq!(requests(server).await.len(), 1);
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(DUE, ROTATED));
    }

    #[tokio::test]
    async fn lane_fb_windows_unsavable_pending_reservation_never_sends() {
        let (origin, server) = fake_http_sequence(vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
        let mut fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Rejected);
        assert_eq!(requests(server).await.len(), 1);

        let (origin, listener) = idle_listener().await;
        fixture.scope.endpoint = format!("{origin}/token");
        fixture.put_auth(ISSUED + 20, "synthetic-other-issue");
        let marker = fixture.marker();
        let previous = fs::read(&marker).unwrap();
        let reader = hold_without_delete_sharing(&marker);
        assert_eq!(fixture.worker().tick(DUE + 20).await, Outcome::Paused);
        assert_eq!(fs::read(&marker).unwrap(), previous);
        drop(reader);
        no_request(&listener).await;
    }

    fn file_id(path: &Path) -> u64 {
        let file = File::open(path).unwrap();
        let mut info = FileInformation::default();
        assert_ne!(unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) }, 0);
        (u64::from(info.index_high) << 32) | u64::from(info.index_low)
    }

    #[tokio::test]
    async fn lane_fb_windows_replace_preserves_acl_and_accepts_the_new_disk_stamp() {
        let followup = DUE + SIX_HOURS - 30 * 60;
        let (origin, server) = fake_http_sequence(vec![
            (200, success(DUE, ROTATED)),
            (200, success(followup, "synthetic-second-rotation")),
        ]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let path = &fixture.paths.auth;
        set_distinct_file_dacl(path);
        let protected = dacl(path);
        assert!(protected.0);
        assert!(protected.1 != dacl(path.parent().unwrap()).1);
        let first_id = file_id(path);
        let mut worker = fixture.worker();
        let first_check = Instant::now();

        assert_eq!(worker.tick_at(DUE, first_check).await, Outcome::Applied);
        let second_id = file_id(path);
        assert_ne!(first_id, second_id);
        assert!(dacl(path) == protected, "replacement changed the DACL");
        assert_eq!(worker.tick_at(followup, first_check + Duration::from_secs((followup - DUE) as u64)).await,
            Outcome::Applied);
        assert_ne!(second_id, file_id(path));
        assert!(dacl(path) == protected, "second replacement changed the DACL");
        assert_eq!(requests(server).await.len(), 2);
    }
}

#[tokio::test]
async fn lane_fb_deferred_placement_expires_with_the_returned_jwt() {
    let expires = DateTime::<Utc>::from_timestamp(DUE + SIX_HOURS - 5, 0).unwrap();
    let headers = format!("Date: {}\r\n", expires.format("%a, %d %b %Y %H:%M:%S GMT"));
    let (origin, server) = fake_http_sequence_with_headers(vec![(200, headers, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    let start = Instant::now();
    let skewed_wall = DUE + 24 * 60 * 60;
    worker.fail_auth_write = true;
    assert_ne!(worker.tick_at(skewed_wall, start).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    worker.fail_auth_write = false;
    assert_eq!(worker.tick_at(skewed_wall + 10, start + Duration::from_secs(10)).await, Outcome::Paused);
    assert!(worker.waiting_write.is_none());
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fb_auth_adds_missing_expiry_without_reformatting() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    let template = r#"{ "https://auth.x.ai::fixture":{ "oidc_issuer":"https://auth.x.ai","oidc_client_id":"fixture-client","user_id":"fixture-user","key":"ACCESS", "refresh_token":"REFRESH" } }"#;
    let original = template.replace("ACCESS", &jwt(ISSUED)).replace("REFRESH", ORIGINAL);
    let expected = template.replacen(":{ ", &format!(":{{\"expires_at\":\"{}\", ", timestamp(DUE + SIX_HOURS)), 1)
        .replace("ACCESS", &jwt(DUE)).replace("REFRESH", ROTATED);
    fs::write(&fixture.paths.auth, &original).unwrap();
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), expected);
}

#[tokio::test]
async fn lane_fb2_legacy_expiry_identifies_the_issued_login() {
    let (origin, server) = fake_http_sequence(vec![
        (400, r#"{"error":"invalid_grant"}"#.into()),
        (200, success(DUE + 60, ROTATED)),
    ]).await;
    let mut fixture = Fixture::new(&origin);
    let legacy = |issued, refresh| {
        let mut document: Value = serde_json::from_str(&auth(issued, refresh)).unwrap();
        document[SLOT]["key"] = format!("e30.{}.fixture",
            URL_SAFE_NO_PAD.encode(br#"{"sub":"fixture-user"}"#)).into();
        document.to_string()
    };
    let original = legacy(ISSUED, ORIGINAL);
    fs::write(&fixture.paths.auth, &original).unwrap();
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Rejected);
    fs::write(&fixture.paths.auth, legacy(ISSUED + 60, "synthetic-relogin")).unwrap();
    assert_eq!(fixture.worker().tick(DUE + 60).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);

    let (origin, listener) = idle_listener().await;
    fixture.scope.endpoint = format!("{origin}/token");
    AtomicWrite::new("fixture temp", "fixture restore")
        .write_bytes(&fixture.paths.auth, original.as_bytes()).unwrap();
    assert_eq!(fixture.worker().tick(DUE + 90).await, Outcome::Paused);
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb2_history_rollback_does_not_replay_terminal_attempts() {
    for (status, body, terminal) in [
        (400, r#"{"error":"invalid_grant"}"#, Outcome::Rejected),
        (500, "{}", Outcome::Unconfirmed),
    ] {
        let (origin, server) = fake_http_sequence(vec![(status, body.into())]).await;
        let fixture = Fixture::new(&origin);
        History::new().save(&fixture.base).unwrap();
        let before = fs::read(fixture.marker()).unwrap();
        fixture.put_auth(ISSUED, ORIGINAL);
        let mut worker = fixture.worker();
        assert_eq!(worker.tick(DUE).await, terminal);
        assert_eq!(requests(server).await.len(), 1);
        fs::write(fixture.marker(), &before).unwrap();

        let (unused_origin, listener) = idle_listener().await;
        worker.endpoint = format!("{unused_origin}/token");
        worker.safety.endpoint = worker.endpoint.clone();
        assert_eq!(worker.tick(DUE + 301).await, Outcome::Paused);
        assert_eq!(fs::read(fixture.marker()).unwrap(), before);
        no_request(&listener).await;
    }
}

#[tokio::test]
async fn lane_fb2_recovery_records_the_interrupted_issuance() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE + 60, ROTATED))]).await;
    let mut fixture = Fixture::new(&origin);
    let unreadable = b"{broken-history\xff";
    fs::write(fixture.marker(), unreadable).unwrap();
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut interrupted = fixture.worker();
    interrupted.interrupt_history_recovery = true;
    assert_eq!(interrupted.tick(DUE).await, Outcome::Paused);
    assert!(!fixture.marker().exists());
    let recovery: Value = serde_json::from_slice(&fs::read(fixture.base.join(state::RECOVERY_FILE)).unwrap()).unwrap();
    assert_eq!(recovery["phase"], "archive_pending");
    assert_eq!(recovery["attempt"]["generation"]["iat"], ISSUED);
    drop(interrupted);

    fixture.put_auth(ISSUED + 60, "synthetic-relogin");
    let mut worker = fixture.worker();
    let outcome = worker.tick(DUE + 60).await;
    if outcome == Outcome::Paused {
        assert_eq!(worker.tick(DUE + 60).await, Outcome::Applied);
    } else {
        assert_eq!(outcome, Outcome::Applied);
    }
    assert_eq!(requests(server).await.len(), 1);
    let archive = fs::read_dir(&fixture.base).unwrap().map(Result::unwrap)
        .find(|entry| entry.file_name().to_string_lossy().starts_with("grok-keepalive.json.unreadable-")).unwrap();
    assert_eq!(fs::read(archive.path()).unwrap(), unreadable);

    fixture.put_auth(ISSUED, ORIGINAL);
    let (origin, listener) = idle_listener().await;
    fixture.scope.endpoint = format!("{origin}/token");
    assert_eq!(fixture.worker().tick(DUE + 120).await, Outcome::Paused);
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb2_failed_rollback_preparation_leaves_no_reservation_or_post() {
    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    worker.fail_rollback_preparation = true;
    assert_eq!(worker.tick(DUE).await, Outcome::Paused);
    assert!(!fixture.marker().exists());
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb2_partially_replaced_auth_recovers_under_the_next_lock() {
    for external in [false, true] {
        let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let mut worker = fixture.worker();
        let backup = fixture.scope.root.join("cli/fixture-rollback");
        worker.displace_auth_to = Some(backup.clone());
        assert_eq!(worker.tick(DUE).await, Outcome::Paused);
        assert_eq!(requests(server).await.len(), 1);
        assert!(!fixture.paths.auth.exists());
        assert_eq!(fs::read_to_string(&backup).unwrap(), auth(ISSUED, ORIGINAL));
        worker.displace_auth_to = None;
        let lock = grok::try_auth_lock(&fixture.paths).unwrap();
        assert_eq!(worker.tick(DUE + 20).await, Outcome::Busy);
        assert!(!fixture.paths.auth.exists());
        drop(lock);
        let (origin, listener) = idle_listener().await;
        worker.endpoint = format!("{origin}/token");
        worker.safety.endpoint = worker.endpoint.clone();
        if external {
            fixture.put_auth(DUE + 20, "synthetic-external");
            assert_eq!(worker.tick(DUE + 40).await, Outcome::Conflict);
            assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(DUE + 20, "synthetic-external"));
            assert_eq!(fs::read_to_string(&backup).unwrap(), auth(ISSUED, ORIGINAL));
        } else {
            assert_eq!(worker.tick(DUE + 40).await, Outcome::Applied);
            assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(DUE, ROTATED));
        }
        no_request(&listener).await;
    }
}

#[tokio::test]
async fn lane_fb2_deferred_reply_expires_with_the_shorter_remaining_hint() {
    let date = DateTime::<Utc>::from_timestamp(DUE + SIX_HOURS - 60, 0).unwrap();
    for headers in [String::new(), format!("Date: {}\r\n", date.format("%a, %d %b %Y %H:%M:%S GMT"))] {
        let reply = json!({"access_token": jwt(DUE), "refresh_token": ROTATED, "expires_in": 10}).to_string();
        let (origin, server) = fake_http_sequence_with_headers(vec![(200, headers, reply)]).await;
        let fixture = Fixture::new(&origin);
        fixture.put_auth(ISSUED, ORIGINAL);
        let start = Instant::now();
        let mut worker = fixture.worker();
        worker.fail_auth_write = true;
        assert_eq!(worker.tick_at(DUE + SIX_HOURS - 10, start).await, Outcome::Paused);
        assert!(worker.waiting_write.is_some());
        assert_eq!(requests(server).await.len(), 1);
        worker.fail_auth_write = false;
        assert_eq!(worker.tick_at(DUE, start + Duration::from_secs(11)).await, Outcome::Paused);
        assert!(worker.waiting_write.is_none());
        assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    }
}

#[tokio::test]
async fn lane_fb2_zero_remaining_reply_is_neither_written_nor_held() {
    let reply = json!({"access_token": jwt(DUE), "refresh_token": ROTATED, "expires_in": 0}).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, reply)]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    assert_eq!(worker.tick(DUE).await, Outcome::Unconfirmed);
    assert!(worker.waiting_write.is_none());
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert_eq!(requests(server).await.len(), 1);
}

#[tokio::test]
async fn lane_fb2_unapplied_success_does_not_pause_a_distinct_issuance() {
    let (origin, server) = fake_http_sequence(vec![
        (200, success(DUE, ROTATED)), (200, success(DUE + 20, "synthetic-second-applied")),
    ]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    worker.fail_auth_write = true;
    assert_eq!(worker.tick(DUE).await, Outcome::Paused);
    fixture.put_auth(ISSUED + 20, "synthetic-different-issuance");
    worker.fail_auth_write = false;
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Conflict);
    assert_eq!(worker.tick(DUE + 40).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 2);
    let written = fs::read_to_string(&fixture.paths.auth).unwrap();
    assert_eq!(written, auth(DUE + 20, "synthetic-second-applied"));
}

#[tokio::test]
async fn lane_fb2_returned_issuer_must_match_the_selected_issuer() {
    let claims = json!({"sub": "fixture-user", "iat": DUE, "exp": DUE + SIX_HOURS,
        "iss": "https://other.example.test"});
    let jwt = format!("e30.{}.fixture", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let reply = json!({"access_token": jwt, "refresh_token": ROTATED}).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, reply)]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Unconfirmed);
    assert_eq!(requests(server).await.len(), 1);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[tokio::test]
async fn lane_fb2_partial_auxiliary_entry_does_not_hide_the_verified_login() {
    let (origin, server) = fake_http_sequence(vec![(200, success(DUE, ROTATED))]).await;
    let fixture = Fixture::new(&origin);
    let mut document: Value = serde_json::from_str(&auth(ISSUED, ORIGINAL)).unwrap();
    document["aaa"] = json!({"refresh_token":"synthetic-auxiliary", "oidc_client_id":"fixture-client"});
    fs::write(&fixture.paths.auth, document.to_string()).unwrap();

    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    let saved = fs::read_to_string(&fixture.paths.auth).unwrap();
    assert_eq!(crate::usage::credentials::grok_tokens(&saved).unwrap().access_token, jwt(DUE));
    assert_eq!(grok::read_live_identity(&fixture.paths).identity_key.as_deref(), Some("fixture-user"));
    assert_eq!(serde_json::from_str::<Value>(&saved).unwrap()["aaa"], document["aaa"]);
}

async fn assert_identifier_skipped(user: &str, suffix: &str, secret: &str, value: &str) {
    let (origin, listener) = idle_listener().await;
    let fixture = Fixture::new(&origin);
    let mut document: Value = serde_json::from_str(&auth_for(user, ISSUED, ORIGINAL)).unwrap();
    let mut entry = document.as_object_mut().unwrap().remove(SLOT).unwrap();
    entry[secret] = value.into();
    let input = json!({(format!("https://auth.x.ai::{suffix}")): entry}).to_string();
    fs::write(&fixture.paths.auth, &input).unwrap();
    let mut worker = fixture.worker();
    let outcome = worker.tick(DUE).await;
    assert!(!fixture.marker().exists(), "unsafe identifier reached issuance history");
    assert_eq!(outcome, Outcome::Paused);
    assert_eq!(worker.tick(DUE + 20).await, Outcome::Paused);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), input);
    assert_eq!(fs::read_to_string(fixture.log()).unwrap(),
        format!("{} grok_refresh_identifier_unverified\n", timestamp(DUE)));
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb2_identifier_overlapping_a_secret_is_neither_saved_nor_sent() {
    assert_identifier_skipped("short-id", "fixture", "refresh_token", "short-id").await;
    let identity = "a-valid-long-identifier";
    for secret in ["key", "refresh_token", "id_token", "access_token"] {
        let overlap = if secret == "key" {
            format!("{}.{}.fixture", identity, URL_SAFE_NO_PAD.encode(json!({
                "sub": identity, "iat": ISSUED, "exp": ISSUED + SIX_HOURS
            }).to_string()))
        } else {
            format!("leading.{identity}.trailing")
        };
        assert_identifier_skipped(identity, "fixture", secret, &overlap).await;
    }
}

#[tokio::test]
async fn lane_fb2_scope_overlapping_a_secret_or_using_forbidden_characters_is_skipped() {
    assert_identifier_skipped("fixture-user", "fixture-copy-id-123", "id_token", "xyz.fixture-copy-id-123").await;
    for suffix in ["", "fixture/other", "fixture\\id", "fixture id", "fixture=", "fixture\u{7f}"] {
        assert_identifier_skipped("fixture-user", suffix, "id_token", "unrelated-value").await;
    }
}

#[tokio::test]
async fn lane_fb2_identifier_allows_sixty_four_bytes_but_not_sixty_five() {
    let boundary = "Az09._@:+-".repeat(6) + "Test";
    assert_eq!(boundary.len(), 64);
    for identity in ["grok-user-a", &boundary] {
        let reply = json!({"access_token": jwt_for(DUE, identity), "refresh_token": ROTATED}).to_string();
        let (origin, server) = fake_http_sequence(vec![(200, reply)]).await;
        let fixture = Fixture::new(&origin);
        fs::write(&fixture.paths.auth, auth_for(identity, ISSUED, ORIGINAL).replace(SLOT,
            &format!("https://auth.x.ai::{identity}"))).unwrap();
        assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
        assert_eq!(requests(server).await.len(), 1);
    }
    let too_long = boundary + "z";
    assert_identifier_skipped(&too_long, "fixture", "id_token", "unrelated").await;
    assert_identifier_skipped("fixture-user", &too_long, "id_token", "unrelated").await;
}

#[tokio::test]
async fn lane_fb2_reservation_contents_and_name_are_durable_before_each_post() {
    use crate::util::atomic_write::fixture_io::{self, Event::*};
    let (origin, server) = fake_http_sequence(vec![(500, "{}".into()); 2]).await;
    let fixture = Fixture::new(&origin);
    let mut worker = fixture.worker();
    for (offset, replaced) in [(0, false), (60, true)] {
        fixture.put_auth(ISSUED + offset, ORIGINAL);
        assert_eq!(fixture.marker().exists(), replaced);
        fixture_io::watch(&fixture.marker());
        assert_eq!(worker.tick(DUE + offset).await, Outcome::Unconfirmed);
        assert_eq!(fixture_io::take(), [ContentsSynced, NameInstalled { flags: 0x1 | 0x8, replaced }, BeforePost]);
    }
    assert_eq!(requests(server).await.len(), 2);
}

#[test]
fn lane_fb2_rechecks_the_reply_deadline_after_staging_and_before_installing() {
    let fixture = Fixture::new("http://127.0.0.1:1");
    fixture.put_auth(ISSUED, ORIGINAL);
    let original = AuthFile::read(&fixture.paths).unwrap();
    let response = refresh::RefreshedGrok {
        access_token: jwt(DUE), refresh_token: Some(ROTATED.into()), expires_in: Some(10),
        server_date: None, invalid_expiry_hint: false,
    };
    let rotation = Rotation::validate(response, &original.grant, DUE).unwrap();
    let mut placement = PreparedWrite::new(&fixture.paths.auth).unwrap();
    let before_install = || false;
    let result = original.replace(&fixture.paths.auth, &rotation, &mut placement, before_install);
    assert!(matches!(result, Err(WriteError::Expired)));
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
}

#[test]
fn lane_fb2_legacy_generation_preserves_fractional_expiry() {
    let mut document: Value = serde_json::from_str(&auth(ISSUED, ORIGINAL)).unwrap();
    document[SLOT]["key"] = format!("e30.{}.fixture", URL_SAFE_NO_PAD.encode(br#"{"sub":"fixture-user"}"#)).into();
    let mut generations = ["2027-01-01T10:00:00.010Z", "2027-01-01T10:00:00.020Z", "2027-01-01T19:00:00.010+09:00"]
        .into_iter().map(|expiry| {
            document[SLOT]["expires_at"] = expiry.into();
            auth::parse_grant(&document.to_string()).unwrap().generation
        });
    let first = generations.next().unwrap();
    assert!(first != generations.next().unwrap());
    assert!(first == generations.next().unwrap());
}

#[tokio::test]
async fn lane_fb2_expired_reply_still_restores_the_displaced_old_file() {
    let reply = json!({"access_token": jwt(DUE), "refresh_token": ROTATED, "expires_in": 5}).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, reply)]).await;
    let fixture = Fixture::new(&origin);
    fixture.put_auth(ISSUED, ORIGINAL);
    let mut worker = fixture.worker();
    let backup = fixture.scope.root.join("cli/fixture-rollback");
    worker.displace_auth_to = Some(backup.clone());
    let start = Instant::now();
    assert_eq!(worker.tick_at(DUE, start).await, Outcome::Paused);
    assert_eq!(requests(server).await.len(), 1);
    assert!(!fixture.paths.auth.exists());
    worker.displace_auth_to = None;
    let (origin, listener) = idle_listener().await;
    worker.endpoint = format!("{origin}/token");
    worker.safety.endpoint = worker.endpoint.clone();
    assert_eq!(worker.tick_at(DUE + 20, start + Duration::from_secs(20)).await, Outcome::Paused);
    assert_eq!(fs::read_to_string(&fixture.paths.auth).unwrap(), auth(ISSUED, ORIGINAL));
    assert!(worker.waiting_write.is_none());
    no_request(&listener).await;
}

#[tokio::test]
async fn lane_fb3_overlap_after_rotation_installs_auth_but_pauses_further_posts() {
    let user = "fixture-long-identity";
    let rotated = format!("synthetic.{user}.rotated");
    let response = json!({
        "access_token": jwt_for(DUE, user),
        "refresh_token": rotated,
        "expires_in": SIX_HOURS,
    }).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, response)]).await;
    let fixture = Fixture::new(&origin);
    let original = auth_for(user, ISSUED, ORIGINAL);
    fs::write(&fixture.paths.auth, &original).unwrap();
    let mut worker = fixture.worker();

    let outcome = worker.tick(DUE).await;
    assert_eq!(requests(server).await.len(), 1);
    let installed = fs::read_to_string(&fixture.paths.auth).unwrap();
    assert!(installed == auth_for(user, DUE, &rotated),
        "a valid rotation was discarded because its new refresh credential contains the identity");
    assert_eq!(outcome, Outcome::Applied);
    assert!(matches!(auth::parse_grant(&installed), Err(ClaimError::UnverifiedIdentifier)));
    assert!(worker.last_success.is_empty(), "the new generation must not enter tracking");
    let history = fs::read_to_string(fixture.marker()).unwrap();
    let entries: Value = serde_json::from_str(&history).unwrap();
    let attempts = entries["attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0]["generation"]["iat"], ISSUED);
    assert_eq!(attempts[0]["stage"]["result"], "pending");
    assert!(!history.contains(&rotated));

    let (origin, listener) = idle_listener().await;
    worker.endpoint = format!("{origin}/token");
    worker.safety.endpoint = worker.endpoint.clone();
    let next = DUE + SIX_HOURS;
    assert_eq!(worker.tick(next).await, Outcome::Paused);
    assert_eq!(worker.tick(next + 20).await, Outcome::Paused);
    no_request(&listener).await;
    assert!(fs::read_to_string(&fixture.paths.auth).unwrap() == installed);
    assert!(fs::read_to_string(fixture.marker()).unwrap() == history);
    assert_eq!(fs::read_to_string(fixture.log()).unwrap(), format!(
        "{} grok_refresh_applied\n{} grok_refresh_identifier_unverified\n",
        timestamp(DUE), timestamp(next),
    ));

    let (origin, server) = fake_http_sequence(vec![(200, success(next, ROTATED))]).await;
    worker.endpoint = format!("{origin}/token");
    worker.safety.endpoint = worker.endpoint.clone();
    fs::write(&fixture.paths.auth, auth(DUE, "synthetic-new-login")).unwrap();
    assert_eq!(worker.tick(next + 40).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
}

#[tokio::test]
async fn lane_fb4_grok_rotated_credential_is_omitted_from_settings_and_registry() {
    use crate::cli_accounts::{
        capture_account_with_grok, claude::{ClaudePaths, CredentialStore}, codex::CodexPaths,
        list_with_grok, CliProvider, UnverifiedPolicy,
    };

    const SCOPE_SUFFIX: &str = "fixture-long-scope";
    const USER: &str = "fixture-user";
    let scope = format!("https://auth.x.ai::{SCOPE_SUFFIX}");
    let rotated = format!("synthetic.{SCOPE_SUFFIX}.rotated");
    let key = |issue: i64, tier: &str| {
        let claims = json!({"sub": USER, "iss": "https://auth.x.ai", "iat": issue,
            "exp": issue + SIX_HOURS, "tier": tier});
        format!("e30.{}.fixture", URL_SAFE_NO_PAD.encode(claims.to_string()))
    };
    let rotated_key = key(DUE, &rotated);
    let response = json!({
        "access_token": rotated_key,
        "refresh_token": rotated,
        "expires_in": SIX_HOURS,
    }).to_string();
    let (origin, server) = fake_http_sequence(vec![(200, response)]).await;
    let fixture = Fixture::new(&origin);
    let mut original: Value = serde_json::from_str(&auth(ISSUED, ORIGINAL).replace(SLOT, &scope)).unwrap();
    original[&scope]["key"] = key(ISSUED, "SuperGrok").into();
    let email = format!("alias.{rotated}@example.test");
    original[&scope]["email"] = email.clone().into();
    fs::write(&fixture.paths.auth, original.to_string()).unwrap();

    let base = &fixture.base;
    let claude = ClaudePaths {
        store: CredentialStore::File,
        credentials: base.join("fixture-claude-credentials.json"),
        claude_json: base.join("fixture-claude.json"),
    };
    let codex = CodexPaths { auth: base.join("fixture-codex-auth.json") };
    let before = list_with_grok(base, &claude, &codex, &fixture.paths).unwrap();
    let login = before.live.iter().find(|login| login.provider == CliProvider::Grok).unwrap();
    assert_eq!(login.plan.as_deref(), Some("SuperGrok"));
    assert_eq!(login.email.as_deref(), Some(email.as_str()));

    assert_eq!(fixture.worker().tick(DUE).await, Outcome::Applied);
    assert_eq!(requests(server).await.len(), 1);
    let installed = fs::read_to_string(&fixture.paths.auth).unwrap();
    let new_auth: Value = serde_json::from_str(&installed).unwrap();
    assert_eq!(new_auth[&scope]["key"], rotated_key);
    assert_eq!(new_auth[&scope]["refresh_token"], rotated);
    assert_eq!(new_auth[&scope]["email"], email);
    assert!(matches!(auth::parse_grant(&installed), Err(ClaimError::UnverifiedIdentifier)));

    // This is the shared settings-list result serialized by the IPC command.
    let settings = list_with_grok(base, &claude, &codex, &fixture.paths).unwrap();
    let ipc = serde_json::to_string(&settings).unwrap();
    let profile = capture_account_with_grok(
        base, &claude, &codex, Some(&fixture.paths), CliProvider::Grok,
        None, &|_| None, UnverifiedPolicy::Refuse,
    ).unwrap();
    let registry = fs::read_to_string(base.join("cli_accounts.json")).unwrap();
    assert_eq!((ipc.contains(&rotated), registry.contains(&rotated)), (false, false),
        "a rotated credential reached the settings IPC or the registry");

    let login = settings.live.iter().find(|login| login.provider == CliProvider::Grok).unwrap();
    assert_eq!(login.identity_key.as_deref(), Some(USER));
    assert!(login.plan.is_none() && login.email.is_none());
    assert_eq!(profile.identity_key, USER);
    assert!(profile.plan.is_none() && profile.email.is_none());
}
