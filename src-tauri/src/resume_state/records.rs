//! Read a saved conversation before starting it, and check delivery against the same record.

use std::io;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::livebrief::archive_projection;
use crate::livebrief::midway::{self, LastState, RecordEnd};
use crate::livebrief::record_lookup::{find_record, RecordMiss};
use crate::session_state::seat_event::SeatCli;

const MESSAGE: &str = "再起動したので、続きをお願いします";

#[derive(Clone, Debug, Serialize)]
pub(super) struct Record {
    pub state: &'static str,
    pub at: Option<i64>,
    pub reason: Option<&'static str>,
    pub deliveries: usize,
    pub resumed: bool,
    pub later_request: bool,
}

fn missing(miss: RecordMiss) -> Record {
    let reason = match miss {
        RecordMiss::NotFound => "元の会話の記録が見つかりません",
        RecordMiss::Ambiguous => "同じ番号の記録が複数あります。タブで会話を確認してください",
        RecordMiss::AccountMissing => "元のアカウントがありません。設定で登録を確認してください",
    };
    Record { state: "missing", at: None, reason: Some(reason), deliveries: 0, resumed: false, later_request: false }
}

pub(super) fn inspect(
    kind: &str,
    account_id: Option<&str>,
    id: &str,
    last_seen: Option<i64>,
    since: Option<i64>,
    was_limit: bool,
) -> Record {
    match find_record(kind, account_id, id) {
        Err(miss) => missing(miss),
        Ok(path) => read(kind, &path, last_seen, since, was_limit)
            .unwrap_or_else(|_| missing(RecordMiss::NotFound)),
    }
}

pub(super) fn read(
    kind: &str,
    path: &Path,
    last_seen: Option<i64>,
    since: Option<i64>,
    was_limit: bool,
) -> io::Result<Record> {
    let cli = match kind {
        "claude" | "claude-codex" => SeatCli::Claude,
        "codex" => SeatCli::Codex,
        "grok" => SeatCli::Grok,
        _ => return Ok(missing(RecordMiss::NotFound)),
    };
    let mut deliveries = 0;
    let mut resumed = false;
    let mut later_request = false;
    let end = match since {
        // Grok records the turn in events and the accepted text in updates.
        Some(since) if cli == SeatCli::Grok => {
            let events = path.with_file_name("events.jsonl");
            let (end, remaining) = if events.is_file() {
                // Leave room for the accepted prompt even in a long-running conversation.
                let half = midway::MIDWAY_TAIL_BYTES / 2;
                let (rows, whole, left) = midway::tail_with_budget(&events, midway::MIDWAY_READ_BYTES, half)?;
                (midway::judge(cli, rows, whole, last_seen), half + left)
            } else {
                (RecordEnd { state: LastState::Unknown, at: None }, midway::MIDWAY_TAIL_BYTES)
            };
            let (updates, _, _) = midway::tail_with_budget(path, midway::MIDWAY_READ_BYTES, remaining)?;
            (deliveries, resumed, later_request) = grok_receipt(&updates, since);
            resumed |= end.state == LastState::Midway && end.at.is_some_and(|at| at >= since);
            end
        }
        Some(since) if path.extension().is_some_and(|ext| ext == "jsonl") => {
            let (rows, whole) = midway::tail_rows(path, midway::MIDWAY_READ_BYTES)?;
            (deliveries, resumed, later_request) = receipt(kind, &rows, since, was_limit);
            midway::judge(cli, rows, whole, last_seen)
        }
        _ => midway::read_record_end(cli, path, last_seen)?,
    };
    Ok(Record { state: label(end), at: end.at, reason: None, deliveries, resumed, later_request })
}

fn label(end: RecordEnd) -> &'static str {
    match end.state {
        LastState::Midway => "midway",
        LastState::Background => "background",
        LastState::Question => "question",
        LastState::Error => "error",
        LastState::Limit { .. } => "limit",
        LastState::Stopped => "stopped",
        LastState::Finished => "finished",
        LastState::Exited => "exited",
        LastState::Unknown => "unknown",
    }
}

