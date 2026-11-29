use super::util::{epoch_to_rfc3339, normalize_pct, number_field, number_to_i64, truncate};
use crate::usage::reset_tickets::{self, ClaudeStatus, ResetTickets};
use crate::usage::{NamedWindow, WindowStat};
use chrono::{DateTime, Utc};
use reqwest::header::{ACCEPT, CONTENT_TYPE, USER_AGENT};
use serde_json::Value;
use std::{collections::HashSet, fs, path::PathBuf, sync::OnceLock};

pub const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const BETA_HEADER: &str = "oauth-2025-04-20";
// Preserve the shared client's default UA for token refresh. Usage, profile,
// and claims override it with the installed Claude CLI's exact surface UA.
pub const CLAUDE_CODE_UA: &str = "claude-code/2.1.207";

fn newest_version<'a>(names: impl IntoIterator<Item = &'a str>) -> Option<String> {
    names
        .into_iter()
        .filter_map(|name| {
            let parts: Vec<_> = name.split('.').collect();
            if parts.len() != 3
                || parts
                    .iter()
                    .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
            {
                return None;
            }
            Some((
                [
                    parts[0].parse::<u64>().ok()?,
                    parts[1].parse::<u64>().ok()?,
                    parts[2].parse::<u64>().ok()?,
                ],
                name,
            ))
        })
        .max_by_key(|(version, _)| *version)
        .map(|(_, name)| name.to_string())
}

pub fn claude_cli_user_agent() -> String {
    static USER_AGENT: OnceLock<String> = OnceLock::new();
    USER_AGENT
        .get_or_init(|| {
            let version = dirs::home_dir()
                .and_then(|home| fs::read_dir(home.join(".local/share/claude/versions")).ok())
                .and_then(|entries| {
                    let names: Vec<_> = entries
                        .filter_map(Result::ok)
                        .filter_map(|entry| entry.file_name().into_string().ok())
                        .collect();
                    newest_version(names.iter().map(String::as_str))
                })
                .unwrap_or_else(|| "2.1.283".into());
            format!("claude-cli/{version} (external, cli)")
        })
        .clone()
}

#[derive(Clone, Debug)]
pub struct ClaudeUsage {
    pub five_hour: Option<WindowStat>,
    pub seven_day: Option<WindowStat>,
    pub seven_day_sonnet: Option<WindowStat>,
    pub seven_day_opus: Option<WindowStat>,
    /// Windows beyond the four fixed keys — per-model weekly limits and any
    /// future additions. See [`parse_extra_windows`].
    pub model_windows: Vec<NamedWindow>,
    pub reset_tickets: Option<ResetTickets>,
    pub reset_status: Option<ClaudeStatus>,
    /// The body was a JSON object with at least one field. Claude Code treats
    /// anything else as an in-band error, not as an answer (`cedar_ember` `Je`).
    pub answered: bool,
}

impl ClaudeUsage {
    pub fn has_usage(&self) -> bool {
        self.five_hour.is_some()
            || self.seven_day.is_some()
            || self.seven_day_sonnet.is_some()
            || self.seven_day_opus.is_some()
    }
}

pub async fn fetch() -> Result<ClaudeUsage, String> {
    let access_token = load_access_token()?;
    fetch_with_token(&reqwest::Client::new(), &access_token).await
}

