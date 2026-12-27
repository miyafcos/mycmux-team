//! Plays every scene of `tests/fixtures/seat_scenes` into `SeatFacts`, line by
//! line, and expects the recorded changes of the seat.
//!
//! A scene file holds one report per line, with `t` in milliseconds from the
//! start of the scene. An answer lists `[t, kind, shown count, other values]`
//! each time one of them changes, looking at every report and every `step_ms`.
//! Other values equal to the plain ones (false, none) are left out.

use super::seat::{Seat, SeatKind};
use super::seat_event::{CliProcess, SeatCli, SeatEvent, SeatHook};
use super::seat_facts::{derive_seat, SeatFacts};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// Folder with `breaks.json` and `answers.json`: the same scenes with reports
/// lost, late, doubled or wrong. Too large to keep in the repository.
const BROKEN_SCENES: &str = "MYCMUX_SEAT_BROKEN_SCENES";

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn scenes_folder() -> PathBuf {
    repository().join("tests/fixtures/seat_scenes")
}

fn read_json(path: &Path) -> Value {
    let text = std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn read_lines(name: &str) -> Vec<Value> {
    let path = scenes_folder().join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    text.lines()
        .map(|line| serde_json::from_str(line).unwrap_or_else(|error| panic!("{name}: {error}")))
        .collect()
}

fn process(line: &Value, id_key: &str, zero: i64) -> Option<CliProcess> {
    line[id_key].as_str().map(|id| CliProcess {
        id: id.to_string(),
        started_at: zero + line["at"].as_i64().unwrap_or(0),
    })
}

/// `None` for a line that reports nothing (the screen was read and showed no prompt).
fn event(line: &Value, zero: i64) -> Option<SeatEvent> {
    let text = |key: &str| line[key].as_str().map(str::to_string);
    let time = |key: &str| line[key].as_i64().map(|t| zero + t);
    let flag = || line["value"].as_bool().unwrap_or(true);
    Some(match line["src"].as_str()? {
        "session" => SeatEvent::Conversation(text("id")?),
        "record" => SeatEvent::Record(line["row"].clone()),
        "hook" => SeatEvent::Hook(SeatHook {
            event: text("event")?,
            fired_at: time("fired_at"),
            agent_id: text("agent_id"),
            tool_name: text("tool_name"),
            tool_use_id: text("tool_use_id"),
            tool_key: text("tool_key"),
            notification_type: text("notification_type"),
            reason: text("reason"),
            background_tasks: line["background_tasks"].as_array().map(|tasks| {
                tasks
                    .iter()
                    .filter(|task| task["status"] == "running")
                    .filter_map(|task| task["type"].as_str().map(str::to_string))
                    .collect()
            }),
            resume_at: None,
            cron_runs: None,
        }),
        "own" => SeatEvent::StatusFile {
            status: text("status")?,
            waiting_for: text("waitingFor"),
            process: process(line, "pid", zero),
        },
        "process" => SeatEvent::Process {
            process: process(line, "id", zero),
            last_seen: time("last_seen"),
        },
        "screen" => SeatEvent::Screen {
            approval: match line["prompt"].as_str()? {
                "approval" => true,
                _ => false,
            },
        },
        "child" => SeatEvent::Child {
            id: text("id")?,
            ended: line["end"] == true,
        },
        "child_answer" => SeatEvent::ChildAnswered {
            id: text("id")?,
            at: time("at")?,
        },
        "app" => match line["event"].as_str()? {
            "opened" => SeatEvent::Opened,
            "usage_ok" => SeatEvent::UsageAvailable,
            "done" => SeatEvent::Done(flag()),
            "child" => SeatEvent::AskedByAnother(flag()),
            "child_tabs" => SeatEvent::RunningChildTabs(line["value"].as_u64().unwrap_or(0) as u32),
            "resume_at" => SeatEvent::ResumeAt(time("value")),
            other => panic!("unknown value from the app: {other}"),
        },
        other => panic!("unknown source: {other}"),
    })
}

/// One entry of an answer, in the form the answers are written in.
fn entry(seat: &Seat, t: i64, zero: i64) -> Value {
    let since_zero = |at: u64| at as i64 - zero;
    let mut more = Map::new();
    if let Some(since) = seat.since {
        more.insert("since".into(), json!(since_zero(since)));
    }
    for (name, set) in [
        ("turn_active", seat.turn_active),
        ("needs_you", seat.needs_you),
        ("unread", seat.unread),
        ("review", seat.review),
        ("limit_reset", seat.limit_reset),
    ] {
        if set {
            more.insert(name.into(), json!(true));
        }
    }
    if let Some(reason) = seat.error_reason {
        more.insert("error".into(), json!(reason));
    }
    if let Some(at) = seat.resume_at {
        more.insert("resume_at".into(), json!(since_zero(at)));
    }
    if seat.ask.as_ref().is_some_and(|ask| !ask.blocking) {
        more.insert("ask_blocks".into(), json!(false));
    }
    if seat.work.count != seat.work.shown {
        more.insert("work".into(), json!(seat.work.count));
    }
    json!([t, seat.kind, seat.work.shown, more])
}

fn play(lines: &[Value], cli: SeatCli, span: i64, step: i64, whole: bool, zero: i64) -> Vec<Value> {
    let time = |line: &Value| line["t"].as_i64().expect("every line has a time");
    let marks: BTreeSet<i64> = lines.iter().map(time).chain((0..=span).step_by(step as usize)).collect();
    let mut facts = SeatFacts::new(cli);
    facts.set_whole(whole);
    let mut changes: Vec<Value> = Vec::new();
    let mut next = 0;
    for t in marks {
        while next < lines.len() && time(&lines[next]) <= t {
            if let Some(event) = event(&lines[next], zero) {
                facts.apply((zero + time(&lines[next])) as u64, event);
            }
            next += 1;
        }
        let now = entry(&derive_seat(&facts, (zero + t) as u64), t, zero);
        if changes.last().is_none_or(|last| last.as_array().unwrap()[1..] != now.as_array().unwrap()[1..]) {
            changes.push(now);
        }
    }
    changes
}

fn cli_named(name: &str) -> SeatCli {
    match name {
        "claude" => SeatCli::Claude,
        "codex" => SeatCli::Codex,
        "grok" => SeatCli::Grok,
        other => panic!("unknown CLI: {other}"),
    }
}

/// Where the two first part, short enough to read for a hundred scenes.
fn difference(found: &[Value], expected: &Value) -> Option<String> {
    let expected = expected.as_array().expect("an answer is a list");
    let at = (0..found.len().max(expected.len())).find(|&n| found.get(n) != expected.get(n))?;
    let show = |value: Option<&Value>| value.map_or_else(|| "nothing".to_string(), Value::to_string);
    Some(format!("change {at}: got {}, expected {}", show(found.get(at)), show(expected.get(at))))
}

fn report(differences: Vec<String>, played: usize) {
    assert!(
        differences.is_empty(),
        "{} of {played} differ:\n{}",
        differences.len(),
        differences.join("\n")
    );
}

#[test]
fn every_scene_changes_as_recorded() {
    let index = read_json(&scenes_folder().join("answers.json"));
    let zero = index["zero_unix_ms"].as_i64().unwrap();
    let step = index["step_ms"].as_i64().unwrap();
    let scenes = index["scenes"].as_array().unwrap();
    assert_eq!(scenes.len(), 110);
    let mut differences = Vec::new();
    for scene in scenes {
        let name = scene["file"].as_str().unwrap();
        let found = play(
            &read_lines(name),
            cli_named(scene["cli"].as_str().unwrap()),
            scene["span_ms"].as_i64().unwrap(),
            step,
            scene["whole"].as_bool().unwrap_or(true),
            zero,
        );
        if let Some(found) = difference(&found, &scene["changes"]) {
            differences.push(format!("{name}: {found}"));
        }
    }
    report(differences, scenes.len());
}

/// The lines of a broken scene: a number keeps that line, `[number, changes]`
/// alters it (null removes a value, except `waitingFor`) and `[-1, line]` adds one.
fn broken(before: &[Value], entries: &[Value]) -> Vec<Value> {
    entries
        .iter()
        .map(|entry| {
            let (number, changes) = match entry.as_array() {
                Some(pair) => (pair[0].as_i64().unwrap(), pair[1].as_object()),
                None => (entry.as_i64().unwrap(), None),
            };
            let Ok(number) = usize::try_from(number) else {
                return Value::Object(changes.expect("an added line").clone());
            };
            let mut line = before[number].as_object().expect("a line is an object").clone();
            for (key, value) in changes.into_iter().flatten() {
                if value.is_null() && key != "waitingFor" {
                    line.remove(key);
                } else {
                    line.insert(key.clone(), value.clone());
                }
            }
            Value::Object(line)
        })
        .collect()
}

#[test]
#[ignore = "needs the broken scenes: set MYCMUX_SEAT_BROKEN_SCENES and pass --include-ignored"]
fn broken_scenes_change_as_recorded() {
    let folder = std::env::var_os(BROKEN_SCENES).expect("the folder of the broken scenes");
    let folder = repository().join(folder);
    let breaks = read_json(&folder.join("breaks.json"));
    let answers = read_json(&folder.join("answers.json"));
    let index = read_json(&scenes_folder().join("answers.json"));
    let zero = index["zero_unix_ms"].as_i64().unwrap();
    let step = index["step_ms"].as_i64().unwrap();
    let mut differences = Vec::new();
    let mut played = 0;
    for scene in index["scenes"].as_array().unwrap() {
        let name = scene["file"].as_str().unwrap();
        let Some(ways) = breaks["scenes"][name].as_object() else {
            continue;
        };
        let lines = read_lines(name);
        for (way, entries) in ways {
            let found = play(
                &broken(&lines, entries.as_array().unwrap()),
                SeatCli::Claude,
                scene["span_ms"].as_i64().unwrap(),
                step,
                true,
                zero,
            );
            played += 1;
            if let Some(found) = difference(&found, &answers["scenes"][name][way]) {
                differences.push(format!("{name} {way}: {found}"));
            }
        }
    }
    assert_eq!(played, 39 * 24, "incomplete broken scenes in {}", folder.display());
    report(differences, played);
}

/// These three faults need the real file reader and a new worker, so the
/// recorded scenes alone suffice, without the external set of broken inputs.
#[test]
fn broken_json_a_reused_pid_and_an_app_restart_during_each_reply() {
    use super::cli_status::ProcessId;
    use super::seat_worker::tests::seat_at_start;

    let index = read_json(&scenes_folder().join("answers.json"));
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let process = ProcessId { pid: 7, started_at: index["zero_unix_ms"].as_u64().unwrap() / 1_000 - 86_400 };
    let file = sessions.join(format!("{}.json", process.pid));
    let tab = "scene-reader";
    let ticks = (process.started_at + 11_644_473_600) * 10_000_000;
    let mut report = json!({
        "pid": process.pid, "sessionId": format!("{tab}-talk"),
        "procStart": ticks, "startedAt": process.started_at * 1_000,
        "status": "waiting", "waitingFor": "permission prompt"
    });
    let valid = serde_json::to_vec(&report).unwrap();
    report["procStart"] = json!(ticks - 60 * 10_000_000);
    let earlier = serde_json::to_vec(&report).unwrap();

    let mut played = 0;
    for scene in index["scenes"].as_array().unwrap() {
        let name = scene["file"].as_str().unwrap();
        if scene["cli"] != "claude" || !name.as_bytes()[0].is_ascii_digit() {
            continue;
        }
        // Stop the record at a request in the middle of an active reply.
        let mut rows: Vec<_> = read_lines(name)
            .into_iter()
            .filter(|line| line["src"] == "record")
            .map(|mut line| line["row"].take())
            .collect();
        let last = rows
            .iter()
            .enumerate()
            .filter(|(_, row)| {
                row["type"] == "api-request"
                    && row["querySource"].as_str().is_some_and(|s| s.starts_with("repl_main_thread"))
            })
            .map(|(i, _)| i)
            .min_by_key(|i| i.abs_diff(rows.len() / 2))
            .unwrap_or_else(|| panic!("{name}: no request"));
        rows.truncate(last + 1);

        let with_file = |contents: &[u8]| {
            std::fs::write(&file, contents).unwrap();
            seat_at_start(tab, &rows, Some((process, folder.path()))).kind
        };
        // A valid report must reach the seat, or both rejection tests are vacuous.
        assert_eq!(with_file(&valid), SeatKind::NeedsAnswer, "{name} valid file");
        assert_eq!(with_file(&valid[..valid.len() - 1]), SeatKind::Working, "{name} truncated JSON");
        assert_eq!(with_file(&earlier), SeatKind::Working, "{name} reused PID");

        let restarted = seat_at_start(tab, &rows, None);
        assert_eq!(restarted.kind, SeatKind::Cut, "{name} after restart");
        assert!(restarted.needs_you && !restarted.review && restarted.ask.is_none(), "{name}");
        assert_eq!(restarted.work.count, Some(0), "{name}");
        played += 1;
    }
    assert_eq!(played, 39);
}

/// Scenes in which the conversation asks a question or for an approval.
const ASKING: [&str; 5] = [
    "05_permission_with_subagents.jsonl",
    "10a_permission_then_long_run_a.jsonl",
    "27_questions.jsonl",
    "28_permission_times_out.jsonl",
    "M10_mcp_permission.jsonl",
];

fn time_of(line: &Value) -> i64 {
    line["t"].as_i64().expect("every line has a time")
}

fn apply_at(facts: &mut SeatFacts, line: &Value, t: i64, zero: i64) {
    if let Some(event) = event(line, zero) {
        facts.apply((zero + t) as u64, event);
    }
}

/// The number the user would be told at `t`, while an answer is needed.
fn number(facts: &SeatFacts, t: i64, zero: i64) -> Option<String> {
    let now = (zero + t) as u64;
    let asks = derive_seat(facts, now).kind == SeatKind::NeedsAnswer;
    asks.then(|| facts.attention_id(now).expect("a number for the question"))
}

/// The numbers in the order they were told. One stretch of needing an answer has
/// one number.
fn told(seen: impl Iterator<Item = (i64, Option<String>)>, what: &str) -> Vec<String> {
    let mut numbers: Vec<String> = Vec::new();
    let mut open: Option<String> = None;
    for (t, number) in seen {
        if let (Some(open), Some(number)) = (&open, &number) {
            assert_eq!(open, number, "{what}: the number changed at {t}");
        }
        if let Some(number) = &number {
            if numbers.last() != Some(number) {
                numbers.push(number.clone());
            }
        }
        open = number;
    }
    numbers
}

/// As the scene goes on.
fn followed(lines: &[Value], marks: &BTreeSet<i64>, zero: i64, what: &str) -> Vec<String> {
    let mut facts = SeatFacts::new(SeatCli::Claude);
    let mut next = 0;
    let seen = marks.iter().map(|&t| {
        while next < lines.len() && time_of(&lines[next]) <= t {
            apply_at(&mut facts, &lines[next], time_of(&lines[next]), zero);
            next += 1;
        }
        (t, number(&facts, t, zero))
    });
    told(seen, what)
}

/// As an app that starts at each moment finds it: the whole record, then what the
/// status file says by then. No hook is left.
fn read_again(lines: &[Value], marks: &BTreeSet<i64>, zero: i64, what: &str) -> Vec<String> {
    let moved_on = |line: &Value| {
        let row = &line["row"];
        let parts = row["message"]["content"].as_array();
        row["type"] == "call-started"
            || parts.is_some_and(|parts| parts.iter().any(|part| part["type"] == "tool_result"))
    };
    let seen = marks.iter().filter_map(|&t| {
        let so_far = || lines.iter().take_while(|line| time_of(line) <= t);
        let status = so_far().filter(|line| line["src"] == "own").last();
        // For a moment after an answer the file still says `waiting`. Which question
        // that was about cannot be told by then.
        let behind = status.is_some_and(|status| {
            status["status"] == "waiting"
                && so_far().any(|line| time_of(line) > time_of(status) && moved_on(line))
        });
        if behind {
            return None;
        }
        let mut facts = SeatFacts::new(SeatCli::Claude);
        for line in so_far().filter(|line| matches!(line["src"].as_str(), Some("session" | "process" | "record"))) {
            apply_at(&mut facts, line, time_of(line), zero);
        }
        if let Some(status) = status {
            apply_at(&mut facts, status, t, zero);
        }
        Some((t, number(&facts, t, zero)))
    });
    told(seen, what)
}

#[test]
fn a_question_keeps_one_number_however_it_became_known() {
    let index = read_json(&scenes_folder().join("answers.json"));
    let zero = index["zero_unix_ms"].as_i64().unwrap();
    let step = index["step_ms"].as_i64().unwrap() as usize;
    for name in ASKING {
        let scene = index["scenes"].as_array().unwrap().iter().find(|scene| scene["file"] == name).unwrap();
        let mut lines = read_lines(name);
        // Real records name every row; the scenes leave that out.
        for (n, line) in lines.iter_mut().enumerate() {
            if line["src"] == "record" {
                line["row"]["uuid"] = json!(format!("row-{n}"));
            }
        }
        let span = scene["span_ms"].as_i64().unwrap();
        let marks: BTreeSet<i64> = lines.iter().map(time_of).chain((0..=span).step_by(step)).collect();
        let without = |gone: fn(&Value) -> bool| -> Vec<Value> {
            lines.iter().filter(|line| !gone(line)).cloned().collect()
        };
        let no_hooks = without(|line| line["src"] == "hook");
        let no_requests = without(|line| line["src"] == "hook" && line["event"] == "PermissionRequest");
        let numbers = followed(&lines, &marks, zero, name);
        assert!(!numbers.is_empty(), "{name}: nothing was asked");
        assert_eq!(followed(&no_hooks, &marks, zero, name), numbers, "{name} without hooks");
        assert_eq!(followed(&no_requests, &marks, zero, name), numbers, "{name} without PermissionRequest");
        assert_eq!(read_again(&lines, &marks, zero, name), numbers, "{name} read again");
    }
}

#[test]
fn another_subagent_that_fails_leaves_the_question_and_the_approval() {
    let zero = 1_000_000_000_000;
    let record = |row: Value| json!({"t": 0, "src": "record", "row": row});
    let call = |message: &str, id: &str, name: &str| {
        record(json!({"type": "assistant", "message": {"id": message, "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": id, "name": name}]}}))
    };
    let started = |id: &str, agent: &str| {
        record(json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": id}]},
            "toolUseResult": {"isAsync": true, "agentId": agent}}))
    };
    let failed = "<task-notification><task-id>agent_2</task-id><status>failed</status></task-notification>";
    let lines = [
        json!({"t": 0, "src": "session", "id": "talk"}),
        record(json!({"type": "user", "origin": {"kind": "human"}, "message": {"content": "go"}})),
        call("m1", "call_1", "Agent"),
        started("call_1", "agent_1"),
        call("m2", "call_2", "Agent"),
        started("call_2", "agent_2"),
        call("m3", "call_3", "AskUserQuestion"),
        json!({"t": 0, "src": "hook", "event": "PermissionRequest", "agent_id": "agent_1", "tool_name": "Bash"}),
        record(json!({"type": "queue-operation", "operation": "enqueue", "content": failed})),
        record(json!({"type": "attachment", "attachment": {"type": "queued_command", "prompt": failed}})),
        record(json!({"type": "attachment",
            "attachment": {"type": "task_status", "taskId": "agent_2", "status": "failed"}})),
    ];
    let mut facts = SeatFacts::new(SeatCli::Claude);
    for line in &lines {
        apply_at(&mut facts, line, 0, zero);
    }
    let seat = derive_seat(&facts, (zero + 2_000) as u64);
    assert_eq!(seat.kind, SeatKind::NeedsAnswer);
    assert_eq!(seat.ask.map(|ask| ask.count), Some(2));
}
