//! A durable conversation receipt before stopping a completed agent process.
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, BufWriter};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::livebrief::LiveSessionEvents;
use crate::livebrief::waiting_work::WaitingWork;
use crate::session_state::seat::{Seat, SeatKind, SeatWorkKind};
use crate::util::{atomic_write::AtomicWrite, disk_space};
use crate::AppState;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DormancyRecordReceipt {
    pub pty_session_id: String,
    pub agent_kind: String,
    pub agent_session_id: String,
    pub pty_generation: u64,
    pub saved_at: u64,
    pub bytes: u64,
}

const WORK_SILENCE: u64 = 6 * 60 * 60_000;

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DormancyWork {
    Held,
    Clear,
    Expired,
    Unknown,
}

impl DormancyWork {
    fn permits(self, reviewed: bool) -> bool {
        matches!(self, Self::Clear | Self::Expired) || self == Self::Unknown && reviewed
    }
}

#[derive(Clone, Default)]
struct RecordWork {
    waiting: WaitingWork,
    last: u64,
    monitor_until: u64,
}

impl RecordWork {
    fn feed(&mut self, row: &serde_json::Value) {
        self.waiting.feed(row);
        let at = row["timestamp"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|time| u64::try_from(time.timestamp_millis()).ok()).unwrap_or(self.last);
        self.last = self.last.max(at);
        let result = &row["toolUseResult"];
        if result["taskId"].is_string() && result["persistent"] != true {
            if let Some(timeout) = result["timeoutMs"].as_u64() {
                self.monitor_until = self.monitor_until.max(at.saturating_add(timeout));
            }
        }
    }
}

fn record_stamp(path: &Path) -> Option<(u64, SystemTime)> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

// Before the first hook, WaitingWork sees only the spelling in the saved CronCreate.
fn normalize_daily_cron(row: &mut serde_json::Value) {
    let full = |field: &str, range: &str| {
        let values = field.strip_suffix("/1").unwrap_or(field);
        values == "*" || values == range
    };
    let Some(parts) = row.get_mut("message").and_then(|m| m.get_mut("content")).and_then(|v| v.as_array_mut()) else {
        return;
    };
    for part in parts {
        if part["name"] != "CronCreate" || part["type"] != "tool_use" { continue; }
        let Some(cron) = part["input"]["cron"].as_str() else { continue };
        let fields: Vec<_> = cron.split_whitespace().collect();
        let [minute, hour, day, month, week] = fields.as_slice() else { continue };
        if full(day, "1-31") && full(month, "1-12") {
            let week = if *week == "*/1" { "*" } else { *week };
            part["input"]["cron"] = format!("{minute} {hour} * * {week}").into();
        }
    }
}

// A cron job can precede the part of the record the seat reader started with.
// Keep only parsed timers and child ids between the sweep and its final check.
fn read_work(path: &Path) -> Option<Arc<RecordWork>> {
    type Cache = HashMap<PathBuf, ((u64, SystemTime), Arc<RecordWork>)>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
    let stamp = record_stamp(path)?;
    if stamp.0 == 0 || path.extension()? != "jsonl" { return None; }
    if let Some((_, work)) = CACHE.lock().ok()?.get(path).filter(|(seen, _)| *seen == stamp) {
        return Some(work.clone());
    }
    let mut reader = BufReader::new(crate::transcript_io::TranscriptFile::open("agent_dormancy", path).ok()?);
    let mut work = RecordWork {
        last: stamp.1.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_millis() as u64,
        ..RecordWork::default()
    };
    let mut line = String::new();
    let mut any = false;
    loop {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 { break; }
        if line.trim().is_empty() { continue; }
        if !line.trim_start().starts_with('{') || !line.trim_end().ends_with('}') { return None; }
        any = true;
        if line.contains("\"SubAgentActivity\"") || line.contains("\"ScheduleWakeup\"")
            || line.contains("\"CronCreate\"") || line.contains("\"CronDelete\"")
            || line.contains("\"toolUseResult\"") || line.contains("\"tool_use_id\"")
        {
            let mut row = serde_json::from_str(&line).ok()?;
            if line.contains("\"CronCreate\"") {
                normalize_daily_cron(&mut row);
            }
            work.feed(&row);
        } else {
            serde_json::from_str::<serde::de::IgnoredAny>(&line).ok()?;
        }
    }
    if !any || record_stamp(path)? != stamp { return None; }
    let mut cache = CACHE.lock().ok()?;
    if cache.len() >= 512 { cache.clear(); }
    let work = Arc::new(work);
    cache.insert(path.to_owned(), (stamp, work.clone()));
    Some(work)
}