pub async fn fetch_with_token(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<ClaudeUsage, String> {
    fetch_with_token_status(client, access_token)
        .await
        .map_err(|(_, message)| message)
}

pub async fn fetch_with_token_status(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<ClaudeUsage, (Option<u16>, String)> {
    fetch_with_token_status_at(client, access_token, USAGE_URL).await
}

pub async fn fetch_with_token_status_at(
    client: &reqwest::Client,
    access_token: &str,
    url: &str,
) -> Result<ClaudeUsage, (Option<u16>, String)> {
    let response = client
        .get(url)
        .bearer_auth(access_token)
        .header("anthropic-beta", BETA_HEADER)
        .header(ACCEPT, "application/json")
        .header(CONTENT_TYPE, "application/json")
        .header(USER_AGENT, claude_cli_user_agent())
        .send()
        .await
        .map_err(|error| (None, format!("Claude OAuth network error: {error}")))?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| (None, format!("Claude OAuth response read failed: {error}")))?;

    if !status.is_success() {
        return Err((
            Some(status.as_u16()),
            http_error("Claude OAuth", status.as_u16(), &body),
        ));
    }

    let value: Value = serde_json::from_str(&body)
        .map_err(|error| (None, format!("Claude OAuth JSON parse failed: {error}")))?;

    Ok(parse_usage(&value))
}

pub async fn claim_at(
    client: &reqwest::Client,
    base: &str,
    access_token: &str,
    org: &str,
    grant_id: &str,
    request_id: &str,
) -> reset_tickets::ResetTicketOutcome {
    use reset_tickets::{ResetStep, ResetTicketOutcome, ResetTicketOutcomeKind};
    let url = format!(
        "{}/api/organizations/{org}/reset_rate_limits",
        base.trim_end_matches('/')
    );
    let response = client
        .post(url)
        .bearer_auth(access_token)
        .header("anthropic-beta", BETA_HEADER)
        .header(ACCEPT, "application/json")
        .header(CONTENT_TYPE, "application/json")
        .header(USER_AGENT, claude_cli_user_agent())
        .timeout(std::time::Duration::from_secs(25))
        .json(&serde_json::json!({
            "program": "cedar_ember",
            "grant_id": grant_id,
            "request_id": request_id,
        }))
        .send()
        .await;
    let Ok(response) = response else {
        return ResetTicketOutcome::at(ResetTicketOutcomeKind::Unconfirmed, ResetStep::Claim, None);
    };
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    reset_tickets::map_claude_outcome(status, &body)
}

fn parse_usage(value: &Value) -> ClaudeUsage {
    let reset_status = reset_tickets::parse_claude_status(value);
    ClaudeUsage {
        five_hour: parse_window(value, &["five_hour"]),
        seven_day: parse_window(value, &["seven_day"]),
        seven_day_sonnet: parse_window(value, &["seven_day_sonnet"]),
        seven_day_opus: parse_window(value, &["seven_day_opus"]),
        model_windows: parse_extra_windows(value),
        reset_tickets: reset_status
            .as_ref()
            .map(|status| reset_tickets::claude_tickets(status, Utc::now())),
        reset_status,
        answered: value.as_object().is_some_and(|fields| !fields.is_empty()),
    }
}

const KNOWN_WINDOW_KEYS: [&str; 4] = [
    "five_hour",
    "seven_day",
    "seven_day_sonnet",
    "seven_day_opus",
];

/// Every window the response carries beyond the four fixed keys.
///
/// The endpoint has grown windows before (per-model weekly limits) and will
/// again; naming them here would mean a release per model. So this parses by
/// shape instead: `seven_day_` top-level objects with a utilization number are
/// windows, and named entries of a top-level `limits` array are too. Objects
/// that don't look like windows are skipped, so a response without extras
/// yields an empty list rather than an error. Limits entries win over a legacy
/// top-level key for the same model.
fn parse_extra_windows(root: &Value) -> Vec<NamedWindow> {
    let mut extras = Vec::new();
    let mut limit_names = HashSet::new();
    if let Some(limits) = root.get("limits").and_then(Value::as_array) {
        for entry in limits {
            let name = ["name", "model", "id", "key"]
                .iter()
                .find_map(|key| entry.get(*key).and_then(Value::as_str))
                .or_else(|| {
                    entry
                        .pointer("/scope/model/display_name")
                        .and_then(Value::as_str)
                })
                .or_else(|| entry.pointer("/scope/model/id").and_then(Value::as_str))
                .filter(|name| !name.trim().is_empty());
            let Some(name) = name else {
                continue;
            };
            let Some(pct) = number_field(
                entry,
                &[
                    "utilization",
                    "used_percent",
                    "usedPercent",
                    "percent",
                    "pct",
                ],
            ) else {
                continue;
            };
            limit_names.insert(model_window_key(name));
            extras.push(NamedWindow {
                key: name.to_string(),
                window: WindowStat {
                    pct: normalize_pct(pct),
                    resets_at: reset_field(entry).unwrap_or_default(),
                },
            });
        }
    }
    if let Some(map) = root.as_object() {
        for (key, value) in map {
            if KNOWN_WINDOW_KEYS.contains(&key.as_str())
                || !key.starts_with("seven_day_")
                || !value.is_object()
                || limit_names.contains(&model_window_key(key))
            {
                continue;
            }
            if let Some(window) = parse_window(root, &[key.as_str()]) {
                extras.push(NamedWindow {
                    key: key.clone(),
                    window,
                });
            }
        }
    }
    extras
}

fn model_window_key(name: &str) -> String {
    name.strip_prefix("seven_day_")
        .unwrap_or(name)
        .to_ascii_lowercase()
}

fn load_access_token() -> Result<String, String> {
    let path = credentials_path()?;
    let contents = fs::read_to_string(&path)
        .map_err(|error| format!("Claude OAuth credentials not readable: {error}"))?;
    let value: Value = serde_json::from_str(&contents)
        .map_err(|error| format!("Claude OAuth credentials JSON parse failed: {error}"))?;
    let oauth = value
        .get("claudeAiOauth")
        .ok_or_else(|| "Claude OAuth credentials missing claudeAiOauth".to_string())?;
    let token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            "Claude OAuth access token missing. Run `claude` to re-authenticate.".to_string()
        })?;
    let expires_at = oauth
        .get("expiresAt")
        .and_then(number_to_i64)
        .ok_or_else(|| {
            "Claude OAuth expiry missing. Run `claude` to re-authenticate.".to_string()
        })?;
    let expires_at_ms = if expires_at < 10_000_000_000 {
        expires_at.saturating_mul(1000)
    } else {
        expires_at
    };

    if expires_at_ms <= Utc::now().timestamp_millis() {
        return Err("Claude OAuth token expired. Run `claude` to re-authenticate.".to_string());
    }

    Ok(token.to_string())
}

