//! Work a `Seat` does not count: a restart or a cron job that is only due later,
//! and the children of a Codex conversation. Whoever stops idle CLIs must leave
//! a conversation alone while there is any.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::Path;

use serde_json::Value;

use super::adapter::parse_timestamp;

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;
/// A missed start must not hide the next job.
const RESUME_GRACE: i64 = 2 * MINUTE;
/// Claude Code drops a repeating job after this long if its result names no age.
const REPEAT_AGE: i64 = 7 * DAY;
/// A child that wrote nothing for this long, with no end, is not waited for.
const CHILD_SILENCE: i64 = 6 * 60 * MINUTE;
/// A new time for the unnamed wakeup replaces the previous one.
pub(crate) const WAKEUP: &str = "/wake";
const MARKS: [&str; 6] = [
    "\"CronCreate\"", "\"CronDelete\"", "\"ScheduleWakeup\"", "\"SubAgentActivity\"",
    "\"scheduled_task_fire\"", "\"turnOrigin\"",
];

#[derive(Debug, Clone)]
enum Asked {
    Wakeup,
    Cron { within_a_day: bool },
    Delete(String),
}

#[derive(Debug, Clone)]
struct Timer {
    made: i64,
    /// The next occurrence from a one-shot result or a Stop list.
    due: Option<i64>,
    until: i64,
    wakeup: bool,
}

#[derive(Debug, Clone)]
struct Child {
    began: i64,
    heard: i64,
    running: bool,
}

/// Times are Unix milliseconds. `started` is when the CLI's process began, if
/// known: an earlier process took its wakeup and its children with it, but a
/// resumed conversation gets its cron jobs back.
#[derive(Debug, Clone, Default)]
pub struct WaitingWork {
    asked: HashMap<String, Asked>,
    timers: HashMap<String, Timer>,
    listed_at: Option<i64>,
    fired: Option<String>,
    children: HashMap<String, Child>,
}

impl WaitingWork {
    /// The whole record, because a job can be far older than the part a
    /// `SeatReader` starts with. An error means the work cannot be checked.
    pub fn of_record(path: &Path) -> io::Result<Self> {
        if path.extension().is_some_and(|kind| kind == "zst") {
            return Err(io::Error::new(io::ErrorKind::Unsupported, "a compressed record"));
        }
        let mut work = Self::default();
        let mut file = BufReader::new(File::open(path)?);
        let mut line = Vec::new();
        loop {
            line.clear();
            if file.read_until(b'\n', &mut line)? == 0 {
                return Ok(work);
            }
            let Ok(text) = std::str::from_utf8(&line) else { continue };
            if MARKS.iter().any(|mark| text.contains(*mark)) || work.asked.keys().any(|id| text.contains(id.as_str())) {
                if let Ok(row) = serde_json::from_str::<Value>(text) {
                    work.feed(&row);
                }
            }
        }
    }

    /// One row of a Claude Code or Codex record, in order.
    pub fn feed(&mut self, row: &Value) {
        self.feed_at(row, 0);
    }

    pub(crate) fn feed_at(&mut self, row: &Value, read_at: i64) {
        let at = row["timestamp"].as_str().and_then(parse_timestamp).unwrap_or(read_at);
        match row["type"].as_str() {
            Some("assistant") => {
                for part in row["message"]["content"].as_array().into_iter().flatten() {
                    self.call(part);
                }
            }
            Some("user") => {
                if row["turnOrigin"] == "scheduled" && row["queueTranscriptOnly"] != true {
                    let fired = self.fired.take();
                    self.started(job_id(row).or(fired.as_deref()), at);
                }
                for part in row["message"]["content"].as_array().into_iter().flatten() {
                    let Some(call) = part["tool_use_id"].as_str() else { continue };
                    let Some(asked) = self.asked.remove(call) else { continue };
                    if part["is_error"] != true && row["toolUseResult"]["success"] != false {
                        self.answer(asked, &row["toolUseResult"], at);
                    }
                }
            }
            // Firing only queues a request. The scheduled turn may never begin.
            Some("system") if row["subtype"] == "scheduled_task_fire" => {
                self.fired = job_id(row).map(str::to_owned);
            }
            Some("event_msg") => self.codex_child(&row["payload"], at),
            _ => {}
        }
    }