fn judge(seat: Option<&Seat>, kind: &str, work: &RecordWork, started: u64, now: u64) -> DormancyWork {
    let process = Some(started as i64);
    if work.waiting.scheduled(now as i64, process) > 0
        || !work.waiting.running_children(now as i64, process).is_empty()
    {
        return DormancyWork::Held;
    }
    let Some(seat) = seat else { return DormancyWork::Unknown };
    if seat.scheduled || seat.turn_active || seat.ask.is_some()
        || matches!(seat.kind, SeatKind::Working | SeatKind::NeedsAnswer | SeatKind::Error | SeatKind::Limit | SeatKind::Cut)
    {
        return DormancyWork::Held;
    }
    // The seat already expires unconfirmed agents. A quiet parent says nothing
    // about the children the seat can still account for.
    if seat.work.kinds.iter().any(|item| matches!(item.kind,
        SeatWorkKind::Subagent | SeatWorkKind::Workflow | SeatWorkKind::Teammate | SeatWorkKind::CloudSession
    )) {
        return DormancyWork::Held;
    }
    if seat.work.count.is_some_and(|count| count > 0) {
        let last = work.last.max(started).max(seat.since.unwrap_or(0)).max(seat.turn_ended_at.unwrap_or(0));
        if kind == "claude" && matches!(seat.kind, SeatKind::Ended | SeatKind::Background)
            && now.saturating_sub(last) >= WORK_SILENCE && now > work.monitor_until
        {
            return DormancyWork::Expired;
        }
        return DormancyWork::Held;
    }
    if seat.kind == SeatKind::Background { return DormancyWork::Held; }
    if seat.is_held() { DormancyWork::Unknown } else { DormancyWork::Clear }
}

fn check_work(path: Option<&Path>, pty: &str, seat: Option<&Seat>, kind: &str, started: u64) -> DormancyWork {
    let now = crate::session_state::unix_epoch_millis();
    let Some(work) = path.and_then(read_work) else {
        return match judge(seat, kind, &RecordWork::default(), now, now) {
            DormancyWork::Held => DormancyWork::Held,
            _ => DormancyWork::Unknown,
        };
    };
    let mut verified = work.clone();
    let mut uncertain = false;
    if kind == "codex" {
        // A child can finish without telling its parent, or keep writing after
        // the parent has been silent for six hours. Check both before judging.
        for id in work.waiting.running_children(0, Some(started as i64)) {
            if uuid::Uuid::parse_str(id).is_err() { continue; }
            let Ok(Some(child)) = crate::livebrief::locate_transcript_for_session(kind, id, pty) else { continue };
            let Some((_, modified)) = record_stamp(&child) else { continue };
            let Ok(time) = modified.duration_since(SystemTime::UNIX_EPOCH) else { continue };
            if now.saturating_sub(time.as_millis() as u64) < WORK_SILENCE {
                let mut reader = crate::livebrief::seat_reader::CodexChildReader::new(id.into(), child);
                match reader.read(now) {
                    Ok(Some(news)) if news.ended => {
                        let Some(at) = news.answered_at else { continue };
                        // A start or interaction at or after this reply still needs an answer.
                        // Keep the cached parent unchanged so the final check reads the child again.
                        if !work.waiting.running_children(0, Some(at)).contains(&id) {
                            Arc::make_mut(&mut verified).waiting.heard(id, at, true);
                        }
                    }
                    Ok(Some(_)) => return DormancyWork::Held,
                    _ => uncertain = true,
                }
            }
        }
    }
    match judge(seat, kind, &verified, started, now) {
        DormancyWork::Held => DormancyWork::Held,
        _ if uncertain => DormancyWork::Unknown,
        result => result,
    }
}