fn receipt(kind: &str, rows: &[Value], since: i64, was_limit: bool) -> (usize, bool, bool) {
    let (mut deliveries, mut resumed, mut later_request) = (0, false, false);
    // Codex can log one prompt in both the event stream and the response items.
    let mut pairs = (kind == "codex").then(|| archive_projection::PairContext::selected(
        std::iter::once(crate::livebrief::sha256_hex(MESSAGE.as_bytes())),
    ));
    for row in rows {
        let Some(at) = row["timestamp"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()) else {
            continue;
        };
        if at.timestamp_millis() < since || row["isSidechain"] == true {
            continue;
        }
        let ty = row["type"].as_str().unwrap_or_default();
        let payload = &row["payload"];
        let user = if kind == "codex" {
            resumed |= (ty == "event_msg" && matches!(payload["type"].as_str(), Some("task_started" | "agent_message")))
                || (ty == "response_item" && payload["role"] == "assistant");
            (ty == "event_msg" && payload["type"] == "user_message")
                || (ty == "response_item" && payload["role"] == "user")
        } else {
            resumed |= (ty == "assistant" && row["isApiErrorMessage"] != true && row["message"]["model"] != "<synthetic>")
                || (ty == "api-request" && row["querySource"].as_str().is_some_and(|s| s.starts_with("repl_main_thread")));
            matches!(ty, "user" | "attachment") && row["queueTranscriptOnly"] != true
        };
        // Claude may replay queued notices as user rows after hitting a limit.
        let entries = if user { archive_projection::project(kind, row) } else { Vec::new() };
        if pairs.as_mut().is_some_and(|context| context.apply(row, &entries)) {
            continue;
        }
        for entry in entries.iter().filter(|entry| entry.kind == "user") {
            let fixed = entry.text.trim() == MESSAGE;
            later_request |= !fixed;
            deliveries += usize::from(fixed);
            resumed |= !was_limit;
        }
    }
    (deliveries, resumed, later_request)
}