fn credentials_path() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|home| home.join(".claude").join(".credentials.json"))
        .ok_or_else(|| "Home directory not found for Claude OAuth credentials".to_string())
}

fn parse_window(root: &Value, keys: &[&str]) -> Option<WindowStat> {
    let window = keys.iter().find_map(|key| root.get(*key))?;
    if window.is_null() {
        return None;
    }
    let pct = number_field(
        window,
        &[
            "utilization",
            "used_percent",
            "usedPercent",
            "percent",
            "pct",
        ],
    )?;
    Some(WindowStat {
        pct: normalize_pct(pct),
        resets_at: reset_field(window).unwrap_or_default(),
    })
}

fn reset_field(value: &Value) -> Option<String> {
    for key in ["resets_at", "reset_at", "resetsAt", "resetAt"] {
        if let Some(raw) = value.get(key) {
            if let Some(text) = raw.as_str() {
                return Some(normalize_reset_string(text));
            }
            if let Some(number) = number_to_i64(raw) {
                return Some(epoch_to_rfc3339(number));
            }
        }
    }
    None
}

fn normalize_reset_string(value: &str) -> String {
    DateTime::parse_from_rfc3339(value)
        .map(|date| date.with_timezone(&Utc).to_rfc3339())
        .unwrap_or_else(|_| value.to_string())
}