#[tauri::command(async)]
pub async fn get_agent_dormancy_work(
    state: State<'_, AppState>, pty_session_id: String, agent_kind: String, agent_session_id: String,
) -> Result<DormancyWork, String> {
    let manager = state.session_manager.clone();
    let statuses = state.session_state_store.clone();
    crate::util::task::run_blocking("get_agent_dormancy_work", move || {
        let identity = manager.trusted_agent_identity(&pty_session_id).ok_or("Conversation identity is unconfirmed")?;
        if !matches!(agent_kind.as_str(), "claude" | "codex")
            || identity.kind != agent_kind || identity.session_id != agent_session_id {
            return Err("Conversation identity changed".into());
        }
        let path = crate::livebrief::locate_transcript_for_session(&agent_kind, &agent_session_id, &pty_session_id)
            .ok().flatten();
        let seat = statuses.current_projection(&pty_session_id).and_then(|entry| entry.seat);
        let result = check_work(path.as_deref(), &pty_session_id, seat.as_ref(), &agent_kind,
            identity.agent_started_at.saturating_mul(1_000));
        let latest = statuses.current_projection(&pty_session_id).and_then(|entry| entry.seat);
        let unchanged = match (&seat, &latest) {
            (Some(before), Some(after)) => before.says_the_same(after),
            (None, None) => true,
            _ => false,
        };
        if !unchanged || manager.trusted_agent_identity(&pty_session_id).as_ref() != Some(&identity) {
            return Err("Agent process changed while checking its work".into());
        }
        Ok(result)
    }).await
}

fn record_path(root: &Path, kind: &str, session_id: &str) -> Result<PathBuf, String> {
    if !matches!(kind, "claude" | "codex") {
        return Err("Unsupported dormant agent kind".into());
    }
    uuid::Uuid::parse_str(session_id).map_err(|_| "Invalid dormant conversation id".to_string())?;
    Ok(root.join("dormancy-records").join(kind).join(format!("{session_id}.jsonl")))
}

fn require_record_space(target: &Path, additional: u64) -> Result<(), String> {
    match disk_space::available(target) {
        Some(bytes) if bytes >= disk_space::FLOOR.saturating_add(additional) => Ok(()),
        Some(_) => Err("控えの保存先に十分な空き容量がないため、休止を見送りました。保存後に 3 GiB 以上の空きが必要です。".into()),
        None => Err("控えの保存先の空き容量を確認できないため、休止を見送りました。".into()),
    }
}

fn save_record(source: &Path, target: &Path, kind: &str, session_id: &str, pty: &str, generation: u64) -> Result<DormancyRecordReceipt, String> {
    let before = fs::metadata(source).map_err(|error| format!("Cannot inspect conversation record: {error}"))?;
    if before.len() == 0 { return Err("Conversation record is empty".into()); }
    // The temp file and the unread receipt must coexist until replacement.
    require_record_space(target, before.len().saturating_add(1))?;
    let input = crate::transcript_io::TranscriptFile::open("agent_dormancy", source).map_err(|e| e.to_string())?;
    AtomicWrite::new("dormancy record", "Failed to install dormancy record")
        .create_parents()
        .write_before_install(target, |file| {
            crate::livebrief::write_dormancy_record(
                BufReader::new(input), BufWriter::new(file), before.len(), kind, session_id, pty,
            )
        }, || {
            let after = fs::metadata(source).map_err(|error| error.to_string())?;
            if before.len() != after.len() || before.modified().ok() != after.modified().ok() {
                return Err("Conversation changed while its record was being saved".into());
            }
            require_record_space(target, 0)
        })?;
    let bytes = fs::metadata(target).map_err(|error| error.to_string())?.len();
    if bytes == 0 { return Err("Saved conversation record is empty".into()); }
    Ok(DormancyRecordReceipt {
        pty_session_id: pty.into(), agent_kind: kind.into(), agent_session_id: session_id.into(),
        pty_generation: generation, saved_at: crate::session_state::unix_epoch_millis(), bytes,
    })
}