    fn started(&mut self, id: Option<&str>, at: i64) {
        if let Some(id) = id {
            if self.timers.get(id).is_some_and(|timer| timer.due.is_some() && timer.made <= at) {
                self.timers.remove(id);
            }
            return;
        }
        let nearest = self.timers.iter()
            .filter_map(|(id, timer)| timer.due.filter(|due| timer.made <= at && *due <= at).map(|due| (due, id)))
            .max().map(|(_, id)| id.clone());
        if let Some(id) = nearest {
            self.timers.remove(&id);
        }
    }

    /// A Stop lists cron jobs only. A wakeup is independent of that list.
    pub(crate) fn list_crons(&mut self, runs: Vec<(String, i64)>, at: i64) {
        self.listed_at = Some(at);
        let mut old = std::mem::take(&mut self.timers);
        for (index, (mut id, due)) in runs.into_iter().enumerate() {
            if id.is_empty() {
                // Older helpers supplied just the next time.
                id = old.iter().find(|(_, timer)| !timer.wakeup && timer.due == Some(due))
                    .map(|(id, _)| id.clone()).unwrap_or_else(|| format!("/cron/{index}"));
            }
            old.remove(&id);
            self.set_due(id, Some(due), at, false);
        }
        self.timers.extend(old.into_iter().filter(|(_, timer)| timer.wakeup));
    }

    pub(crate) fn set_due(&mut self, id: String, due: Option<i64>, made: i64, wakeup: bool) {
        if let Some(due) = due {
            self.timers.insert(id, Timer { made, due: Some(due), until: due.saturating_add(RESUME_GRACE), wakeup });
        } else {
            self.timers.remove(&id);
        }
    }

    /// A process that ended took its wakeup along.
    pub(crate) fn drop_wakeups_before(&mut self, started: i64) {
        self.timers.retain(|_, timer| !timer.wakeup || timer.made >= started);
    }

    pub(crate) fn restart(&mut self) {
        self.timers.retain(|_, timer| !timer.wakeup);
        self.asked.clear();
        self.fired = None;
        self.listed_at = None;
    }

    fn call(&mut self, part: &Value) {
        if part["type"] != "tool_use" {
            return;
        }
        let input = &part["input"];
        let asked = match part["name"].as_str() {
            Some("ScheduleWakeup") => Asked::Wakeup,
            Some("CronCreate") => Asked::Cron { within_a_day: input["cron"].as_str().is_some_and(within_a_day) },
            Some("CronDelete") => Asked::Delete(input["id"].as_str().unwrap_or_default().to_string()),
            _ => return,
        };
        if let Some(id) = part["id"].as_str().filter(|id| !id.is_empty()) {
            self.asked.insert(id.to_string(), asked);
        }
    }

    fn answer(&mut self, asked: Asked, result: &Value, at: i64) {
        // The end hook can reach us before the tool rows of the same reply.
        if matches!(asked, Asked::Cron { .. }) && at != 0 && self.listed_at.is_some_and(|listed| at <= listed) {
            return;
        }
        match asked {
            Asked::Wakeup if result["stopped"] == true => self.timers.retain(|_, timer| !timer.wakeup),
            Asked::Wakeup => {
                // A number in current versions, a date in older ones.
                let due = number(&result["scheduledFor"])
                    .or_else(|| result["scheduledFor"].as_str().and_then(parse_timestamp));
                if let Some(due) = due {
                    let id = result["id"].as_str().unwrap_or(WAKEUP);
                    self.set_due(id.to_string(), Some(due), at, true);
                }
            }
            Asked::Cron { within_a_day } => {
                let Some(id) = result["id"].as_str() else { return };
                let due = number(&result["nextFireAt"]).filter(|_| result["recurring"] == false);
                let until = if result["recurring"] == false {
                    due.map_or(at + DAY, |due| due.saturating_add(RESUME_GRACE))
                } else if within_a_day {
                    at + number(&result["maxAgeMs"]).unwrap_or(REPEAT_AGE)
                } else {
                    return;
                };
                self.timers.insert(id.to_string(), Timer { made: at, due, until, wakeup: false });
            }
            Asked::Delete(id) => {
                if self.timers.remove(&id).is_none() && self.timers.values().filter(|timer| !timer.wakeup).count() == 1 {
                    self.timers.remove("/cron/0");
                }
            }
        }
    }

