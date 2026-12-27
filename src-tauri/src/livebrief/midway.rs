//! What a saved conversation was doing when its CLI went away, told from the end of its record.
//! The rows go into the same `SeatFacts` the open tabs use, then the CLI is reported gone.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

use super::adapter::{collect_text, parse_timestamp};
use super::seat_reader::{is_blob, strip};
use crate::session_state::seat::{SeatAskKind, SeatErrorReason, SeatKind};
use crate::session_state::seat_event::{SeatCli, SeatEvent};
use crate::session_state::seat_facts::{derive_seat, SeatFacts};

/// How much of the end of a record is read. Rows with a picture are not counted.
pub const MIDWAY_TAIL_BYTES: usize = 2 * 1024 * 1024;
/// A record whose end is mostly pictures is not read further back than this.
pub(crate) const MIDWAY_READ_BYTES: u64 = 64 * 1024 * 1024;
/// A reply whose last row says that it ended is taken as ended this long after that row.
const SETTLE_MS: i64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LastState {
    /// Cut off in a reply, a command or an approval.
    Midway,
    /// The reply was finished and work it had started was cut off.
    Background,
    /// A question was waiting for the user's answer.
    Question,
    Error,
    /// Stopped at a usage limit, lifted at `reset_at` (Unix milliseconds) if the record says.
    Limit { reset_at: Option<i64> },
    /// The user stopped the reply.
    Stopped,
    Finished,
    /// The user left with `/exit`.
    Exited,
    /// The end of the record does not tell.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordEnd {
    pub state: LastState,
    /// The time of the last row, Unix milliseconds.
    pub at: Option<i64>,
}

/// `record` is what `record_lookup::find_record` gives. `last_seen` is when the CLI was last
/// known to run (Unix milliseconds); without it, shortly after the last row.
pub fn read_record_end(cli: SeatCli, record: &Path, last_seen: Option<i64>) -> io::Result<RecordEnd> {
    let unknown = RecordEnd { state: LastState::Unknown, at: None };
    let events;
    let path = if cli == SeatCli::Grok {
        events = record.with_file_name("events.jsonl");
        if !events.is_file() {
            return Ok(unknown);
        }
        events.as_path()
    } else {
        record
    };
    // A compressed record is an old one, and is not unpacked for this.
    if path.extension().is_none_or(|extension| extension != "jsonl") {
        return Ok(unknown);
    }
    let (rows, whole) = tail_rows(path, MIDWAY_READ_BYTES)?;
    Ok(judge(cli, rows, whole, last_seen))
}

pub(crate) fn judge(cli: SeatCli, mut rows: Vec<Value>, whole: bool, last_seen: Option<i64>) -> RecordEnd {
    if cli == SeatCli::Claude {
        drop_reopen_rows(&mut rows);
    }
    let exited = cli == SeatCli::Claude && left_by_exit(&rows);
    let mut facts = SeatFacts::new(cli);
    let mut last = None;
    for row in rows {
        let time = row["timestamp"].as_str().or_else(|| row["ts"].as_str()).and_then(parse_timestamp);
        last = time.max(last);
        facts.apply(last.unwrap_or(0).max(0) as u64, SeatEvent::Record(row));
    }
    facts.set_whole(whole);
    let gone = last.map_or(0, |last| last + SETTLE_MS).max(last_seen.unwrap_or(0)).max(0) as u64;
    let before = derive_seat(&facts, gone);
    facts.apply(gone, SeatEvent::Process { process: None, last_seen: None });
    let cut = derive_seat(&facts, gone).kind == SeatKind::Cut;

    let question = before.ask.as_ref().is_some_and(|ask| ask.kind == SeatAskKind::Input);
    // A reply the user stopped is not one that waits to be read, whatever it left running.
    let stopped = matches!(before.kind, SeatKind::Ended | SeatKind::Background)
        && before.turn_ended_at.is_some()
        && !before.unread;
    let state = if exited {
        LastState::Exited
    } else if question {
        LastState::Question
    } else if stopped {
        LastState::Stopped
    } else {
        match before.kind {
            SeatKind::Limit => LastState::Limit { reset_at: before.reset_at.map(|at| at as i64) },
            // Also with a notice still waiting; a notice that was not taken up is no API error.
            SeatKind::Error if !cut || before.error_reason == Some(SeatErrorReason::Api) => LastState::Error,
            SeatKind::Ended | SeatKind::Background if cut => LastState::Background,
            _ if cut => LastState::Midway,
            SeatKind::Ended => LastState::Finished,
            _ => LastState::Unknown,
        }
    };
    RecordEnd { state, at: last }
}