#[tauri::command(async)]
pub async fn save_agent_dormancy_record(app: AppHandle, state: State<'_, AppState>, pty_session_id: String, agent_kind: String, agent_session_id: String, allow_unknown_work: Option<bool>) -> Result<DormancyRecordReceipt, String> {
    let root = app.path().app_data_dir().map(crate::test_profile::app_data_dir_from).map_err(|error| error.to_string())?;
    let target = record_path(&root, &agent_kind, &agent_session_id)?;
    let manager = state.session_manager.clone();
    let statuses = state.session_state_store.clone();
    crate::util::task::run_blocking("save_agent_dormancy_record", move || {
        let identity = manager.trusted_agent_identity(&pty_session_id).ok_or("Conversation identity is unconfirmed")?;
        if identity.kind != agent_kind || identity.session_id != agent_session_id {
            return Err("Conversation identity changed".into());
        }
        let (generation, _) = manager.session_observation(&pty_session_id).ok_or("Agent process is unavailable")?;
        let source = crate::livebrief::locate_transcript_for_session(&agent_kind, &agent_session_id, &pty_session_id)?.ok_or("Conversation record was not found")?;
        let seat = statuses.current_projection(&pty_session_id).and_then(|entry| entry.seat);
        let work = check_work(Some(&source), &pty_session_id, seat.as_ref(), &agent_kind,
            identity.agent_started_at.saturating_mul(1_000));
        if !work.permits(allow_unknown_work.unwrap_or(false)) {
            return Err("Conversation may still have work".into());
        }
        let receipt = save_record(&source, &target, &agent_kind, &agent_session_id, &pty_session_id, generation)?;
        if manager.session_observation(&pty_session_id).map(|value| value.0) != Some(generation)
            || manager.trusted_agent_identity(&pty_session_id).as_ref() != Some(&identity) {
            return Err("Agent process changed while saving its record".into());
        }
        Ok(receipt)
    }).await
}

