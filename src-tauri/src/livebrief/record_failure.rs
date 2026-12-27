//! Whether the last reply in a record failed or stopped at a usage limit, and
//! when the limit is lifted.

use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone};
use serde_json::Value;

use super::adapter::parse_timestamp;
use crate::session_state::seat_event::SeatCli;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Limit,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure {
    pub kind: FailureKind,
    /// Unix milliseconds. Only a limit has one, and only if the record says it.
    pub reset_at: Option<i64>,
}

pub(super) fn claude_main_activity(row: &Value) -> bool {
    row["isSidechain"] != true && match row["type"].as_str() {
        Some("assistant") => row["message"]["model"] != "<synthetic>",
        Some("api-request") => row["querySource"].as_str().is_some_and(|source| source.starts_with("repl_main_thread")),
        _ => false,
    }
}

/// Fed with the rows of one conversation in order.
#[derive(Debug, Clone)]
pub struct Failures {
    cli: SeatCli,
    /// When the windows Codex last reported as used up are lifted.
    full_until: Option<i64>,
    current: Option<Failure>,
}

impl Failures {
    pub fn new(cli: SeatCli) -> Self {
        Self { cli, full_until: None, current: None }
    }

    /// `None` once a new reply is under way, or if nothing failed.
    pub fn current(&self) -> Option<Failure> {
        self.current
    }

    pub fn feed(&mut self, row: &Value) {
        match self.cli {
            SeatCli::Claude => self.claude(row),
            SeatCli::Codex => self.codex(row),
            SeatCli::Grok => self.grok(row),
        }
    }