    /// The parent's row about a child. A child that had ended runs again when it
    /// is spoken to; one this conversation never started is someone else's.
    fn codex_child(&mut self, payload: &Value, at: i64) {
        let item = &payload["item"];
        if item["type"] != "SubAgentActivity" {
            return;
        }
        let Some(id) = item["agent_thread_id"].as_str().filter(|id| payload["thread_id"] != **id) else {
            return;
        };
        match item["kind"].as_str() {
            Some("started") => {
                self.children.insert(id.to_string(), Child { began: at, heard: at, running: true });
            }
            Some("interacted") => {
                if let Some(child) = self.children.get_mut(id) {
                    *child = Child { began: at, heard: at, running: true };
                }
            }
            Some("completed" | "failed" | "stopped" | "interrupted" | "cancelled") => {
                if let Some(child) = self.children.get_mut(id) {
                    child.running = false;
                }
            }
            _ => {}
        }
    }

    /// The child's own record grew, so it is alive however long it takes, unless
    /// that record says it `ended`. The parent is not always told.
    pub fn heard(&mut self, child_id: &str, at: i64, ended: bool) {
        if let Some(child) = self.children.get_mut(child_id) {
            child.heard = child.heard.max(at);
            child.running = !ended;
        }
    }

    /// The Codex children that still run, by their `agent_thread_id`.
    pub fn running_children(&self, now: i64, started: Option<i64>) -> Vec<&str> {
        let mut ids: Vec<&str> = self
            .children
            .iter()
            .filter(|(_, child)| {
                child.running && now - child.heard < CHILD_SILENCE && started.is_none_or(|started| child.began >= started)
            })
            .map(|(id, _)| id.as_str())
            .collect();
        ids.sort_unstable();
        ids
    }

    fn due(&self, now: i64, started: Option<i64>) -> impl Iterator<Item = &Timer> {
        self.timers.values().filter(move |timer| {
            now <= timer.until && (!timer.wakeup || started.is_none_or(|started| timer.made >= started))
        })
    }

    /// Scheduled restarts and cron jobs that are still to come.
    pub fn scheduled(&self, now: i64, started: Option<i64>) -> usize {
        self.due(now, started).count()
    }

    pub(crate) fn next_run(&self, now: i64) -> Option<i64> {
        self.timers.values().filter_map(|timer| timer.due.filter(|_| now < timer.until)).min()
    }

    /// When the conversation continues by itself because of a scheduled wakeup;
    /// this is the value of `SeatEvent::ResumeAt`.
    pub fn resume_at(&self, now: i64, started: Option<i64>) -> Option<i64> {
        self.due(now, started).filter(|timer| timer.wakeup).filter_map(|timer| timer.due).min()
    }

    /// When the next one-shot job is due.
    pub fn once_at(&self, now: i64) -> Option<i64> {
        self.due(now, None).filter(|timer| !timer.wakeup && now < timer.until).filter_map(|timer| timer.due).min()
    }
}

fn job_id(row: &Value) -> Option<&str> {
    ["scheduledTaskId", "scheduled_task_id", "cronId", "cron_id", "taskId", "task_id", "id"].iter()
        .find_map(|key| row[*key].as_str().filter(|id| !id.is_empty()))
}

/// Whether a repeating job fires at least about once a day. A list or a range of
/// weekdays counts, one weekday or a day of the month does not.
fn within_a_day(cron: &str) -> bool {
    let fields: Vec<&str> = cron.split_whitespace().collect();
    matches!(fields.as_slice(), [_, _, "*", "*", week] if *week == "*" || week.contains(['-', ',']))
}