#[tauri::command(async)]
pub async fn get_agent_dormancy_record(app: AppHandle, pty_session_id: String, agent_kind: String, agent_session_id: String) -> Result<LiveSessionEvents, String> {
    let root = app.path().app_data_dir().map(crate::test_profile::app_data_dir_from).map_err(|error| error.to_string())?;
    let path = record_path(&root, &agent_kind, &agent_session_id)?;
    crate::util::task::run_blocking("get_agent_dormancy_record", move || {
        crate::livebrief::read_dormancy_record_events(&path, &agent_kind, &agent_session_id, &pty_session_id)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    const SID: &str = "11111111-1111-4111-8111-111111111111";
    const COMPLETE: &str = "{\"type\":\"user\",\"message\":{\"content\":\"Inspect the example\"}}\n{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"The example is complete\"}]}}\n";

    use crate::session_state::seat::SeatWorkItem;
    use crate::session_state::seat_event::{SeatCli, SeatEvent};
    use crate::session_state::seat_facts::{derive_seat, SeatFacts};
    use serde_json::json;

    const HOUR: u64 = 3_600_000;
    const START: u64 = 1_797_000_000_000;

    fn stamp(at: u64) -> String {
        chrono::DateTime::from_timestamp_millis(at as i64).unwrap().to_rfc3339()
    }

    fn tool(name: &str, input: serde_json::Value, result: serde_json::Value) -> [serde_json::Value; 2] {
        [
            json!({"type":"assistant","timestamp":stamp(START),"message":{"id":"reply","stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":"call","name":name,"input":input}]}}),
            json!({"type":"user","timestamp":stamp(START),"toolUseResult":result,"message":{
                "content":[{"type":"tool_result","tool_use_id":"call","content":"ok"}]}}),
        ]
    }

    #[test]
    fn a_hidden_command_and_each_kind_of_wait_keep_the_conversation_without_changing_its_display() {
        for (name, result) in [
            ("Agent", json!({"agentId":"worker","isAsync":true})),
            ("Bash", json!({"backgroundTaskId":"job"})),
            ("Monitor", json!({"taskId":"listener","persistent":true})),
            ("Workflow", json!({"taskId":"flow"})),
            ("SendMessage", json!({"success":true,"resumedAgentId":"worker"})),
        ] {
            let mut facts = SeatFacts::new(SeatCli::Claude);
            facts.apply(START, SeatEvent::Record(json!({"type":"user","origin":{"kind":"human"},"message":{"content":"go"}})));
            for row in tool(name, json!({}), result) {
                facts.apply(START, SeatEvent::Record(row));
            }
            let agents = u32::from(matches!(name, "Agent" | "SendMessage"));
            let workflows = u32::from(name == "Workflow");
            facts.apply(START, SeatEvent::Record(json!({"type":"system","subtype":"turn_duration",
                "pendingBackgroundAgentCount":agents,"pendingWorkflowCount":workflows})));
            let now = START + 90 * 60_000;
            let seat = derive_seat(&facts, now);
            assert_eq!(seat.work.count, Some(1), "{name}");
            if name == "Bash" {
                assert_eq!((seat.kind, seat.work.shown), (SeatKind::Ended, Some(0)));
            }
            assert_eq!(judge(Some(&seat), "claude", &RecordWork::default(), START, now), DormancyWork::Held, "{name}");
            assert_eq!(derive_seat(&facts, now), seat);
        }
    }

    #[test]
    fn only_explicit_review_can_release_uncertain_work_and_never_a_known_hold() {
        let work = RecordWork::default();
        let check = |seat: Option<&Seat>| judge(seat, "claude", &work, START, START + 12 * HOUR);
        assert_eq!(check(None), DormancyWork::Unknown);
        assert!(!DormancyWork::Unknown.permits(false));
        assert!(DormancyWork::Unknown.permits(true));
        for kind in [SeatKind::Working, SeatKind::NeedsAnswer, SeatKind::Cut, SeatKind::Limit, SeatKind::Error] {
            let mut seat = Seat::new(kind, START);
            seat.work.count = None;
            seat.limit_reset = true;
            assert!(!check(Some(&seat)).permits(true));
        }
        let mut seat = Seat::new(SeatKind::Ended, START);
        assert_eq!(check(Some(&seat)), DormancyWork::Clear);
        seat.work.count = None;
        assert_eq!(check(Some(&seat)), DormancyWork::Unknown);
        seat.scheduled = true;
        assert_eq!(check(Some(&seat)), DormancyWork::Held);
    }

    #[test]
    fn a_quiet_claude_parent_only_expires_work_without_a_confirmed_child_or_deadline() {
        use SeatWorkKind::{CloudSession, Command, Monitor, Other, Subagent, Teammate, Waiting, Workflow};

        let work = RecordWork { last: START, ..RecordWork::default() };
        let check = |seat: &Seat| judge(Some(seat), "claude", &work, START, START + 7 * HOUR);
        for state in [SeatKind::Background, SeatKind::Ended] {
            let mut seat = Seat::new(state, START);
            seat.work.count = Some(1);
            for kind in [Command, Monitor, Waiting, Other] {
                seat.work.kinds = vec![SeatWorkItem { kind, count: 1 }];
                assert_eq!(check(&seat), DormancyWork::Expired, "{state:?} {kind:?}");
            }
            for kind in [Subagent, Workflow, Teammate, CloudSession] {
                seat.work.count = Some(1);
                seat.work.kinds = vec![SeatWorkItem { kind, count: 1 }];
                assert_eq!(check(&seat), DormancyWork::Held, "{state:?} {kind:?}");
                seat.work.count = Some(2);
                seat.work.kinds.push(SeatWorkItem { kind: Command, count: 1 });
                assert_eq!(check(&seat), DormancyWork::Held, "{state:?} {kind:?} with a command");
            }
        }
    }

    #[test]
    fn schedules_and_timed_monitors_outlast_the_six_hour_silence_limit() {
        let mut seat = Seat::new(SeatKind::Ended, START);
        seat.since = Some(START);
        seat.work.count = Some(1);
        seat.work.kinds.push(SeatWorkItem { kind: SeatWorkKind::Monitor, count: 1 });
        let check = |work: &RecordWork, now| judge(Some(&seat), "claude", work, START, now);
        let mut work = RecordWork::default();
        assert_eq!(check(&work, START + 6 * HOUR - 1), DormancyWork::Held);
        assert_eq!(check(&work, START + 6 * HOUR), DormancyWork::Expired);
        work.last = START + HOUR;
        assert_eq!(check(&work, START + 6 * HOUR), DormancyWork::Held);
        for rows in [
            tool("ScheduleWakeup", json!({}), json!({"scheduledFor":START + 12 * HOUR})),
            tool("CronCreate", json!({"cron":"0 9 * * *"}), json!({"id":"daily","recurring":true})),
            tool("Monitor", json!({}), json!({"taskId":"listener","persistent":false,"timeoutMs":12 * HOUR})),
        ] {
            let mut work = RecordWork::default();
            for row in rows { work.feed(&row); }
            assert_eq!(check(&work, START + 11 * HOUR), DormancyWork::Held);
        }
    }

    #[test]
    fn a_silent_codex_child_still_holds_the_ended_parent_after_eleven_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codex.jsonl");
        let now = crate::session_state::unix_epoch_millis();
        let at = now - 11 * 60_000;
        let child = json!({"type":"event_msg","timestamp":stamp(at),"payload":{"type":"item_completed",
            "thread_id":"parent","item":{"type":"SubAgentActivity","agent_thread_id":"worker","kind":"started"}}});
        fs::write(&path, child.to_string()).unwrap();

        let mut facts = SeatFacts::new(SeatCli::Codex);
        facts.apply(at, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"task_started"}})));
        facts.apply(at, SeatEvent::Child { id: "worker".into(), ended: false });
        facts.apply(at, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"ok"}})));
        assert_eq!(derive_seat(&facts, at).kind, SeatKind::Background);
        let seat = derive_seat(&facts, now);
        assert_eq!((seat.kind, seat.work.count), (SeatKind::Ended, Some(0)));
        assert_eq!(check_work(Some(&path), "pty", Some(&seat), "codex", at), DormancyWork::Held);
        let work = read_work(&path).unwrap();
        assert_eq!(judge(Some(&seat), "codex", &work, at, at + 6 * HOUR - 1), DormancyWork::Held);
        assert_eq!(judge(Some(&seat), "codex", &work, at, at + 6 * HOUR), DormancyWork::Clear);
        assert_eq!(derive_seat(&facts, now), seat);
    }

    #[test]
    fn a_codex_child_can_finish_in_its_own_record_but_a_new_request_needs_a_new_reply() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let root = crate::ailog::codex_root().unwrap().join("nested");
        fs::create_dir_all(&root).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let child = root.join(format!("{id}.jsonl"));
        let parent = dir.path().join("parent.jsonl");
        let mut requests = fs::File::create(&parent).unwrap();
        let started = crate::session_state::unix_epoch_millis() - HOUR;
        let seat = Seat::new(SeatKind::Ended, started);
        let request = |kind: &str, at| json!({"type":"event_msg","timestamp":stamp(at),"payload":{
            "type":"item_completed","thread_id":"parent",
            "item":{"type":"SubAgentActivity","agent_thread_id":id,"kind":kind}}});
        let reply = |kind: &str, at| format!("{}\n", json!({"type":"event_msg","timestamp":stamp(at),
            "payload":{"type":kind}}));
        let check = || check_work(Some(&parent), "pty", Some(&seat), "codex", started);
        writeln!(requests, "{}", request("started", started)).unwrap();
        let done = reply("task_complete", started + 1_000);
        fs::write(&child, &done).unwrap();
        assert_eq!(check(), DormancyWork::Clear);
        // Recheck the child even though the parent was cached and never changed.
        fs::write(&child, "").unwrap();
        assert_eq!(check(), DormancyWork::Held);
        fs::write(&child, format!("{done}{}", reply("task_started", started + 2_000))).unwrap();
        assert_eq!(check(), DormancyWork::Held);

        writeln!(requests, "{}", request("interacted", started + 3_000)).unwrap();
        fs::write(&child, done).unwrap();
        assert_eq!(check(), DormancyWork::Held);
        fs::write(&child, reply("task_complete", started + 4_000)).unwrap();
        assert_eq!(check(), DormancyWork::Clear);
    }

    #[test]
    fn a_reopened_conversation_keeps_daily_cron_steps_and_ranges_before_the_first_hook() {
        let dir = tempfile::tempdir().unwrap();
        let opened = crate::session_state::unix_epoch_millis();
        let seat = Seat::new(SeatKind::Ended, opened);
        for (index, (cron, expected)) in [
            ("0 9 */1 * *", DormancyWork::Held),
            ("0 9 1-31 1-12 */1", DormancyWork::Held),
            ("0 9 1-31/1 */1 0-6", DormancyWork::Held),
            ("0 9 */2 * *", DormancyWork::Clear),
            ("0 9 1-30 * *", DormancyWork::Clear),
            ("0 9 * 1-11 *", DormancyWork::Clear),
            ("0 9 */1 * 1", DormancyWork::Clear),
        ].into_iter().enumerate() {
            let path = dir.path().join(format!("job-{index}.jsonl"));
            let [mut request, mut reply] = tool("CronCreate", json!({"cron":cron}), json!({"id":"job","recurring":true}));
            request["timestamp"] = json!(stamp(opened - HOUR));
            reply["timestamp"] = request["timestamp"].clone();
            fs::write(&path, format!("{request}\n{reply}\n{COMPLETE}")).unwrap();
            assert_eq!(check_work(Some(&path), "pty", Some(&seat), "claude", opened), expected, "{cron}");
        }
    }

    #[test]
    fn a_reopened_claude_conversation_keeps_its_cron_before_the_first_hook() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude.jsonl");
        let opened = crate::session_state::unix_epoch_millis();
        let mut file = fs::File::create(&path).unwrap();
        for mut row in tool("CronCreate", json!({"cron":"0 9 * * *"}), json!({"id":"daily","recurring":true})) {
            row["timestamp"] = json!(stamp(opened - HOUR));
            writeln!(file, "{row}").unwrap();
        }
        write!(file, "{COMPLETE}").unwrap();
        let seat = Seat::new(SeatKind::Ended, opened);
        assert!(!seat.scheduled && seat.work.count == Some(0));
        let check = || check_work(Some(&path), "pty", Some(&seat), "claude", opened);
        assert_eq!(check(), DormancyWork::Held);
        assert_eq!(check(), DormancyWork::Held);

        // A successful deletion can be acknowledged without a structured tool result.
        let [request, mut reply] = tool("CronDelete", json!({"id":"daily"}), json!({}));
        reply.as_object_mut().unwrap().remove("toolUseResult");
        writeln!(file, "{request}\n{reply}").unwrap();
        assert_eq!(check(), DormancyWork::Clear);
        writeln!(file, "incomplete").unwrap();
        assert_eq!(check(), DormancyWork::Unknown);
    }

    #[test]
    fn codex_children_that_restart_are_protected_even_after_the_display_fades() {
        let mut work = RecordWork::default();
        let seat = Seat::new(SeatKind::Ended, START);
        for (kind, expected) in [
            ("started", DormancyWork::Held), ("completed", DormancyWork::Clear), ("interacted", DormancyWork::Held),
        ] {
            work.feed(&json!({"type":"event_msg","timestamp":stamp(START),"payload":{"type":"item_completed",
                "thread_id":"parent","item":{"type":"SubAgentActivity","agent_thread_id":"worker","kind":kind}}}));
            assert_eq!(judge(Some(&seat), "codex", &work, START, START + HOUR), expected);
        }
    }

    #[test]
    fn a_second_check_reuses_unchanged_records_but_not_a_new_schedule() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.jsonl");
        let seat = Seat::new(SeatKind::Ended, START);
        let check = || check_work(Some(&path), "pty", Some(&seat), "claude", START);
        assert_eq!(check(), DormancyWork::Unknown);
        fs::write(&path, COMPLETE).unwrap();
        assert_eq!(check(), DormancyWork::Clear);
        assert_eq!(check(), DormancyWork::Clear);
        assert_eq!(crate::transcript_io::bytes_read(&path), COMPLETE.len() as u64);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let at = crate::session_state::unix_epoch_millis() + HOUR;
        for row in tool("ScheduleWakeup", json!({}), json!({"scheduledFor":at})) {
            writeln!(file, "{row}").unwrap();
        }
        assert_eq!(check(), DormancyWork::Held);
    }

    #[test]
    fn a_missing_saved_record_returns_a_stable_reason() {
        let dir = tempfile::tempdir().unwrap();
        let target = record_path(dir.path(), "claude", SID).unwrap();
        let result = crate::livebrief::read_dormancy_record_events(&target, "claude", SID, "pty");
        assert_eq!(result.err().as_deref(), Some("recordMissing"));
    }

    #[test]
    fn completed_conversation_is_saved_and_readable_without_the_source() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, COMPLETE).unwrap();
        let target = record_path(dir.path(), "claude", SID).unwrap();
        let receipt = save_record(&source, &target, "claude", SID, "pty", 7).unwrap();
        assert!(receipt.bytes > 0);
        assert_eq!(receipt.pty_generation, 7);
        fs::rename(&source, dir.path().join("moved-source.jsonl")).unwrap();
        let events = crate::livebrief::read_dormancy_record_events(&target, "claude", SID, "pty").unwrap();
        assert_eq!(events.telemetry_health, "ended");
        assert_eq!(events.events.len(), 2);
    }

    #[test]
    fn incomplete_or_empty_transcripts_never_produce_a_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        for body in [String::new(), format!("{COMPLETE}{{\"type\":\"assistant\""), format!("{COMPLETE}{{\"type\":\"user\",\"message\":{{\"content\":\"Next task\"}}}}\n")] {
            fs::write(&source, body).unwrap();
            assert!(save_record(&source, &target, "claude", SID, "pty", 1).is_err());
            assert!(!target.exists());
        }
    }

    #[test]
    fn an_unwritable_record_destination_never_produces_a_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, COMPLETE).unwrap();
        let parent = dir.path().join("file-as-parent");
        fs::write(&parent, "occupied").unwrap();
        assert!(save_record(&source, &parent.join("record.jsonl"), "claude", SID, "pty", 1).is_err());
    }

    #[test]
    fn codex_completed_reply_is_readable_from_the_saved_record() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, concat!(
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Inspect the example\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"The example is complete\"}]}}\n"
        )).unwrap();
        let target = record_path(dir.path(), "codex", SID).unwrap();
        let receipt = save_record(&source, &target, "codex", SID, "pty", 8).unwrap();
        assert_eq!(receipt.agent_kind, "codex");
        let events = crate::livebrief::read_dormancy_record_events(&target, "codex", SID, "pty").unwrap();
        assert_eq!(events.events.len(), 2);
    }

    #[test]
    fn a_pending_question_never_produces_a_completion_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, format!("{COMPLETE}{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"id\":\"question-1\",\"name\":\"AskUserQuestion\",\"input\":{{\"questions\":[{{\"question\":\"Proceed?\",\"options\":[{{\"label\":\"Yes\"}},{{\"label\":\"No\"}}]}}]}}}}]}}}}\n")).unwrap();
        let target = record_path(dir.path(), "claude", SID).unwrap();
        assert!(save_record(&source, &target, "claude", SID, "pty", 1).is_err());
        assert!(!target.exists());
    }

    #[test]
    fn storage_dormancy_reads_the_original_once_and_validates_the_copied_reply() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        fs::write(&source, COMPLETE).unwrap();
        save_record(&source, &target, "claude", SID, "pty", 7).unwrap();
        assert_eq!(crate::transcript_io::bytes_read(&source), COMPLETE.len() as u64);
        assert_eq!(fs::read_to_string(&target).unwrap(), COMPLETE);
        // A complete JSON object without its LF is copied with a newline.
        // The verification must see the same last instruction as the copy.
        fs::write(&source, format!(r#"{COMPLETE}{{"type":"user","message":{{"content":"Next"}}}}"#)).unwrap();
        assert!(save_record(&source, &target, "claude", SID, "pty", 7).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), COMPLETE);
    }

    #[test]
    fn storage_dormancy_low_space_preserves_the_previous_receipt_and_process() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        fs::write(&source, COMPLETE).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, "unread").unwrap();
        for available in [Some((3 << 30) - 1), None] {
            crate::util::disk_space::simulate(&target, available);
            let reason = save_record(&source, &target, "claude", SID, "pty", 7).unwrap_err();
            assert!(reason.contains("空き容量") && reason.contains("休止"), "{reason}");
            assert_eq!(fs::read_to_string(&target).unwrap(), "unread");
            assert_eq!(crate::transcript_io::bytes_read(&source), 0);
        }
    }

    #[test]
    fn record_paths_reject_unsupported_agents_and_path_components() {
        assert!(record_path(Path::new("example"), "shell", SID).is_err());
        assert!(record_path(Path::new("example"), "claude", "../../other").is_err());
    }
}