fn grok_receipt(rows: &[Value], since: i64) -> (usize, bool, bool) {
    let mut later_request = false;
    let (mut deliveries, mut resumed) = (0, false);
    let mut prompt = None;
    let mut text = String::new();
    for row in rows {
        let at = row.pointer("/params/_meta/agentTimestampMs").and_then(Value::as_i64)
            .or_else(|| row["timestamp"].as_i64()?.checked_mul(1000));
        if !at.is_some_and(|at| at >= since) {
            continue;
        }
        let update = row.pointer("/params/update").unwrap_or(row);
        if update["sessionUpdate"] == "agent_message_chunk" {
            resumed = true;
        }
        if update["sessionUpdate"] != "user_message_chunk" {
            continue;
        }
        resumed = true;
        let id = update.pointer("/_meta/promptIndex").or_else(|| update.pointer("/_meta/promptId"))
            .or_else(|| row.pointer("/params/_meta/promptId"));
        if id.is_none() || id != prompt {
            later_request |= !text.trim().is_empty() && text.trim() != MESSAGE;
            deliveries += usize::from(text.trim() == MESSAGE);
            text.clear();
        }
        prompt = id;
        if let Some(chunk) = update["content"]["text"].as_str() {
            text.push_str(chunk);
        }
    }
    later_request |= !text.trim().is_empty() && text.trim() != MESSAGE;
    (deliveries + usize::from(text.trim() == MESSAGE), resumed, later_request)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    const WHEN: &str = "2026-01-01T00:00:01Z";
    const MS: i64 = 1_767_225_601_000;

    fn user(text: &str) -> Value {
        json!({"type":"user", "timestamp":WHEN, "origin":{"kind":"human"},
            "message":{"role":"user", "content":text}})
    }

    fn write(path: &Path, rows: &[Value]) {
        let mut file = std::fs::File::create(path).unwrap();
        for row in rows {
            writeln!(file, "{row}").unwrap();
        }
    }

    #[test]
    fn the_same_record_drives_the_list_and_the_send_check() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        for kind in ["claude", "claude-codex", "codex"] {
            let (prompt, command) = if kind == "codex" {
                (json!({"type":"event_msg","timestamp":WHEN,"payload":{"type":"task_started","turn_id":"t"}}),
                 json!({"type":"response_item","timestamp":WHEN,"payload":{"type":"function_call","name":"shell","call_id":"s"}}))
            } else {
                (user("hello"), json!({"type":"assistant","timestamp":WHEN,"message":{"id":"m","model":"claude",
                    "stop_reason":"tool_use","content":[{"type":"tool_use","id":"s","name":"Bash","input":{}}]}}))
            };
            for rows in [vec![prompt.clone()], vec![prompt, command]] {
                write(&path, &rows);
                for since in [None, Some(MS + 1)] {
                    let record = read(kind, &path, None, since, false).unwrap();
                    assert_eq!(record.state, "midway", "{kind}");
                    assert_eq!(record.at, Some(MS));
                    assert!(!record.resumed && record.deliveries == 0);
                }
            }
        }
    }

    #[test]
    fn grok_must_show_an_interrupted_turn_before_it_can_be_checked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("updates.jsonl");
        let chunk = |index: u8, text: &str| json!({"params":{"_meta":{"agentTimestampMs":MS},
            "update":{"sessionUpdate":"user_message_chunk","_meta":{"promptIndex":index},"content":{"text":text}}}});
        let first = chunk(1, "再起動したので、");
        write(&path, &[first.clone(), chunk(1, "続きをお願いします")]);
        let record = read("grok", &path, None, Some(MS), false).unwrap();
        assert_eq!(record.state, "unknown");
        assert!(record.deliveries == 1 && record.resumed);
        assert_eq!(grok_receipt(&[first, chunk(2, "続きをお願いします")], MS), (0, true, true));
        write(&path.with_file_name("events.jsonl"), &[json!({"type":"turn_started","turn_number":0,"ts":WHEN})]);
        assert_eq!(read("grok", &path, None, None, false).unwrap().state, "midway");
        let confirmed = read("grok", &path, None, Some(MS), false).unwrap();
        assert_eq!(confirmed.state, "midway");
        assert_eq!(confirmed.deliveries, 1);
        let (events, _, left) = midway::tail_with_budget(&path.with_file_name("events.jsonl"), 8192, 256).unwrap();
        assert_eq!(events.len(), 1);
        assert!(left < 256);
        let (rows, whole, _) = midway::tail_with_budget(&path, 8192, left).unwrap();
        assert!(!whole && rows.len() < 2);
    }

    #[test]
    fn only_an_accepted_new_user_message_confirms_the_exact_text() {
        for kind in ["claude", "claude-codex", "codex"] {
            let send = |text: &str| if kind == "codex" {
                json!({"type":"event_msg","timestamp":WHEN,"payload":{"type":"user_message","message":text}})
            } else {
                user(text)
            };
            assert_eq!(receipt(kind, &[send(MESSAGE)], MS, false), (1, true, false));
            assert_eq!(receipt(kind, &[send(MESSAGE)], MS + 1, false), (0, false, false));
            assert_eq!(receipt(kind, &[send(&format!("> {MESSAGE}"))], MS, false), (0, true, true));
        }
        let echo = json!({"type":"assistant","timestamp":WHEN,"message":{"model":"claude","content":MESSAGE}});
        assert_eq!(receipt("claude", &[echo], MS, false), (0, true, false));
        let mut meta = user(MESSAGE);
        meta["isMeta"] = json!(true);
        assert_eq!(receipt("claude", &[meta], MS, false), (0, false, false));
    }

    #[test]
    fn two_fixed_prompts_are_not_one_receipt_but_codex_mirrors_are() {
        for kind in ["claude", "claude-codex"] {
            assert_eq!(receipt(kind, &[user(MESSAGE), user(MESSAGE)], MS, false), (2, true, false));
        }
        let start = json!({"type":"event_msg","timestamp":WHEN,"payload":{"type":"task_started","turn_id":"turn"}});
        let event = json!({"type":"event_msg","timestamp":WHEN,"payload":{"type":"user_message","message":MESSAGE}});
        let item = json!({"type":"response_item","timestamp":WHEN,"payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":MESSAGE}]}});
        let mut rows = vec![start, item.clone(), event.clone()];
        assert_eq!(receipt("codex", &rows, MS, false), (1, true, false));
        rows.extend([event, item]);
        assert_eq!(receipt("codex", &rows, MS, false), (2, true, false));

        let prompt = |id: u8| json!({"params":{"_meta":{"agentTimestampMs":MS},
            "update":{"sessionUpdate":"user_message_chunk","_meta":{"promptIndex":id},"content":{"text":MESSAGE}}}});
        assert_eq!(grok_receipt(&[prompt(1), prompt(2)], MS), (2, true, false));
    }

    #[test]
    fn a_later_request_is_not_the_interrupted_turn_we_already_resumed() {
        let rows = [user(MESSAGE), user("new request")];
        assert_eq!(receipt("claude", &rows, MS, false), (1, true, true));
    }

    #[test]
    fn notices_after_a_limit_need_an_actual_request_or_a_new_reply() {
        let mut notices = vec![
            json!({"type":"user","timestamp":WHEN,"promptSource":"system","origin":{"kind":"task-notification"},
                "message":{"role":"user","content":"<task-notification>done</task-notification>"}}),
            json!({"type":"assistant","timestamp":WHEN,"message":{"model":"<synthetic>"}}),
            json!({"type":"assistant","timestamp":WHEN,"isApiErrorMessage":true}),
            json!({"type":"api-request","timestamp":WHEN,"querySource":"sidechain"}),
            user("go on"),
        ];
        assert_eq!(receipt("claude", &notices, MS, true), (0, false, true));
        notices.push(json!({"type":"api-request","timestamp":WHEN,"querySource":"repl_main_thread"}));
        assert_eq!(receipt("claude", &notices, MS, true), (0, true, true));
        let reply = json!({"type":"assistant","timestamp":WHEN,"message":{"model":"claude"}});
        assert_eq!(receipt("claude", &[reply], MS, true), (0, true, false));
    }

    #[test]
    fn each_lookup_failure_is_blocked_with_its_own_reason() {
        let mut reasons = std::collections::HashSet::new();
        for miss in [RecordMiss::NotFound, RecordMiss::AccountMissing, RecordMiss::Ambiguous] {
            let record = missing(miss);
            assert_eq!(record.state, "missing");
            assert!(reasons.insert(record.reason.unwrap()));
            assert!(record.deliveries == 0 && !record.resumed);
        }
    }

    #[test]
    fn a_picture_does_not_hide_the_question_but_ordinary_text_can_exhaust_the_tail() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let question = json!({"type":"assistant","timestamp":WHEN,
            "message":{"id":"m","model":"claude","stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":"q","name":"AskUserQuestion","input":{}}]}});
        for (body, expected) in [("QUJD".repeat(600_000), "question"), ("x ".repeat(1_100_000), "unknown")] {
            write(&path, &[user("hi"), question.clone(), json!({"type":"custom-title","data":body})]);
            assert_eq!(read("claude", &path, None, None, false).unwrap().state, expected);
        }
    }

    #[test]
    fn a_finished_reply_is_separate_from_one_that_left_work_running() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let end = json!({"type":"assistant","timestamp":WHEN,"message":{"id":"end","model":"claude",
            "stop_reason":"end_turn","content":[{"type":"text","text":"done"}]}});
        let close = json!({"type":"system","subtype":"turn_duration","timestamp":WHEN});
        write(&path, &[user("hi"), end.clone(), close.clone()]);
        assert_eq!(read("claude", &path, None, None, false).unwrap().state, "finished");
        let call = json!({"type":"assistant","timestamp":WHEN,"message":{"id":"cmd","model":"claude",
            "stop_reason":"tool_use","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]}});
        let result = json!({"type":"user","timestamp":WHEN,"toolUseResult":{"backgroundTaskId":"task"},
            "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"ok"}]}});
        write(&path, &[user("hi"), call, result, end, close]);
        assert_eq!(read("claude", &path, None, None, false).unwrap().state, "background");
    }

    /// Use pre-cut, de-identified prefixes in result order. No user project trees are searched.
    #[test]
    #[ignore = "Requires local restart fixtures"]
    fn replay_eight_restarts() {
        let dir = std::path::PathBuf::from(std::env::var_os("MYCMUX_RESUME_FIXTURES").unwrap());
        let expected: Vec<Value> = serde_json::from_slice(&std::fs::read(dir.join("expected.json")).unwrap()).unwrap();
        let mut counts = [0; 3];
        let mut runs = std::collections::HashSet::new();
        let mut mismatches = Vec::new();
        for (index, row) in expected.iter().enumerate() {
            if row["idle"].as_u64().unwrap() >= 180 {
                continue;
            }
            runs.insert(row["at"].as_str().unwrap());
            let category = match row["state"].as_str().unwrap() {
                "途中" => 0,
                "終わり" if row["waiting"].as_u64().unwrap() > 0 => 1,
                "終わり" => 2,
                _ => panic!("unknown category in row {index}"),
            };
            counts[category] += 1;
            let want = ["midway", "background", "finished"][category];
            let path = dir.join(format!("{index}.jsonl"));
            let got = read("claude", &path, None, None, false).unwrap().state;
            if got != want {
                let (_, whole) = midway::tail_rows(&path, midway::MIDWAY_READ_BYTES).unwrap();
                if !whole && got == "unknown" {
                    eprintln!("row {index}: unknown at the record size limit (expected {want})");
                } else {
                    mismatches.push((index, want, got));
                }
            }
        }
        assert_eq!(runs.len(), 8);
        assert_eq!(counts, [13, 13, 45]);
        assert!(mismatches.is_empty(), "{mismatches:?}");
    }
}