/// What Claude Code writes by itself when a conversation is opened again. After the last row of
/// the conversation it says nothing about how that one was left. Earlier ones stay: they tell
/// where the work of an earlier CLI was lost.
fn drop_reopen_rows(rows: &mut Vec<Value>) {
    let after = rows.iter().rposition(is_said).map_or(0, |at| at + 1);
    // The row that takes a dropped notice from the queue has no text of its own.
    let mut queued = false;
    for row in rows.split_off(after) {
        let notice = is_session_end(&row);
        let taken = queued && row["type"] == "queue-operation" && row["content"].is_null();
        queued = notice && row["operation"] == "enqueue";
        if !(notice || taken || is_reopen(&row)) {
            rows.push(row);
        }
    }
}

fn row_text(row: &Value) -> String {
    let content = match row["type"].as_str() {
        Some("queue-operation") => row.get("content"),
        Some("attachment") => row["attachment"].get("prompt"),
        _ => row["message"].get("content"),
    };
    collect_text(content).unwrap_or_default()
}

/// The notice that work of an earlier CLI ended with it.
fn is_session_end(row: &Value) -> bool {
    let text = row_text(row);
    text.trim_start().starts_with("<task-notification>") && text.contains("<status>stopped") && text.contains("session ended")
}

fn is_reopen(row: &Value) -> bool {
    match row["type"].as_str() {
        Some("assistant") => row["message"]["model"] == "<synthetic>" && row_text(row) == "No response requested.",
        Some("user") => row["isMeta"] == true && row_text(row) == "Continue from where you left off.",
        Some("attachment") => row["attachment"]["hookName"] == "SessionStart:resume",
        _ => false,
    }
}

/// A row of the conversation itself: a reply, a result or a message.
fn is_said(row: &Value) -> bool {
    match row["type"].as_str() {
        Some("assistant") => !is_reopen(row),
        Some("user") => {
            let text = row_text(row);
            row["isMeta"] != true
                && row["queueTranscriptOnly"] != true
                && !is_session_end(row)
                && !text.starts_with("<command-")
                && !text.starts_with("<local-command-")
        }
        _ => false,
    }
}

/// Claude Code writes `/exit` as a message of the user. Nothing said after it means the user
/// left; the seat does not tell this apart from a finished reply.
fn left_by_exit(rows: &[Value]) -> bool {
    for row in rows.iter().rev() {
        if row["isSidechain"] == true || row["isMeta"] == true || row["message"]["model"] == "<synthetic>" {
            continue;
        }
        match row["type"].as_str() {
            Some("assistant") => return false,
            Some("user") => {
                let text = collect_text(row["message"].get("content")).unwrap_or_default();
                if text.contains("<command-name>/exit<") || text.contains("<command-name>/quit<") {
                    return true;
                }
                if !text.starts_with("<local-command-") {
                    return false;
                }
            }
            _ => {}
        }
    }
    false
}

fn has_picture(value: &Value) -> bool {
    match value {
        Value::String(text) => is_blob(text),
        Value::Array(items) => items.iter().any(has_picture),
        Value::Object(fields) => fields.values().any(has_picture),
        _ => false,
    }
}

/// The rows at the end of a record, oldest first: at most `MIDWAY_TAIL_BYTES` of them besides
/// those with a picture. Also says whether that is all of the record.
pub(crate) fn tail_rows(path: &Path, reach: u64) -> io::Result<(Vec<Value>, bool)> {
    tail_with_budget(path, reach, MIDWAY_TAIL_BYTES).map(|(rows, whole, _)| (rows, whole))
}