    fn claude(&mut self, row: &Value) {
        // A subagent's limit is not the conversation's.
        if row["isSidechain"] == true {
            return;
        }
        match row["type"].as_str() {
            Some("assistant") if row["isApiErrorMessage"] == true => {
                // With `tool_use` the connection broke and the reply goes on.
                if row["message"]["stop_reason"] != "tool_use" {
                    // A 429 without `apiError` is a busy server, not a limit.
                    let limit = row["apiError"] == "usage_limit_reached";
                    self.current = Some(Failure {
                        kind: if limit { FailureKind::Limit } else { FailureKind::Error },
                        reset_at: if limit { claude_reset_at(row) } else { None },
                    });
                }
            }
            Some("assistant" | "api-request") if claude_main_activity(row) => self.current = None,
            Some("user")
                if row["message"]["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] == "tool_result")) =>
            {
                self.current = None;
            }
            // Notices about work, queue lines and the like leave it as it is.
            _ => {}
        }
    }

    fn codex(&mut self, row: &Value) {
        if row["type"] != "event_msg" {
            return;
        }
        let payload = &row["payload"];
        match payload["type"].as_str() {
            Some("token_count") => {
                if let Some(until) = codex_full_until(&payload["rate_limits"]) {
                    self.full_until = until;
                }
            }
            Some("task_started") => self.current = None,
            Some("task_complete") => {
                let error = &payload["error"];
                self.current = error.is_object().then(|| {
                    let limit = error["codex_error_info"] == "usage_limit_exceeded";
                    Failure {
                        kind: if limit { FailureKind::Limit } else { FailureKind::Error },
                        reset_at: self.full_until.filter(|_| limit),
                    }
                });
            }
            _ => {}
        }
    }

    /// Grok's `events.jsonl`. Its limits cannot be told from a busy server.
    fn grok(&mut self, row: &Value) {
        match row["type"].as_str() {
            Some("turn_started") => self.current = None,
            Some("turn_ended") => {
                self.current = (row["outcome"] == "error").then_some(Failure { kind: FailureKind::Error, reset_at: None });
            }
            _ => {}
        }
    }
}

/// When the limit of a Claude Code limit row is lifted: the numbers first, the
/// words of the message only when there are none.
pub fn claude_reset_at(row: &Value) -> Option<i64> {
    row["apiErrorParams"]["rate_limit_info"]["resetsAt"]
        .as_i64()
        .or_else(|| row["quotaLimits"]["resetsAt"].as_i64())
        .map(|seconds| seconds * 1000)
        .or_else(|| {
            let said = parse_timestamp(row["timestamp"].as_str()?)?;
            reset_in_words(row["message"]["content"][0]["text"].as_str()?, said)
        })
}

/// From Codex's `rate_limits`: `None` when the report has no window at all, so
/// an earlier one still stands. A failed turn is followed by such an empty one.
pub fn codex_full_until(rate_limits: &Value) -> Option<Option<i64>> {
    let windows: Vec<&Value> = ["primary", "secondary"]
        .iter()
        .map(|name| &rate_limits[name])
        .filter(|window| window.is_object())
        .collect();
    (!windows.is_empty()).then(|| {
        windows
            .iter()
            .filter(|window| window["used_percent"].as_f64().unwrap_or(0.0) >= 100.0)
            .filter_map(|window| window["resets_at"].as_i64().filter(|at| *at > 0))
            .max()
            .map(|seconds| seconds * 1000)
    })
}

/// "resets Dec 15, 8pm (Asia/Tokyo)" or "resets 8:30am", read on this PC's
/// clock: the CLI writes it in the zone of the PC it runs on.
fn reset_in_words(text: &str, said_at: i64) -> Option<i64> {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let rest = text.split_once("resets ")?.1.split(" (").next()?.trim();
    let (date, time) = match rest.split_once(", ").or_else(|| rest.split_once(" at ")) {
        Some((date, time)) => (Some(date), time),
        None => (None, rest),
    };
    let (clock, later) = match time.strip_suffix("am") {
        Some(clock) => (clock, 0),
        None => (time.strip_suffix("pm")?, 12),
    };
    let (hour, minute) = clock.split_once(':').unwrap_or((clock, "0"));
    let (hour, minute) = (hour.parse::<u32>().ok()? % 12 + later, minute.parse::<u32>().ok()?);
    let said = Local.timestamp_millis_opt(said_at).single()?;
    let at = |day: NaiveDate| Local.from_local_datetime(&day.and_hms_opt(hour, minute, 0)?).earliest();
    let found = match date {
        Some(date) => {
            let (month, day) = date.split_once(' ')?;
            let month = MONTHS.iter().position(|name| *name == month)? as u32 + 1;
            let day = day.parse().ok()?;
            let this_year = at(NaiveDate::from_ymd_opt(said.year(), month, day)?)?;
            if this_year < said - Duration::days(1) {
                at(NaiveDate::from_ymd_opt(said.year() + 1, month, day)?)?
            } else {
                this_year
            }
        }
        None => {
            let today = at(said.date_naive())?;
            if today <= said {
                at(said.date_naive().succ_opt()?)?
            } else {
                today
            }
        }
    };
    Some(found.timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const WEEKLY: &str = "You've hit your weekly limit \u{b7} resets Dec 15, 8pm (Asia/Tokyo)";

    fn error_row(api_error: &str, extra: Value) -> Value {
        let mut row = json!({
            "type": "assistant", "timestamp": "2026-12-09T04:56:11.093Z",
            "isApiErrorMessage": true, "apiError": api_error, "apiErrorStatus": 429, "error": "rate_limit",
            "message": {"model": "<synthetic>", "stop_reason": "stop_sequence", "content": [{"type": "text", "text": WEEKLY}]},
        });
        for (key, value) in extra.as_object().unwrap() {
            row[key] = value.clone();
        }
        row
    }

    fn fed(cli: SeatCli, rows: &[Value]) -> Option<Failure> {
        let mut failures = Failures::new(cli);
        rows.iter().for_each(|row| failures.feed(row));
        failures.current()
    }

    fn limit(reset_at: Option<i64>) -> Option<Failure> {
        Some(Failure { kind: FailureKind::Limit, reset_at })
    }

    const ERROR: Option<Failure> = Some(Failure { kind: FailureKind::Error, reset_at: None });

    fn local(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        Local.with_ymd_and_hms(year, month, day, hour, minute, 0).single().unwrap().timestamp_millis()
    }

    #[test]
    fn a_claude_limit_takes_its_time_from_the_numbers_first() {
        let both = error_row("usage_limit_reached", json!({
            "apiErrorParams": {"rate_limit_info": {"status": "rejected", "resetsAt": 1_797_332_400}},
            "quotaLimits": {"resetsAt": 1_797_000_000},
        }));
        assert_eq!(fed(SeatCli::Claude, &[both]), limit(Some(1_797_332_400_000)));
        let quota = error_row("usage_limit_reached", json!({"quotaLimits": {"resetsAt": 1_797_000_000}}));
        assert_eq!(fed(SeatCli::Claude, &[quota]), limit(Some(1_797_000_000_000)));
        let words = error_row("usage_limit_reached", json!({}));
        assert_eq!(fed(SeatCli::Claude, &[words]), limit(Some(local(2026, 12, 15, 20, 0))));
        let mut bare = error_row("usage_limit_reached", json!({}));
        bare["message"]["content"][0]["text"] = json!("You've hit your usage limit");
        assert_eq!(fed(SeatCli::Claude, &[bare]), limit(None));
    }

    #[test]
    fn the_words_are_read_as_the_next_such_time() {
        let said = local(2026, 12, 30, 22, 0);
        let read = |text: &str| reset_in_words(text, said);
        assert_eq!(read("x \u{b7} resets 8am (Asia/Tokyo)"), Some(local(2026, 12, 31, 8, 0)));
        assert_eq!(read("x \u{b7} resets 11:30pm"), Some(local(2026, 12, 30, 23, 30)));
        assert_eq!(read("x \u{b7} resets 12am"), Some(local(2026, 12, 31, 0, 0)));
        assert_eq!(read("x \u{b7} resets Jan 2, 9am (Asia/Tokyo)"), Some(local(2027, 1, 2, 9, 0)));
        assert_eq!(read("Usage limit reached \u{b7} wrapping up"), None);
        assert_eq!(read("x \u{b7} resets soon"), None);
    }

    #[test]
    fn a_429_without_the_limit_field_is_an_error() {
        let mut busy = error_row("usage_limit_reached", json!({}));
        busy.as_object_mut().unwrap().remove("apiError");
        assert_eq!(fed(SeatCli::Claude, &[busy]), ERROR);
        assert_eq!(fed(SeatCli::Claude, &[error_row("connection_failed", json!({}))]), ERROR);
        let mut retried = error_row("connection_failed", json!({}));
        retried["message"]["stop_reason"] = json!("tool_use");
        assert_eq!(fed(SeatCli::Claude, &[retried]), None);
    }

    #[test]
    fn a_limit_stays_over_notices_and_ends_with_the_next_reply() {
        let stopped = error_row("usage_limit_reached", json!({"quotaLimits": {"resetsAt": 1_797_332_400}}));
        // The rows that followed a real limit: only the end of the turn and notices.
        let notice = json!({"type": "user", "queueTranscriptOnly": true, "origin": {"kind": "task-notification"},
            "message": {"role": "user", "content": "<task-notification><status>failed</status></task-notification>"}});
        let mut rows = vec![
            stopped,
            json!({"type": "system", "subtype": "turn_duration"}),
            json!({"type": "queue-operation", "operation": "enqueue"}),
            json!({"type": "queue-operation", "operation": "enqueue"}),
            json!({"type": "queue-operation", "operation": "dequeue"}),
            notice.clone(),
            notice,
        ];
        assert_eq!(fed(SeatCli::Claude, &rows), limit(Some(1_797_332_400_000)));
        rows.push(json!({"type": "assistant", "message": {"model": "claude-x", "content": [{"type": "text", "text": "ok"}]}}));
        assert_eq!(fed(SeatCli::Claude, &rows), None);
        let side = error_row("usage_limit_reached", json!({"isSidechain": true}));
        assert_eq!(fed(SeatCli::Claude, &[side]), None);
    }

    fn count(limit_id: &str, primary: Value) -> Value {
        json!({"type": "event_msg", "payload": {"type": "token_count",
            "rate_limits": {"limit_id": limit_id, "primary": primary, "secondary": null}}})
    }

    fn complete(error: Value) -> Value {
        json!({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": null, "error": error}})
    }

    #[test]
    fn a_codex_limit_keeps_the_time_past_an_empty_report() {
        let full = json!({"used_percent": 100.0, "window_minutes": 10080, "resets_at": 1_796_159_519});
        let started = json!({"type": "event_msg", "payload": {"type": "task_started"}});
        // As recorded: the report right before the failure has no window at all.
        let mut rows = vec![
            started.clone(),
            count("codex", full),
            count("premium", Value::Null),
            complete(json!({"codex_error_info": "usage_limit_exceeded", "message": "x"})),
        ];
        assert_eq!(fed(SeatCli::Codex, &rows), limit(Some(1_796_159_519_000)));
        rows.push(started);
        assert_eq!(fed(SeatCli::Codex, &rows), None);
    }

    #[test]
    fn another_codex_failure_is_an_error_without_a_time() {
        let used = count("codex", json!({"used_percent": 12.0, "resets_at": 1_796_339_862}));
        let failed = complete(json!({"codex_error_info": "cyber_policy", "message": "x"}));
        assert_eq!(fed(SeatCli::Codex, &[used.clone(), failed]), ERROR);
        let unknown = complete(json!({"codex_error_info": "usage_limit_exceeded"}));
        assert_eq!(fed(SeatCli::Codex, &[used, unknown]), limit(None));
        assert_eq!(fed(SeatCli::Codex, &[complete(Value::Null)]), None);
    }

    #[test]
    fn a_failed_grok_turn_is_never_called_a_limit() {
        let started = json!({"type": "turn_started"});
        let failed = json!({"type": "turn_ended", "outcome": "error"});
        assert_eq!(fed(SeatCli::Grok, &[started.clone(), failed.clone()]), ERROR);
        assert_eq!(fed(SeatCli::Grok, &[failed, started]), None);
        assert_eq!(fed(SeatCli::Grok, &[json!({"type": "turn_ended", "outcome": "completed"})]), None);
    }
}