fn http_error(label: &str, status: u16, body: &str) -> String {
    let cleaned = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        return format!("{label} error: HTTP {status}");
    }
    format!("{label} error: HTTP {status}: {}", truncate(&cleaned, 300))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn version_picker_uses_numeric_semver() {
        assert_eq!(
            newest_version(["2.1.283", "2.1.1000", "bad", "2.3.1-rc1"]),
            Some("2.1.1000".into())
        );
        assert_eq!(newest_version(["x", "1.2"]), None);
    }

    #[tokio::test]
    async fn claim_sends_exact_request_to_fake_server() {
        let (base, received) =
            reset_tickets::fake_http_once(r#"{"result":"reset","resets_left":0}"#).await;
        let client = reqwest::Client::new();
        let outcome = claim_at(
            &client,
            &base,
            "synthetic-token",
            "org-123",
            "grant-1",
            "request-1",
        )
        .await;
        assert_eq!(outcome.kind, reset_tickets::ResetTicketOutcomeKind::Reset);
        let request = received.await.unwrap();
        let (headers, body) = request.split_once("\r\n\r\n").unwrap();
        let lower = headers.to_ascii_lowercase();
        assert!(headers.starts_with("POST /api/organizations/org-123/reset_rate_limits HTTP/1.1"));
        assert!(lower.contains("authorization: bearer synthetic-token"));
        assert!(lower.contains("anthropic-beta: oauth-2025-04-20"));
        assert!(lower.contains("content-type: application/json"));
        assert!(lower.contains("accept: application/json"));
        assert!(lower.contains("user-agent: claude-cli/"));
        assert!(lower.contains("(external, cli)"));
        assert_eq!(
            serde_json::from_str::<Value>(body).unwrap(),
            json!({
                "program": "cedar_ember", "grant_id": "grant-1", "request_id": "request-1"
            })
        );
    }

    #[test]
    fn parse_usage_reads_the_four_fixed_windows() {
        let usage = parse_usage(&json!({
            "five_hour": { "utilization": 12.5, "resets_at": "2026-08-09T16:00:00Z" },
            "seven_day": { "utilization": 58, "resets_at": "2026-08-12T00:00:00Z" },
            "seven_day_sonnet": null,
        }));
        assert_eq!(usage.five_hour.as_ref().map(|stat| stat.pct), Some(12.5));
        assert_eq!(
            usage.five_hour.as_ref().map(|stat| stat.resets_at.as_str()),
            Some("2026-08-09T16:00:00+00:00")
        );
        assert_eq!(usage.seven_day.as_ref().map(|stat| stat.pct), Some(58.0));
        assert!(usage.seven_day_sonnet.is_none());
        assert!(usage.seven_day_opus.is_none());
        assert!(usage.model_windows.is_empty());
    }

    #[test]
    fn extra_windows_are_parsed_by_shape_not_by_name() {
        let usage = parse_usage(&json!({
            "five_hour": { "utilization": 1.5 },
            // An unanticipated per-model window: object with a utilization.
            "seven_day_fable": { "utilization": 33, "resets_at": "2026-08-12T00:00:00Z" },
            // Objects without a utilization number are not windows.
            "account": { "email": "someone@example.com" },
            // Non-objects are skipped outright.
            "plan": "max",
        }));
        assert_eq!(usage.model_windows.len(), 1);
        assert_eq!(usage.model_windows[0].key, "seven_day_fable");
        assert_eq!(usage.model_windows[0].window.pct, 33.0);
        assert_eq!(
            usage.model_windows[0].window.resets_at,
            "2026-08-12T00:00:00+00:00"
        );
        // The fixed four never duplicate into the extras.
        assert_eq!(usage.five_hour.as_ref().map(|stat| stat.pct), Some(1.5));
    }

    #[test]
    fn limits_array_entries_become_named_windows() {
        let usage = parse_usage(&json!({
            "limits": [
                { "name": "fable", "utilization": 42, "resets_at": 1770000000 },
                { "model": "opus", "utilization": 7 },
                { "name": "", "utilization": 5 },
                { "name": "no-utilization" },
            ]
        }));
        assert_eq!(usage.model_windows.len(), 2);
        assert_eq!(usage.model_windows[0].key, "fable");
        assert_eq!(usage.model_windows[0].window.pct, 42.0);
        assert!(!usage.model_windows[0].window.resets_at.is_empty());
        assert_eq!(usage.model_windows[1].key, "opus");
        assert_eq!(usage.model_windows[1].window.pct, 7.0);
        assert_eq!(usage.model_windows[1].window.resets_at, "");
    }

    /// The endpoint reports whole percents (`utilization: 1.0`, `percent: 1`
    /// for one percent). Two production rows at exactly 1% were shown as 100%
    /// on 2026-09-14 because 1.0 was taken for a 0-1 fraction.
    #[test]
    fn one_percent_stays_one_percent() {
        let response = json!({
            "five_hour": { "utilization": 1.0, "resets_at": "2026-09-16T09:29:07.173046+00:00" },
            "seven_day": { "utilization": 1.0, "resets_at": "2026-09-21T11:24:25.487172+00:00" },
            "seven_day_opus": null,
            "seven_day_sonnet": null,
            "limits": [
                { "kind": "session", "group": "session", "percent": 1, "resets_at": "2026-09-16T09:29:07.173046+00:00", "scope": null },
                { "kind": "weekly_all", "group": "weekly", "percent": 1, "resets_at": "2026-09-21T11:24:25.487172+00:00", "scope": null },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 1, "resets_at": "2026-09-19T20:00:00+00:00", "scope": { "model": { "id": null, "display_name": "Fable" } } }
            ]
        });
        fs2_claude_reset_windows_share_an_observation(&response);
        let usage = parse_usage(&response);
        assert_eq!(usage.five_hour.as_ref().map(|stat| stat.pct), Some(1.0));
        assert_eq!(usage.seven_day.as_ref().map(|stat| stat.pct), Some(1.0));
        assert_eq!(usage.model_windows.len(), 1);
        assert_eq!(usage.model_windows[0].key, "Fable");
        assert_eq!(usage.model_windows[0].window.pct, 1.0);
    }

    fn fs2_claude_reset_windows_share_an_observation(response: &serde_json::Value) {
        use chrono::{DateTime, TimeDelta};

        let parse = |value: &serde_json::Value| {
            DateTime::parse_from_rfc3339(value.as_str().unwrap()).unwrap()
        };
        let short = parse(&response["five_hour"]["resets_at"]);
        let weekly = parse(&response["seven_day"]["resets_at"]);
        let scoped = parse(&response["limits"][2]["resets_at"]);
        let latest_start = (short - TimeDelta::hours(5))
            .max(weekly - TimeDelta::days(7))
            .max(scoped - TimeDelta::days(7));
        assert!(
            latest_start < short.min(weekly).min(scoped),
            "short, weekly and scoped reset windows must overlap"
        );
        let observed = DateTime::parse_from_rfc3339("2026-09-16T08:30:57.931650+00:00").unwrap();
        assert!(latest_start <= observed && observed < short.min(weekly).min(scoped));
        assert!(short < scoped && scoped < weekly);
        assert_eq!(response["five_hour"]["resets_at"], response["limits"][0]["resets_at"]);
        assert_eq!(response["seven_day"]["resets_at"], response["limits"][1]["resets_at"]);
    }

    #[test]
    fn scoped_limit_windows_include_fable_without_unrelated_top_level_objects() {
        let usage = parse_usage(&json!({
            "five_hour": { "utilization": 30.0, "resets_at": "2026-08-12T20:20:00.998692+00:00" },
            "seven_day": { "utilization": 32.0, "resets_at": "2026-08-18T20:00:00.998713+00:00" },
            "seven_day_oauth_apps": null,
            "seven_day_opus": null,
            "seven_day_sonnet": null,
            "nimbus_quill": { "utilization": 0.0, "resets_at": null },
            "extra_usage": { "is_enabled": false, "utilization": null },
            "limits": [
                { "kind": "session", "group": "session", "percent": 30, "resets_at": "2026-08-12T20:20:00.998692+00:00", "scope": null },
                { "kind": "weekly_all", "group": "weekly", "percent": 32, "resets_at": "2026-08-18T20:00:00.998713+00:00", "scope": null },
                { "kind": "weekly_scoped", "group": "weekly", "percent": 54, "resets_at": "2026-08-18T20:00:00.998991+00:00", "scope": { "model": { "id": null, "display_name": "Fable" } } }
            ],
            "spend": { "percent": 0 }
        }));
        assert_eq!(usage.five_hour.as_ref().map(|stat| stat.pct), Some(30.0));
        assert_eq!(usage.seven_day.as_ref().map(|stat| stat.pct), Some(32.0));
        assert_eq!(usage.model_windows.len(), 1);
        assert_eq!(usage.model_windows[0].key, "Fable");
        assert_eq!(usage.model_windows[0].window.pct, 54.0);
        assert_eq!(
            usage.model_windows[0].window.resets_at,
            "2026-08-18T20:00:00.998991+00:00"
        );
    }
}