/// Grok's events and messages share one allowance. Return the bytes left for the other file.
pub(crate) fn tail_with_budget(path: &Path, reach: u64, budget: usize) -> io::Result<(Vec<Value>, bool, usize)> {
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    let mut window = MIDWAY_TAIL_BYTES as u64 * 2;
    loop {
        let start = length.saturating_sub(window);
        let mut bytes = Vec::new();
        file.seek(SeekFrom::Start(start))?;
        (&mut file).take(length - start).read_to_end(&mut bytes)?;
        // The window starts inside a row, and the last row may still be being written.
        let from = if start == 0 {
            0
        } else {
            bytes.iter().position(|b| *b == b'\n').map_or(bytes.len(), |at| at + 1)
        };
        let to = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |at| at + 1);
        let mut rows = Vec::new();
        let (mut counted, mut full) = (0, false);
        for line in bytes[from.min(to)..to].split(|b| *b == b'\n').rev() {
            let Ok(mut row) = serde_json::from_slice::<Value>(line) else { continue };
            if !has_picture(&row) {
                full = counted + line.len() > budget;
                if full {
                    break;
                }
                counted += line.len();
            }
            strip(&mut row);
            rows.push(row);
        }
        if full || start == 0 || window >= reach {
            rows.reverse();
            return Ok((rows, start == 0 && !full, budget - counted));
        }
        window *= 4;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn at(second: u32) -> String {
        format!("2026-01-05T00:{:02}:{:02}.000Z", second / 60, second % 60)
    }

    fn ms(second: u32) -> i64 {
        parse_timestamp(&at(second)).unwrap()
    }

    fn user(second: u32, content: Value) -> Value {
        json!({"type": "user", "uuid": format!("u{second}"), "origin": {"kind": "human"},
            "message": {"role": "user", "content": content}, "timestamp": at(second)})
    }

    fn said(second: u32, stop: &str, content: Value) -> Value {
        json!({"type": "assistant", "uuid": format!("a{second}"), "timestamp": at(second),
            "message": {"id": format!("m{second}"), "model": "claude", "stop_reason": stop, "content": content}})
    }

    fn text(second: u32) -> Value {
        said(second, "end_turn", json!([{"type": "text", "text": "done"}]))
    }

    fn call(second: u32, id: &str, name: &str) -> Value {
        said(second, "tool_use", json!([{"type": "tool_use", "id": id, "name": name, "input": {}}]))
    }

    fn closed(second: u32) -> Value {
        json!({"type": "system", "subtype": "turn_duration", "timestamp": at(second)})
    }

    fn state(cli: SeatCli, rows: Vec<Value>) -> LastState {
        judge(cli, rows, true, None).state
    }

    #[test]
    fn a_claude_record_says_how_its_last_reply_stood() {
        let ask = || user(1, json!("hi"));
        let claude = |rows: Vec<Value>| state(SeatCli::Claude, rows);
        assert_eq!(claude(vec![ask()]), LastState::Midway);
        assert_eq!(claude(vec![ask(), call(2, "t1", "Bash")]), LastState::Midway);
        assert_eq!(claude(vec![ask(), text(2), closed(3)]), LastState::Finished);
        assert_eq!(claude(vec![ask(), text(2)]), LastState::Finished);
        assert_eq!(claude(vec![ask(), call(2, "t1", "AskUserQuestion")]), LastState::Question);
        let stopped = user(3, json!([{"type": "text", "text": "[Request interrupted by user]"}]));
        assert_eq!(claude(vec![ask(), call(2, "t1", "Bash"), stopped]), LastState::Stopped);

        let mut error = said(2, "stop_sequence", json!([{"type": "text", "text": "x"}]));
        error["isApiErrorMessage"] = json!(true);
        assert_eq!(claude(vec![ask(), error.clone()]), LastState::Error);
        error["apiError"] = json!("usage_limit_reached");
        error["apiErrorParams"] = json!({"rate_limit_info": {"resetsAt": 1_767_852_480_u64}});
        assert_eq!(claude(vec![ask(), error]), LastState::Limit { reset_at: Some(1_767_852_480_000) });

        let exit = user(5, json!("<command-name>/exit</command-name>"));
        let bye = user(5, json!("<local-command-stdout>Bye!</local-command-stdout>"));
        assert_eq!(claude(vec![ask(), text(2), closed(3), exit.clone(), bye]), LastState::Exited);
        assert_eq!(claude(vec![ask(), call(2, "t1", "Bash"), exit]), LastState::Exited);
    }

    #[test]
    fn work_left_running_is_told_apart_from_a_reply_cut_off_and_is_given_up_after_an_hour() {
        let result = json!({"type": "user", "timestamp": at(3), "toolUseResult": {"backgroundTaskId": "task"},
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "x"}]}});
        let rows = vec![user(1, json!("hi")), call(2, "t1", "Bash"), result, text(4), closed(5)];
        assert_eq!(state(SeatCli::Claude, rows.clone()), LastState::Background);
        let later = judge(SeatCli::Claude, rows, true, Some(ms(5) + 3_700_000));
        assert_eq!(later, RecordEnd { state: LastState::Finished, at: Some(ms(5)) });
    }

    fn result(second: u32, id: &str, value: Value) -> Value {
        json!({"type": "user", "timestamp": at(second), "toolUseResult": value,
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": id, "content": "x"}]}})
    }

    /// A reply that left a command running.
    fn left_running() -> Vec<Value> {
        let command = result(3, "t1", json!({"backgroundTaskId": "task"}));
        vec![user(1, json!("hi")), call(2, "t1", "Bash"), command]
    }

    #[test]
    fn a_restart_within_the_hour_was_cut_off_and_a_later_one_was_not() {
        let planned = |minutes: i64| {
            let due = result(3, "t1", json!({"scheduledFor": ms(3) + minutes * 60_000}));
            vec![user(1, json!("hi")), call(2, "t1", "ScheduleWakeup"), due, text(4), closed(5)]
        };
        assert_eq!(state(SeatCli::Claude, planned(30)), LastState::Background);
        assert_eq!(state(SeatCli::Claude, planned(90)), LastState::Finished);
        // It came, and the reply that followed it is over.
        let mut came = planned(1);
        let mut scheduled = user(70, json!("go"));
        scheduled["turnOrigin"] = json!("scheduled");
        came.extend([scheduled, text(71), closed(72)]);
        assert_eq!(state(SeatCli::Claude, came), LastState::Finished);
    }

    #[test]
    fn a_reply_the_user_stopped_stays_stopped_with_work_left() {
        let mut rows = left_running();
        rows.push(user(4, json!([{"type": "text", "text": "[Request interrupted by user]"}])));
        assert_eq!(state(SeatCli::Claude, rows.clone()), LastState::Stopped);
        rows.push(closed(5));
        assert_eq!(state(SeatCli::Claude, rows), LastState::Stopped);
    }

    #[test]
    fn what_opening_a_conversation_again_writes_changes_nothing() {
        let ended = "<task-notification><task-id>task</task-id><status>stopped</status>\
            <summary>it did not finish before the session ended</summary></task-notification>";
        let reopened = || {
            let mut nothing = said(600, "stop_sequence", json!([{"type": "text", "text": "No response requested."}]));
            nothing["message"]["model"] = json!("<synthetic>");
            let mut go_on = user(600, json!("Continue from where you left off."));
            go_on["isMeta"] = json!(true);
            let mut notice = user(600, json!(ended));
            notice["origin"] = json!({"kind": "task-notification"});
            notice["queueTranscriptOnly"] = json!(true);
            [
                json!({"type": "queue-operation", "operation": "enqueue", "content": ended, "timestamp": at(600)}),
                json!({"type": "queue-operation", "operation": "dequeue", "timestamp": at(600)}),
                notice,
                json!({"type": "attachment", "timestamp": at(600), "attachment": {"type": "hook_success", "hookName": "SessionStart:resume"}}),
                go_on,
                nothing,
            ]
        };
        let asked = vec![user(1, json!("hi")), call(2, "t1", "AskUserQuestion")];
        let mut behind = left_running();
        behind.extend([text(4), closed(5)]);
        for (rows, expected) in [(asked, LastState::Question), (behind.clone(), LastState::Background)] {
            let plain = judge(SeatCli::Claude, rows.clone(), true, None);
            assert_eq!(plain.state, expected);
            let again: Vec<Value> = rows.into_iter().chain(reopened()).chain(reopened()).collect();
            assert_eq!(judge(SeatCli::Claude, again, true, None), plain);
        }
        // Said before the conversation went on, they still end the work of the earlier CLI.
        behind.extend(reopened());
        behind.extend([user(700, json!("go")), text(701), closed(702)]);
        assert_eq!(state(SeatCli::Claude, behind), LastState::Finished);
    }

    #[test]
    fn a_limit_or_an_error_stays_so_with_a_notice_still_waiting() {
        let mut error = said(5, "stop_sequence", json!([{"type": "text", "text": "x"}]));
        error["isApiErrorMessage"] = json!(true);
        let waiting = json!({"type": "queue-operation", "operation": "enqueue", "timestamp": at(6),
            "content": "<task-notification><task-id>task</task-id><status>completed</status></task-notification>"});
        let typed = json!({"type": "queue-operation", "operation": "enqueue", "timestamp": at(7), "content": "next"});
        let after = |last: Value| {
            let mut rows = left_running();
            rows.extend([last, waiting.clone(), typed.clone()]);
            state(SeatCli::Claude, rows)
        };
        assert_eq!(after(error.clone()), LastState::Error);
        error["apiError"] = json!("usage_limit_reached");
        error["apiErrorParams"] = json!({"rate_limit_info": {"resetsAt": 1_767_852_480_u64}});
        assert_eq!(after(error), LastState::Limit { reset_at: Some(1_767_852_480_000) });
    }

    #[test]
    fn an_end_that_tells_nothing_is_unknown() {
        let title = json!({"type": "custom-title", "customTitle": "x"});
        assert_eq!(judge(SeatCli::Claude, vec![title], false, None).state, LastState::Unknown);
        assert_eq!(judge(SeatCli::Codex, Vec::new(), false, None).state, LastState::Unknown);
    }

    #[test]
    fn codex_and_grok_records_say_the_same() {
        let codex = |second: u32, payload: Value| json!({"type": "event_msg", "timestamp": at(second), "payload": payload});
        let begun = || codex(1, json!({"type": "task_started", "turn_id": "t"}));
        assert_eq!(state(SeatCli::Codex, vec![begun()]), LastState::Midway);
        let done = codex(2, json!({"type": "task_complete", "turn_id": "t", "last_agent_message": "x"}));
        assert_eq!(state(SeatCli::Codex, vec![begun(), done]), LastState::Finished);
        let stopped = codex(2, json!({"type": "turn_aborted", "turn_id": "t", "reason": "interrupted"}));
        assert_eq!(state(SeatCli::Codex, vec![begun(), stopped]), LastState::Stopped);

        let grok = |second: u32, kind: &str| json!({"type": kind, "turn_number": 0, "outcome": "completed", "ts": at(second)});
        assert_eq!(state(SeatCli::Grok, vec![grok(1, "turn_started")]), LastState::Midway);
        assert_eq!(state(SeatCli::Grok, vec![grok(1, "turn_started"), grok(2, "turn_ended")]), LastState::Finished);
    }

    fn write(path: &Path, rows: &[Value]) {
        let mut file = File::create(path).unwrap();
        for row in rows {
            writeln!(file, "{row}").unwrap();
        }
    }

    #[test]
    fn only_the_end_is_read_and_pictures_do_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let picture = json!({"n": 1, "data": "QUJD".repeat(700_000)});
        write(&path, &[json!({"n": 0}), picture.clone(), picture.clone(), json!({"n": 2})]);
        let (rows, whole) = tail_rows(&path, MIDWAY_READ_BYTES).unwrap();
        assert_eq!(rows.iter().map(|row| row["n"].as_u64().unwrap()).collect::<Vec<_>>(), [0, 1, 1, 2]);
        assert!(whole);
        assert!(rows[1]["data"].as_str().unwrap().len() < 100);

        let long = json!({"n": 1, "text": "あ ".repeat(300_000)});
        write(&path, &[json!({"n": 0}), long.clone(), long.clone(), json!({"n": 2})]);
        let (rows, whole) = tail_rows(&path, MIDWAY_READ_BYTES).unwrap();
        assert_eq!(rows.iter().map(|row| row["n"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2]);
        assert!(!whole);
    }

    #[test]
    fn a_grok_conversation_without_its_events_is_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let updates = dir.path().join("updates.jsonl");
        write(&updates, &[json!({})]);
        assert_eq!(read_record_end(SeatCli::Grok, &updates, None).unwrap().state, LastState::Unknown);
        write(&dir.path().join("events.jsonl"), &[json!({"type": "turn_started", "turn_number": 0, "ts": at(1)})]);
        assert_eq!(read_record_end(SeatCli::Grok, &updates, None).unwrap().state, LastState::Midway);
    }
}