fn number(value: &Value) -> Option<i64> {
    value.as_f64().map(|number| number as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    const HOUR: i64 = 60 * MINUTE;
    const T: i64 = 1_797_000_000_000;

    fn stamp(at: i64) -> String {
        chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339()
    }

    /// A call and its result, in the shape Claude Code writes.
    fn tool(call: &str, name: &str, input: Value, result: Value, at: i64) -> [Value; 2] {
        [
            json!({"type": "assistant", "timestamp": stamp(at), "message": {"content": [
                {"type": "tool_use", "id": call, "name": name, "input": input}]}}),
            json!({"type": "user", "timestamp": stamp(at), "toolUseResult": result, "message": {"content": [
                {"type": "tool_result", "tool_use_id": call, "content": "ok"}]}}),
        ]
    }

    fn fed(rows: &[Value]) -> WaitingWork {
        let mut work = WaitingWork::default();
        rows.iter().for_each(|row| work.feed(row));
        work
    }

    fn cron(call: &str, id: &str, expression: &str, recurring: bool, next: i64) -> [Value; 2] {
        let mut result = json!({"id": id, "recurring": recurring, "durable": false, "nextFireAt": next});
        if recurring {
            result["maxAgeMs"] = json!(REPEAT_AGE);
        }
        tool(call, "CronCreate", json!({"cron": expression, "recurring": recurring}), result, T)
    }

    #[test]
    fn a_wakeup_written_as_a_number_is_waited_for_until_it_is_due() {
        for due in [json!(T + 12 * HOUR), json!(stamp(T + 12 * HOUR))] {
            let work = fed(&tool("w1", "ScheduleWakeup", json!({}), json!({"scheduledFor": due}), T));
            assert_eq!(work.resume_at(T + HOUR, None), Some(T + 12 * HOUR));
            assert_eq!(work.scheduled(T + 12 * HOUR, Some(T - 1)), 1);
            assert_eq!(work.scheduled(T + 12 * HOUR + 2 * MINUTE, None), 1, "it can be late");
            assert_eq!(work.scheduled(T + 12 * HOUR + 3 * MINUTE, None), 0);
            assert_eq!(work.scheduled(T + HOUR, Some(T + 1)), 0, "another process holds nothing of it");
        }
    }

    #[test]
    fn a_wakeup_planned_again_replaces_the_one_before() {
        for (first, second) in [(HOUR, 2 * HOUR), (2 * HOUR, HOUR)] {
            let mut rows = tool("w1", "ScheduleWakeup", json!({}), json!({"scheduledFor": T + first}), T).to_vec();
            rows.extend(tool("w2", "ScheduleWakeup", json!({}), json!({"scheduledFor": T + second}), T + 1));
            assert_eq!((fed(&rows).resume_at(T + 2, None), fed(&rows).scheduled(T + 2, None)), (Some(T + second), 1));
        }
    }

    #[test]
    fn stopping_a_loop_forgets_its_wakeup() {
        let mut rows = tool("w1", "ScheduleWakeup", json!({}), json!({"scheduledFor": T + HOUR}), T).to_vec();
        rows.extend(tool("w2", "ScheduleWakeup", json!({"stop": true}), json!({"scheduledFor": 0, "stopped": true}), T));
        assert_eq!(fed(&rows).scheduled(T, None), 0);
    }

    #[test]
    fn cron_jobs_within_a_day_hold_until_they_expire_or_are_deleted() {
        let mut rows = cron("c1", "often", "7,22,37,52 * * * *", true, T).to_vec();
        rows.extend(cron("c2", "weekdays", "0 9 * * 1-5", true, T));
        rows.extend(cron("c3", "weekly", "0 9 * * 1", true, T));
        rows.extend(cron("c4", "monthly", "0 9 1 * *", true, T));
        rows.extend(cron("c5", "once", "1 9 9 12 *", false, T + 3 * DAY));
        assert_eq!(fed(&rows).scheduled(T + DAY, None), 3);
        assert_eq!(fed(&rows).scheduled(T + 3 * DAY + 20 * MINUTE, None), 2);
        assert_eq!(fed(&rows).scheduled(T + 8 * DAY, None), 0);
        assert_eq!(fed(&rows).resume_at(T, None), None);
        assert_eq!(fed(&rows).scheduled(T + DAY, Some(T + HOUR)), 3, "a resumed conversation gets them back");
        rows.extend(tool("d1", "CronDelete", json!({"id": "often"}), json!({"id": "often"}), T));
        assert_eq!(fed(&rows).scheduled(T + DAY, None), 2);
    }

    #[test]
    fn what_ran_is_not_waited_for_any_more() {
        let mut rows = tool("w1", "ScheduleWakeup", json!({}), json!({"scheduledFor": T + HOUR}), T).to_vec();
        rows.extend(cron("c1", "once", "1 9 9 12 *", false, T + 2 * HOUR));
        rows.extend(cron("c2", "often", "*/30 * * * *", true, T));
        let mut work = fed(&rows);
        assert_eq!((work.resume_at(T, None), work.once_at(T)), (Some(T + HOUR), Some(T + 2 * HOUR)));
        let fire = |at: i64| json!({"type": "system", "subtype": "scheduled_task_fire", "timestamp": stamp(at)});
        let start = |at: i64| json!({"type":"user","turnOrigin":"scheduled","timestamp":stamp(at)});
        work.feed(&fire(T + HOUR - 1));
        assert_eq!(work.resume_at(T + HOUR, None), Some(T + HOUR), "firing is not a reply");
        work.feed(&start(T + HOUR));
        assert_eq!((work.resume_at(T + HOUR, None), work.once_at(T + HOUR)), (None, Some(T + 2 * HOUR)));
        work.feed(&fire(T + 2 * HOUR + MINUTE));
        work.feed(&start(T + 2 * HOUR + MINUTE));
        assert_eq!((work.once_at(T + 2 * HOUR), work.scheduled(T + 2 * HOUR, None)), (None, 1), "the repeating one");
    }

    #[test]
    fn only_the_job_that_started_leaves_the_schedule() {
        let due = T + HOUR;
        let mut rows = tool("w", "ScheduleWakeup", json!({}), json!({"scheduledFor": due}), T).to_vec();
        rows.extend(cron("c1", "earlier", "* * * * *", false, due - 5_000));
        rows.extend(cron("c2", "later", "* * * * *", false, due + 30_000));
        let mut work = fed(&rows);
        work.feed(&json!({"type":"system","subtype":"scheduled_task_fire","timestamp":stamp(due)}));
        assert_eq!(work.scheduled(due, None), 3);
        work.feed(&json!({"type":"user","turnOrigin":"scheduled","timestamp":stamp(due + 1)}));
        assert_eq!(work.resume_at(due, None), None);
        assert_eq!(work.scheduled(due, None), 2);
        work.feed(&json!({"type":"system","subtype":"scheduled_task_fire","taskId":"earlier","timestamp":stamp(due+30_000)}));
        work.feed(&json!({"type":"user","turnOrigin":"scheduled","timestamp":stamp(due + 31_000)}));
        assert_eq!(work.once_at(due + 31_000), Some(due + 30_000), "the id overrides proximity");
    }

    #[test]
    fn scanning_a_whole_record_finds_the_scheduled_start_among_unrelated_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plans.jsonl");
        let mut file = File::create(&path).unwrap();
        for row in cron("c", "once", "* * * * *", false, T + HOUR) {
            writeln!(file, "{row}").unwrap();
        }
        for _ in 0..1_000 {
            writeln!(file, "{}", json!({"type":"assistant","message":{"content":[]}})).unwrap();
        }
        let start = json!({"type":"user","turnOrigin":"scheduled","timestamp":stamp(T + HOUR)});
        writeln!(file, "{start}").unwrap();
        assert_eq!(WaitingWork::of_record(&path).unwrap().scheduled(T + HOUR, None), 0);
    }

    #[test]
    fn a_refused_call_holds_nothing() {
        let mut rows = tool("w1", "ScheduleWakeup", json!({}), json!({"scheduledFor": T + HOUR}), T);
        rows[1]["message"]["content"][0]["is_error"] = json!(true);
        assert_eq!(fed(&rows).scheduled(T, None), 0);
    }

    fn activity(kind: &str, id: &str, at: i64) -> Value {
        json!({"type": "event_msg", "timestamp": stamp(at), "payload": {"type": "item_completed", "thread_id": "parent",
            "item": {"type": "SubAgentActivity", "agent_thread_id": id, "kind": kind}}})
    }

    #[test]
    fn a_codex_child_that_is_spoken_to_again_runs_again() {
        let mut work = fed(&[
            activity("started", "a", T),
            activity("started", "b", T),
            activity("completed", "a", T + 1),
            activity("interacted", "stranger", T + 2),
        ]);
        assert_eq!(work.running_children(T + 3, None), ["b"]);
        work.feed(&activity("interacted", "a", T + 4));
        assert_eq!(work.running_children(T + 5, None), ["a", "b"]);
        assert!(work.running_children(T + 5, Some(T + 100)).is_empty());
        assert!(work.running_children(T + 6 * HOUR + 4, None).is_empty());
        work.heard("b", T + 5 * HOUR, false);
        assert_eq!(work.running_children(T + 7 * HOUR, None), ["b"]);
        work.heard("b", T + 7 * HOUR, true);
        assert!(work.running_children(T + 7 * HOUR, None).is_empty(), "its own record ended");
    }

    #[test]
    fn a_record_is_scanned_from_its_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let mut file = File::create(&path).unwrap();
        for row in cron("c1", "often", "*/30 * * * *", true, T) {
            writeln!(file, "{row}").unwrap();
        }
        let filler = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "x".repeat(1_000_000)}]}});
        for _ in 0..5 {
            writeln!(file, "{filler}").unwrap();
        }
        assert_eq!(WaitingWork::of_record(&path).unwrap().scheduled(T, None), 1);
        assert!(WaitingWork::of_record(&dir.path().join("gone.jsonl")).is_err());
        let packed = dir.path().join("talk.jsonl.zst");
        std::fs::copy(&path, &packed).unwrap();
        assert!(WaitingWork::of_record(&packed).is_err(), "nobody can tell what a compressed record holds");
    }
}
