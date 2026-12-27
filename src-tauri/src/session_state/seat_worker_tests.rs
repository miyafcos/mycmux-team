use super::super::seat::SeatAskKind;
use super::super::seat_event::SeatHook;
use super::super::seat_records::RecordFiles;
use super::super::seat_inputs::{SeatInputs, UserMarks};
use super::*;
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::Rc;

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;

/// A fresh worker reads only the record and the files still available at startup.
pub(in crate::session_state) fn seat_at_start(
    tab: &str,
    rows: &[Value],
    running: Option<(ProcessId, &std::path::Path)>,
) -> Seat {
    let mut table = Table::default();
    if let Some((process, folder)) = running {
        table.0.insert(process.pid, process.started_at);
        table.1 = Some(folder.to_owned());
    }
    let mut bench = Bench::with_table(table, no_marks());
    bench.tab(tab);
    if let Some((process, _)) = running {
        bench.terminal(tab, Some((process.pid, process.started_at)));
    }
    bench.rows.lines.borrow_mut().insert(format!("{tab}-talk"), rows.to_vec());
    bench.after(0);
    bench.worker.hub.close_tab(tab);
    bench.seats.remove(tab).expect("a seat on the first round")
}

/// Rows by conversation. The first reading takes what is there; later ones only
/// what was added.
#[derive(Clone, Default)]
struct Rows {
    lines: Rc<RefCell<HashMap<String, Vec<Value>>>>,
    restarted: Rc<Cell<bool>>,
    partial: Rc<Cell<bool>>,
    news: Rc<RefCell<HashMap<String, ChildNews>>>,
    searches: Rc<RefCell<RecordFiles>>,
    /// How far each file was read.
    offsets: HashMap<String, usize>,
}

impl Rows {
    fn add(&self, talk: &str, at: u64, mut row: Value) {
        let time = chrono::DateTime::from_timestamp_millis(at as i64).unwrap();
        row["timestamp"] = json!(time.to_rfc3339());
        self.lines.borrow_mut().entry(talk.into()).or_default().push(row);
    }

    fn begins(&self, talk: &str, at: u64) {
        self.add(talk, at, json!({"type": "user", "uuid": format!("row-{at}"), "origin": {"kind": "human"}, "message": {"content": "x"}}));
    }

    fn ends(&self, talk: &str, at: u64) {
        let content = json!([{"type": "text", "text": "x"}]);
        self.add(talk, at, json!({"type": "assistant", "message": {"id": format!("m{at}"), "stop_reason": "end_turn", "content": content}}));
        self.add(talk, at, json!({"type": "system", "subtype": "turn_duration"}));
    }

    fn leave_command(&self, talk: &str, begun: u64) {
        self.begins(talk, begun);
        self.add(talk, begun + 1, json!({"type": "assistant", "message": {"id": "a", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "t", "name": "Bash"}]}}));
        self.add(talk, begun + 2, json!({"type": "user", "toolUseResult": {"backgroundTaskId": "job"},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "t"}]}}));
        self.ends(talk, begun + 3);
    }
}

impl Records for Rows {
    fn look_again(&mut self) {
        self.searches.borrow_mut().look_again();
    }

    fn read(&mut self, key: &ConversationKey, now: u64, running: bool) -> Option<NewRows> {
        let Self { lines, restarted, partial, searches, offsets, .. } = self;
        searches.borrow_mut().search(key, key, now, running, || {
            let files = lines.borrow();
            let file = files.get(&key.id)?;
            let offset = offsets.entry(key.id.clone()).or_default();
            let rows = file[*offset..].to_vec();
            *offset = file.len();
            Some(NewRows { rows, whole: !partial.get(), restarted: restarted.replace(false) })
        })
    }

    fn latest_codex_start(&mut self, key: &ConversationKey, _now: u64) -> Option<u64> {
        self.offsets.remove(&key.id);
        self.lines.borrow().get(&key.id)?.iter().rev().find_map(codex_start_time)
    }

    fn child_news(&mut self, parent: &ConversationKey, id: &str, now: u64, asking: bool) -> Result<Option<ChildNews>, ()> {
        let key = ConversationKey { id: id.to_string(), ..parent.clone() };
        self.searches.borrow_mut().search(&key, parent, now, asking, || self.news.borrow_mut().remove(id))
            .map(Some).ok_or(())
    }

    fn keep_only(&mut self, shown: &HashSet<ConversationKey>) {
        self.offsets.retain(|id, _| shown.iter().any(|key| &key.id == id));
    }
}

/// Processes that are running, by number, the folder of their status files, and the
/// command line of every one of them if it is known.
#[derive(Default)]
struct Table(HashMap<u32, u64>, Option<PathBuf>, Option<&'static [&'static str]>);

impl Processes for Table {
    fn started_at(&mut self, pid: u32) -> Option<u64> {
        self.0.get(&pid).copied()
    }
    fn refresh(&mut self) {}
    fn below(&self, root: u32) -> Vec<u32> {
        vec![root]
    }
    fn config_dirs(&mut self, pids: &[u32]) -> Vec<Vec<PathBuf>> {
        vec![self.1.iter().cloned().collect(); pids.len()]
    }
    fn agent_below(&self, root: u32) -> Option<u32> {
        self.0.contains_key(&root).then_some(root)
    }
    fn cli_command(&self, _pid: u32) -> Option<(&'static str, Vec<String>)> {
        let args = self.2?;
        let kind = args.first().copied()?.trim_end_matches(".exe");
        Some((kind, args.iter().map(|arg| arg.to_string()).collect()))
    }
}

struct Bench {
    rows: Rows,
    worker: Worker<'static, Rows, Table>,
    now: u64,
    tabs: Vec<SeatTab>,
    terminals: Vec<Terminal>,
    seats: HashMap<String, Seat>,
}

impl Bench {
    /// Conversations have to be named differently in each test: the windows'
    /// values are shared by the whole program.
    fn new(processes: &[(u32, u64)], marks: SeatMarks) -> Self {
        Self::with_table(Table(processes.iter().copied().collect(), None, None), marks)
    }

    fn with_table(table: Table, marks: SeatMarks) -> Self {
        let hub: &'static SeatHub = Box::leak(Box::default());
        let rows = Rows::default();
        let now = seat_clock::now();
        let watch = CliWatch::with(table);
        let worker = Worker::new(hub, rows.clone(), watch, marks, now);
        Self { rows, worker, now, tabs: Vec::new(), terminals: Vec::new(), seats: HashMap::new() }
    }

    fn tab(&mut self, name: &str) -> &mut SeatTab {
        self.tabs.push(SeatTab {
            tab_id: format!("tab-{name}"),
            session_id: name.into(),
            agent_kind: Some("claude".into()),
            agent_session_id: Some(format!("{name}-talk")),
            account_id: None,
            parent_tab_id: None,
            parent_agent_session_id: None,
            dormant: false,
            human_wrote: false,
        });
        self.tabs.last_mut().unwrap()
    }

    fn terminal(&mut self, tab: &str, process: Option<(u32, u64)>) {
        let hooked = process.map(|(pid, started_at)| ProcessId { pid, started_at });
        let target = CliTarget { tab: tab.into(), agent_kind: "claude".into(), root_pid: Some(1), hooked };
        self.terminals.push(Terminal {
            target, conversation: Some(format!("{tab}-talk")),
            hook_conversation: hooked.map(|_| format!("{tab}-talk")),
            screen_visible: true, busy: false, entered_at: None, output: None,
        });
    }

    /// A separate application, including its own first-start time.
    fn restore(&mut self) {
        self.worker.inputs = Box::leak(Box::default());
        self.worker.marks.restore(&mut self.worker.inputs());
    }

    fn end(&mut self, pid: u32) {
        self.worker.watch.processes_mut().0.remove(&pid);
    }

    /// Lets `ms` pass and does one round.
    fn after(&mut self, ms: u64) -> &mut Self {
        if let Some(first) = self.tabs.first() {
            self.worker.inputs().set_tabs(&format!("window of {}", first.session_id), self.tabs.clone());
        }
        self.round(ms)
    }

    fn round(&mut self, ms: u64) -> &mut Self {
        self.now += ms;
        for (tab, told) in self.worker.round(&self.tabs, &self.terminals, self.now) {
            match told {
                Told::Seat(decided) => drop(self.seats.insert(tab, decided.seat)),
                Told::Gone => drop(self.seats.remove(&tab)),
                Told::Context(_) => {}
            }
        }
        self
    }

    fn kind(&self, tab: &str) -> Option<SeatKind> {
        self.seats.get(tab).map(|seat| seat.kind)
    }
}

fn no_marks() -> SeatMarks {
    SeatMarks::open(None, 1)
}

#[test]
fn a_reply_the_app_went_away_from_is_cut_before_and_after_it_is_opened_again() {
    let start = seat_clock::now() / 1_000;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let begun = bench.now - 20 * MINUTE;
    bench.tab("w1");
    bench.rows.begins("w1-talk", begun);
    bench.after(0);
    assert_eq!(bench.kind("w1"), Some(SeatKind::Cut));
    assert!(bench.seats["w1"].needs_you);
    assert_eq!(bench.seats["w1"].since, Some(begun));

    bench.terminal("w1", Some((9, start)));
    bench.after(1_000);
    assert_eq!(bench.kind("w1"), Some(SeatKind::Cut), "opened again, nothing sent yet");
    let now = bench.now;
    bench.rows.begins("w1-talk", now);
    bench.after(1_000);
    assert_eq!(bench.kind("w1"), Some(SeatKind::Working));
}

#[test]
fn a_reply_of_the_process_that_still_runs_is_not_cut() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let begun = bench.now - 5 * MINUTE;
    bench.tab("w2");
    bench.terminal("w2", Some((9, start)));
    bench.rows.begins("w2-talk", begun);
    bench.after(0).after(1_000);
    assert_eq!(bench.kind("w2"), Some(SeatKind::Working));
    assert_eq!(bench.seats["w2"].turn_started_at, Some(begun));
}

#[test]
fn a_terminal_without_a_cli_is_said_to_have_none_only_after_a_while() {
    let mut bench = Bench::new(&[], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w3");
    bench.terminal("w3", None);
    bench.rows.begins("w3-talk", ended - 1_000);
    bench.rows.ends("w3-talk", ended);
    bench.after(0).after(1_000);
    assert_eq!(bench.kind("w3"), None);
    bench.after(FIND_CLI_MS).after(READ_EVERY_MS);
    assert_eq!(bench.kind("w3"), Some(SeatKind::Stopped));
}

#[test]
fn a_finished_reply_asks_for_a_review_until_it_is_opened() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start), (8, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w4");
    bench.tab("w4-child").parent_tab_id = Some("tab-w4".into());
    bench.terminal("w4", Some((9, start)));
    bench.terminal("w4-child", Some((8, start)));
    bench.rows.begins("w4-talk", ended - 1_000);
    bench.rows.ends("w4-talk", ended);
    bench.rows.begins("w4-child-talk", ended - 1_000);
    bench.after(0);
    assert_eq!((bench.seats["w4"].child_tabs, bench.seats["w4"].review), (1, false), "first publication");
    bench.after(1_000).after(500);
    let parent = &bench.seats["w4"];
    assert_eq!((parent.kind, parent.child_tabs, parent.review), (SeatKind::Ended, 1, false), "its child still runs");
    let now = bench.now;
    bench.rows.ends("w4-child-talk", now);
    bench.after(1_000);
    assert_eq!((bench.seats["w4"].child_tabs, bench.seats["w4"].review), (0, true));
    let child = &bench.seats["w4-child"];
    assert_eq!((child.kind, child.child, child.unread, child.review), (SeatKind::Ended, true, true, false));
    seat_inputs().mark_opened("w4-talk", seat_clock::to_wall(bench.now));
    bench.after(500);
    assert!(!bench.seats["w4"].review);
}

#[test]
fn a_running_child_keeps_its_parents_old_command_active_in_the_first_publication() {
    let start = seat_clock::now() / 1_000 - 7_200;
    let mut b = Bench::new(&[(7, start), (8, start)], no_marks());
    b.tab("old-command");
    b.tab("old-command-child").parent_tab_id = Some("tab-old-command".into());
    b.terminal("old-command", Some((7, start)));
    b.terminal("old-command-child", Some((8, start)));
    let talk = "old-command-talk";
    b.rows.begins(talk, b.now - HOUR - MINUTE);
    b.rows.add(talk, b.now - HOUR - 2_000, json!({"type":"user","toolUseResult":{"backgroundTaskId":"job"},
        "message":{"content":[{"type":"tool_result","tool_use_id":"run"}]}}));
    b.rows.ends(talk, b.now - HOUR - 1_000);
    b.rows.begins("old-command-child-talk", b.now - MINUTE);
    b.after(0);
    let seat = &b.seats["old-command"];
    assert_eq!((seat.kind, seat.child_tabs, seat.review), (SeatKind::Background, 1, false));
    b.rows.ends("old-command-child-talk", b.now);
    b.after(READ_EVERY_MS);
    let seat = &b.seats["old-command"];
    assert_eq!((seat.kind, seat.child_tabs, seat.review), (SeatKind::Ended, 0, true));
}

#[test]
fn a_mark_as_done_goes_away_with_the_next_reply() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w5");
    bench.terminal("w5", Some((9, start)));
    bench.rows.begins("w5-talk", ended - 1_000);
    bench.rows.ends("w5-talk", ended);
    seat_inputs().set_done("w5-talk", Some(seat_clock::to_wall(bench.now)));
    bench.after(0).after(1_000);
    assert!(bench.seats["w5"].done_marked && !bench.seats["w5"].review);
    let now = bench.now;
    bench.rows.begins("w5-talk", now);
    bench.after(1_000);
    assert!(!bench.seats["w5"].done_marked);
    assert_eq!(seat_inputs().done_at("w5-talk"), None, "so it does not come back after a restart");
}

/// What 0.91.4 leaves behind: conversations that ended, and marks made in its windows.
#[test]
fn the_first_start_after_an_update_leaves_nothing_unread_and_keeps_what_was_done() {
    // The window test verifies these exact lists and marks from 0.91.4 storage.
    let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/seat_upgrade.json")).unwrap();
    let done: Vec<(String, u64)> =
        serde_json::from_value(fixture["storage"]["mycmux:done-mark-by-tab"].clone()).unwrap();
    let ended = 1_700_000_000_000;
    let start = (ended - HOUR) / 1_000;
    let marks = SeatMarks::open(None, ended + 2 * HOUR);
    let mut bench = Bench::new(&[(9, start), (8, start), (7, start)], marks);
    bench.restore();
    for (tab, pid) in [("w9-read", 9), ("w9-done", 8), ("w9-went-on", 7)] {
        bench.terminal(tab, Some((pid, start)));
    }

    for window in ["first", "late"] {
        let tabs: Vec<SeatTab> = serde_json::from_value(fixture[window].clone()).unwrap();
        bench.worker.inputs().set_tabs(window, tabs.clone());
        for tab in &tabs {
            let talk = tab.agent_session_id.as_deref().unwrap();
            bench.rows.begins(talk, ended - MINUTE);
            bench.rows.ends(talk, ended);
            if let Some((id, at)) = done.iter().find(|(id, _)| id == &tab.tab_id) {
                bench.worker.inputs().bring_done(id, talk, *at);
            }
        }
        bench.tabs.extend(tabs);
        bench.round(READ_EVERY_MS).round(500);
        for tab in &bench.tabs {
            let id = tab.session_id.as_str();
            let seat = serde_json::to_value(&bench.seats[id]).unwrap();
            for (field, expected) in fixture["seats"][id].as_object().unwrap() {
                assert_eq!(&seat[field.as_str()], expected, "{window}: {id} {field}");
            }
        }
    }
    let inputs = bench.worker.inputs();
    assert_eq!(inputs.done_at("w9-went-on-talk"), None, "a reply began after that mark");
    assert_eq!(inputs.marks().received_done.len(), done.len(), "including the rejected old mark");
}

#[test]
fn an_old_mark_does_not_follow_a_tab_into_an_earlier_conversation_after_restart() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("marks.json");
    let now = seat_clock::now();
    let mut first = SeatInputs::default();
    first.bring_done("tab-resume", "previous", now);
    assert!(SeatMarks::open(Some(path.clone()), 1).save(first.marks(), false));

    let mut bench = Bench::new(&[], SeatMarks::open(Some(path), now));
    bench.restore();
    bench.tab("resume");
    bench.rows.begins("resume-talk", now - HOUR);
    bench.rows.ends("resume-talk", now - MINUTE);
    bench.after(0);
    bench.worker.inputs().bring_done("tab-resume", "resume-talk", now);
    bench.after(500);
    assert!(!bench.seats["resume"].done_marked);
    assert_eq!(bench.worker.inputs().done_at("previous"), Some(now));
}

#[test]
fn a_new_click_applies_to_the_current_reply_even_after_setting_the_clock_back() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let noon = bench.now - MINUTE;
    bench.tab("rewind");
    bench.terminal("rewind", Some((9, start)));
    bench.rows.begins("rewind-talk", noon);
    bench.rows.ends("rewind-talk", noon + 1_000);
    bench.after(0);
    crate::commands::seat::seat_set_done("rewind".into(), Some(noon - 55 * MINUTE), None, Some("tab-rewind".into()));
    bench.after(100);
    assert!(bench.seats["rewind"].done_marked);
    bench.rows.begins("rewind-talk", bench.now);
    bench.after(READ_EVERY_MS);
    assert!(!bench.seats["rewind"].done_marked);
}

#[test]
fn what_was_cut_long_before_the_last_conversation_is_old_news() {
    let mut bench = Bench::new(&[], no_marks());
    let last = bench.now - 9 * HOUR;
    for (tab, ago) in [("w6", 0), ("w6-near", 2 * HOUR), ("w6-old", 4 * HOUR)] {
        bench.tab(tab);
        bench.rows.begins(&format!("{tab}-talk"), last - ago);
    }
    bench.after(0).after(500);
    assert_eq!(bench.kind("w6"), Some(SeatKind::Cut));
    assert_eq!(bench.kind("w6-near"), Some(SeatKind::Cut));
    let old = &bench.seats["w6-old"];
    assert_eq!((old.kind, old.needs_you, old.review), (SeatKind::Ended, false, false));
    seat_inputs().dismiss(["w6-near-talk".to_string()]);
    bench.after(500);
    assert_eq!(bench.kind("w6-near"), Some(SeatKind::Ended), "not to be shown again");
}

#[test]
fn a_cli_that_ended_with_the_app_is_judged_at_the_time_it_was_last_seen() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("marks.json");
    let mut marks = SeatMarks::open(Some(path.clone()), 1);
    let begun = seat_clock::now() - 3 * HOUR;
    // A command was left running and mentioned for an hour: the app ended after it.
    let seen = |after: u64| SeenProcess {
        id: "7@1".into(), started_at: 1_000, last_seen: (begun + after) as i64, leaving: false, has_record: Some(true),
    };
    marks.saw("w7-talk", seen(2 * HOUR));
    marks.saw("w7-soon-talk", seen(MINUTE));
    marks.save(UserMarks::default(), true);

    let mut bench = Bench::new(&[], SeatMarks::open(Some(path), 2));
    for tab in ["w7", "w7-soon"] {
        let talk = format!("{tab}-talk");
        bench.tab(tab);
        bench.rows.leave_command(&talk, begun);
    }
    bench.after(0);
    assert_eq!(bench.kind("w7"), Some(SeatKind::Stopped));
    assert_eq!(bench.kind("w7-soon"), Some(SeatKind::Cut));
}

#[test]
fn a_hook_that_comes_before_the_record_is_read_is_not_overtaken_by_it() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w8");
    bench.terminal("w8", Some((9, start)));
    bench.rows.begins("w8-talk", ended - 1_000);
    bench.rows.ends("w8-talk", ended);
    bench.after(0);
    let hub = bench.worker.hub;
    let ask = SeatHook { event: "PermissionRequest".into(), tool_name: Some("Bash".into()), ..SeatHook::default() };
    hub.send("w8", None, SeatEvent::Hook(ask));
    bench.after(3_000);
    assert_eq!(bench.kind("w8"), Some(SeatKind::NeedsAnswer));
}

#[test]
fn a_planned_restart_puts_off_the_review_and_goes_with_its_cli() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    let due = bench.now + 20 * MINUTE;
    for tab in ["w11", "w11-gone"] {
        let talk = format!("{tab}-talk");
        bench.tab(tab);
        bench.rows.begins(&talk, ended - 9);
        bench.rows.add(&talk, ended - 8, json!({"type": "assistant", "message": {"id": "a", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "t", "name": "ScheduleWakeup", "input": {}}]}}));
        bench.rows.add(&talk, ended - 7, json!({"type": "user", "toolUseResult": {"scheduledFor": due},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "t"}]}}));
        bench.rows.ends(&talk, ended);
    }
    bench.terminal("w11", Some((9, start)));
    bench.after(0).after(1_000);
    let seat = &bench.seats["w11"];
    assert_eq!((seat.kind, seat.resume_at, seat.review), (SeatKind::Ended, Some(due), false));
    assert_eq!(bench.kind("w11-gone"), Some(SeatKind::Cut), "nobody is left to go on");
}

#[test]
fn the_next_one_shot_job_is_chosen_even_when_no_more_rows_arrive() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    let tab = "next-job";
    let talk = "next-job-talk";
    b.tab(tab);
    b.terminal(tab, Some((9, start)));
    b.rows.begins(talk, b.now - MINUTE);
    let first = b.now + 10 * MINUTE;
    let second = b.now + 30 * MINUTE;
    for (id, due) in [("one", first), ("two", second)] {
        b.rows.add(talk, b.now - 5_000, json!({"type":"assistant","message":{"id":id,"stop_reason":"tool_use",
            "content":[{"type":"tool_use","id":id,"name":"CronCreate","input":{"recurring":false}}]}}));
        b.rows.add(talk, b.now - 4_000, json!({"type":"user","toolUseResult":{"id":id,"recurring":false,"nextFireAt":due},
            "message":{"content":[{"type":"tool_result","tool_use_id":id}]}}));
    }
    b.rows.ends(talk, b.now - 1_000);
    b.after(0);
    assert_eq!(b.seats[tab].resume_at, Some(first));
    b.after(12 * MINUTE - 1);
    assert_eq!(b.seats[tab].resume_at, Some(first));
    b.after(1);
    assert_eq!((b.seats[tab].resume_at, b.seats[tab].review), (Some(second), false));
    b.after(20 * MINUTE);
    assert_eq!((b.seats[tab].resume_at, b.seats[tab].review), (None, true));
}

#[test]
fn a_wakeup_fire_without_a_scheduled_turn_stays_planned_until_the_stall() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    let tab = "fire-only";
    let talk = "fire-only-talk";
    b.tab(tab);
    b.terminal(tab, Some((9, start)));
    let due = b.now + MINUTE;
    b.rows.begins(talk, b.now - MINUTE);
    b.rows.add(talk, b.now - 3_000, json!({"type":"assistant","message":{"id":"m","stop_reason":"tool_use",
        "content":[{"type":"tool_use","id":"wake","name":"ScheduleWakeup","input":{}}]}}));
    b.rows.add(talk, b.now - 2_000, json!({"type":"user","toolUseResult":{"scheduledFor":due},
        "message":{"content":[{"type":"tool_result","tool_use_id":"wake"}]}}));
    b.rows.ends(talk, b.now - 1_000);
    b.after(0);
    b.rows.add(talk, due, json!({"type":"system","subtype":"scheduled_task_fire"}));
    b.after(MINUTE);
    assert_eq!((b.seats[tab].resume_at, b.seats[tab].review), (Some(due), false));
    b.after(2 * MINUTE - 1);
    assert_eq!((b.kind(tab), b.seats[tab].review), (Some(SeatKind::Ended), false));
    b.after(1);
    assert_eq!(b.seats[tab].error_reason, Some(SeatErrorReason::ScheduleNotTaken));
}

#[test]
fn a_child_of_a_codex_conversation_counts_until_its_own_record_ends() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w12").agent_kind = Some("codex".into());
    bench.terminal("w12", Some((9, start)));
    bench.terminals[0].target.agent_kind = "codex".into();
    let event = |payload: Value| json!({"type": "event_msg", "payload": payload});
    bench.rows.add("w12-talk", ended - 2, event(json!({"type": "task_started", "turn_id": "one"})));
    bench.rows.add("w12-talk", ended - 1, event(json!({"type": "item_completed", "thread_id": "w12-talk",
        "item": {"type": "SubAgentActivity", "agent_thread_id": "helper", "kind": "started"}})));
    bench.rows.add("w12-talk", ended, event(json!({"type": "task_complete", "turn_id": "one", "last_agent_message": "x"})));
    bench.after(0).after(1_000);
    assert_eq!(bench.kind("w12"), Some(SeatKind::Background));
    for _ in 0..3 {
        bench.rows.news.borrow_mut().insert("helper".into(), ChildNews::default());
        bench.after(8 * MINUTE);
        assert_eq!(bench.kind("w12"), Some(SeatKind::Background), "it is still writing");
    }
    bench.rows.news.borrow_mut().insert("helper".into(), ChildNews { ended: true, answered_at: None });
    bench.after(1_000);
    assert_eq!(bench.kind("w12"), Some(SeatKind::Ended));
}

#[test]
fn a_childs_approval_stays_open_until_its_own_record_answers_it() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    bench.tab("w14").agent_kind = Some("codex".into());
    bench.terminal("w14", Some((9, start)));
    bench.terminals[0].target.agent_kind = "codex".into();
    let event = |payload: Value| json!({"type": "event_msg", "payload": payload});
    let begun = bench.now - 1_000;
    bench.rows.add("w14-talk", begun, event(json!({"type": "task_started", "turn_id": "one"})));
    bench.rows.add("w14-talk", begun, event(json!({"type": "item_completed", "thread_id": "w14-talk",
        "item": {"type": "SubAgentActivity", "agent_thread_id": "helper", "kind": "started"}})));
    bench.after(0).after(1_000);
    // The second one is a subagent of the subagent: the conversation's own record never names it.
    for id in ["helper", "deeper"] {
        let hook = SeatHook { event: "PermissionRequest".into(), agent_id: Some(id.into()), ..SeatHook::default() };
        bench.worker.hub.send("w14", None, SeatEvent::Hook(hook));
    }
    bench.after(20 * MINUTE).after(20 * MINUTE);
    assert_eq!(bench.kind("w14"), Some(SeatKind::NeedsAnswer), "nobody has answered yet");
    let later = bench.now;
    bench.rows.add("w14-talk", later, event(json!({"type": "task_complete", "turn_id": "one", "last_agent_message": "x"})));
    bench.rows.add("w14-talk", later, event(json!({"type": "task_started", "turn_id": "two"})));
    bench.after(1_000);
    assert_eq!(bench.seats["w14"].ask.as_ref().map(|ask| ask.count), Some(2), "the next reply does not answer them");
    let answered = |now: u64| ChildNews { ended: false, answered_at: Some(seat_clock::to_wall(now) as i64) };
    bench.rows.news.borrow_mut().insert("helper".into(), answered(bench.now));
    bench.after(1_000);
    assert_eq!(bench.seats["w14"].ask.as_ref().map(|ask| ask.count), Some(1));
    bench.rows.news.borrow_mut().insert("deeper".into(), answered(bench.now));
    bench.after(1_000);
    assert_eq!(bench.kind("w14"), Some(SeatKind::Working));
}

#[test]
fn a_record_that_could_not_be_read_at_first_tells_nothing_new_later() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start), (8, start)], no_marks());
    for (tab, pid) in [("w15", 9), ("w15-new", 8)] {
        bench.tab(tab);
        bench.terminal(tab, Some((pid, start)));
    }
    bench.after(0).after(1_000);
    assert_eq!(bench.kind("w15"), Some(SeatKind::Idle));
    // It was there all the time, from long before this CLI began.
    let begun = start * 1_000 - 20 * MINUTE;
    bench.rows.begins("w15-talk", begun);
    let now = bench.now;
    bench.rows.begins("w15-new-talk", now);
    // A record that is not there is looked for less and less often.
    bench.after(2_000);
    assert_eq!(bench.kind("w15"), Some(SeatKind::Cut), "its reply went with the CLI of that time");
    assert_eq!(bench.seats["w15"].since, Some(begun));
    assert_eq!(bench.kind("w15-new"), Some(SeatKind::Working), "this one has just begun");
}

#[test]
fn a_first_read_failure_in_the_current_cli_does_not_move_a_reply_past_its_marks() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.tab("late-marks");
    b.terminal("late-marks", Some((9, start)));
    b.after(0);
    let end = b.now - MINUTE;
    let at = seat_clock::to_wall(end + 1_000);
    seat_inputs().mark_opened("late-marks-talk", at);
    seat_inputs().set_done("late-marks-talk", Some(at));
    b.after(1_000);
    b.rows.begins("late-marks-talk", end - MINUTE);
    b.rows.ends("late-marks-talk", end);
    b.after(2_000);
    let seat = &b.seats["late-marks"];
    assert_eq!(seat.turn_ended_at, Some(end));
    assert_eq!((seat.done_marked, seat.unread, seat.review), (true, false, false));
    assert_eq!(seat_inputs().done_at("late-marks-talk"), Some(at));
}

#[test]
fn a_resumed_record_keeps_the_approval_and_the_other_childs_answer() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "resumed-codex";
    b.hookless(tab, "codex", 7);
    b.after(0);
    for id in ["answered", "waiting"] {
        let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some(id.into()), ..SeatHook::default() };
        b.worker.hub.send(tab, None, SeatEvent::Hook(ask));
    }
    b.after(2_000);
    assert_eq!(b.seats[tab].ask.as_ref().unwrap().count, 2);
    let answered = ChildNews { ended: false, answered_at: Some(seat_clock::to_wall(b.now) as i64) };
    b.rows.news.borrow_mut().insert("answered".into(), answered);
    b.after(1_000);
    let waiting = b.seats[tab].ask.clone().unwrap();
    assert_eq!(waiting.count, 1);
    let attention = |b: &Bench| match &b.worker.told[tab] {
        Told::Seat(decided) => decided.attention_id.clone().unwrap(),
        _ => panic!("expected the child's approval"),
    };
    let number = attention(&b);

    let old = start * 1_000 - MINUTE;
    for event in ["task_started", "task_complete"] {
        b.rows.add("resumed-codex-talk", old, json!({"type":"event_msg","payload":{
            "type":event,"turn_id":"previous","last_agent_message":"x"}}));
    }
    b.after(1_000);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    assert_eq!(b.seats[tab].ask.as_ref(), Some(&waiting));
    assert_eq!(attention(&b), number);
    b.rows.news.borrow_mut().insert("waiting".into(), answered);
    b.after(1_000);
    assert!(b.seats[tab].ask.is_none());
}

#[test]
fn a_childs_answer_first_available_at_eight_seconds_is_read_that_second() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "late-approval";
    b.hookless(tab, "codex", 7);
    b.rows.add("late-approval-talk", b.now - MINUTE, json!({"type":"event_msg","payload":{"type":"task_started"}}));
    b.after(0);
    let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some("late".into()), ..SeatHook::default() };
    b.worker.hub.send(tab, None, SeatEvent::Hook(ask));
    // Start looking at second zero. Ordinary backoff would look at 0, 1, 3, 7 and 15.
    b.worker.read_at = None;
    b.after(0);
    for _ in 1..=7 {
        b.after(1_000);
    }
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    let answer = ChildNews { ended: false, answered_at: Some(seat_clock::to_wall(b.now) as i64) };
    b.rows.news.borrow_mut().insert("late".into(), answer);
    b.after(1_000);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
}

#[test]
fn an_answer_before_sleep_cannot_close_the_next_request_after_waking() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "sleep-approval";
    b.hookless(tab, "codex", 7);
    b.after(0);
    let key = b.worker.hub.shown(tab).unwrap();
    let woke = b.now;
    let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some("helper".into()), ..SeatHook::default() };
    b.worker.hub.with(&key, |facts| facts.apply(woke + 100, SeatEvent::Hook(ask)));
    // The wall clock was already an hour ahead before another eight hours of sleep.
    let from_wall = |wall| if wall < woke + HOUR { wall - HOUR } else { wall - 9 * HOUR };
    for (elapsed, wall, waiting) in [(2_000, woke + HOUR - 100, true), (3_000, woke + 9 * HOUR + 2_500, false)] {
        let news = ChildNews { ended: false, answered_at: Some(wall as i64) };
        b.rows.news.borrow_mut().insert("helper".into(), news);
        let now = woke + elapsed;
        b.worker.listen_to_children(&key, now, from_wall);
        let seat = b.worker.hub.with(&key, |facts| derive_seat(facts, now)).unwrap();
        assert_eq!(seat.kind == SeatKind::NeedsAnswer, waiting);
    }
}

#[test]
fn a_child_whose_record_is_not_read_here_still_counts_for_its_parent() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w16");
    bench.terminal("w16", Some((9, start)));
    bench.rows.begins("w16-talk", ended - 9);
    bench.rows.ends("w16-talk", ended);
    let child = bench.tab("w16-gemini");
    (child.agent_kind, child.parent_tab_id) = (Some("antigravity".into()), Some("tab-w16".into()));
    bench.terminal("w16-gemini", None);
    bench.terminals[1].target.agent_kind = "antigravity".into();
    bench.terminals[1].busy = true;
    bench.after(0);
    assert_eq!((bench.seats["w16"].child_tabs, bench.seats["w16"].review), (1, false));
    bench.terminals[1].busy = false;
    bench.after(1_000);
    assert_eq!((bench.seats["w16"].child_tabs, bench.seats["w16"].review), (0, true));
}

#[test]
fn what_the_user_did_to_a_tab_goes_to_the_conversation_it_turns_out_to_show() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w17").agent_session_id = None;
    bench.terminal("w17", Some((9, start)));
    bench.terminals[0].conversation = None;
    bench.after(0);
    {
        let mut inputs = seat_inputs();
        inputs.keep_for("w17");
        inputs.mark_opened("w17", seat_clock::to_wall(bench.now));
        inputs.mark_done("tab-w17", "w17", Some(seat_clock::to_wall(bench.now)), seat_clock::to_wall(bench.now));
    }
    bench.rows.begins("w17-talk", ended - 9);
    bench.rows.ends("w17-talk", ended);
    bench.terminals[0].conversation = Some("w17-talk".into());
    bench.after(1_000).after(1_000);
    let seat = &bench.seats["w17"];
    assert_eq!((seat.kind, seat.unread, seat.done_marked), (SeatKind::Ended, false, true));
}

#[test]
fn what_the_user_does_is_saved_in_the_next_round_and_again_until_it_works() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let mut bench = Bench::new(&[], SeatMarks::open(Some(path.clone()), 1));
    bench.tab("w18");
    bench.after(0);
    seat_inputs().mark_done("tab-w18", "w18-talk", Some(5), 5);
    bench.after(100);
    let saved = |id: &str| std::fs::read_to_string(&path).is_ok_and(|text| text.contains(id));
    assert!(saved("w18-talk"));
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    seat_inputs().mark_done("tab-w18", "w18-other", Some(5), 5);
    bench.after(100);
    std::fs::remove_dir(&path).unwrap();
    bench.after(SAVE_AGAIN_MS);
    assert!(saved("w18-other"));
}

#[test]
fn quitting_right_after_the_phones_success_reply_saves_both_marks_without_another_round() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let mut bench = Bench::new(&[], SeatMarks::open(Some(path.clone()), 1));
    bench.tab("quit-now");
    bench.after(0);

    let opened = json!({"session_ids":["quit-now"]});
    let done = json!({"session_id":"quit-now", "done":true});
    let store = SessionStateStore::new();
    assert_eq!(crate::commands::seat::from_socket(&store, "session.opened", &opened), Some(Ok(())));
    assert_eq!(crate::commands::seat::from_socket(&store, "session.set_done", &done), Some(Ok(())));
    assert!(bench.worker.flush_marks());
    let mut later = SeatInputs::default();
    SeatMarks::open(Some(path), 2).restore(&mut later);
    assert!(later.marks().opened_at.contains_key("quit-now-talk"));
    assert!(later.done_at("quit-now-talk").is_some());
}

#[test]
fn clearing_the_previous_reply_cannot_clear_a_second_click_even_in_the_same_millisecond() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], SeatMarks::open(Some(path.clone()), 1));
    let at = bench.now;
    bench.tab("recheck");
    bench.terminal("recheck", Some((9, start)));
    bench.rows.begins("recheck-talk", at - MINUTE);
    bench.rows.ends("recheck-talk", at - 1);
    bench.after(0);
    let click = || crate::commands::seat::seat_set_done("recheck".into(), Some(at), None, Some("tab-recheck".into()));
    click();
    bench.after(100);
    assert!(bench.seats["recheck"].done_marked);

    let key = bench.worker.hub.shown("recheck").unwrap();
    let context = bench.worker.talks[&key].context.clone();
    bench.rows.begins(&key.id, at + 1_000);
    let kinds = bench.worker.learn_conversations(&bench.tabs, &bench.terminals);
    bench.worker.read_records(&kinds, &bench.terminals, at + 1_000);
    let mut undone = Vec::new();
    let next = bench.worker.decide(&key, &context, at + 1_000, &mut undone).unwrap();
    assert!(!next.seat.done_marked && !undone.is_empty());
    click();
    bench.worker.keep_marks(&undone, at + 1_000);

    let mut later = SeatInputs::default();
    SeatMarks::open(Some(path), at + 2_000).restore(&mut later);
    assert_eq!(later.done_at(&key.id), Some(at));
    bench.after(1_000);
    assert!(bench.seats["recheck"].done_marked);
}

#[test]
fn without_a_click_a_late_read_restores_marks_and_reconsiders_the_previous_cli() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    std::fs::create_dir(&path).unwrap();
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], SeatMarks::open(Some(path.clone()), seat_clock::now()));
    bench.restore();
    let begun = bench.now - 3 * HOUR;
    bench.tab("late-process");
    bench.rows.leave_command("late-process-talk", begun);
    bench.tab("late-done");
    bench.rows.begins("late-done-talk", begun);
    bench.rows.ends("late-done-talk", begun + 10);
    bench.tab("late-unread");
    bench.terminal("late-unread", Some((9, start)));
    bench.rows.begins("late-unread-talk", bench.now - 2 * MINUTE);
    bench.rows.ends("late-unread-talk", bench.now - MINUTE);
    bench.after(0).after(1_000);
    assert!(!bench.seats["late-unread"].unread);
    assert_eq!(bench.kind("late-process"), Some(SeatKind::Cut));
    assert!(!bench.seats["late-done"].done_marked);
    assert_eq!(bench.worker.inputs().changes(), 0);

    std::fs::remove_dir(&path).unwrap();
    let mut previous = SeatMarks::open(Some(path), 1);
    let mut inputs = SeatInputs::default();
    inputs.mark_done("tab-late-done", "late-done-talk", Some(begun + 20), begun + 20);
    // The command had already expired when the old CLI was last seen.
    previous.saw("late-process-talk", SeenProcess {
        id: "7@1".into(), started_at: 1_000, last_seen: (begun + 2 * HOUR) as i64, leaving: false, has_record: Some(true),
    });
    assert!(previous.save(inputs.marks(), true));
    bench.after(1_000);
    assert_eq!(bench.kind("late-process"), Some(SeatKind::Stopped));
    assert!(bench.seats["late-done"].done_marked);
    assert!(bench.seats["late-unread"].unread && bench.seats["late-unread"].review);
    assert_eq!(bench.worker.inputs().changes(), 0);
}

#[test]
fn a_record_that_was_replaced_is_learnt_again() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut bench = Bench::new(&[(9, start)], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w10");
    bench.terminal("w10", Some((9, start)));
    bench.rows.begins("w10-talk", ended);
    bench.after(0).after(1_000);
    assert_eq!(bench.kind("w10"), Some(SeatKind::Working));
    bench.rows.begins("w10-talk", ended - 2);
    bench.rows.ends("w10-talk", ended - 1);
    bench.rows.restarted.set(true);
    bench.after(1_000);
    assert_eq!(bench.kind("w10"), Some(SeatKind::Ended));
    assert_eq!(bench.seats["w10"].turn_ended_at, Some(ended - 1));
}

#[test]
fn a_closed_tab_is_told_once() {
    let mut bench = Bench::new(&[], no_marks());
    let ended = bench.now - MINUTE;
    bench.tab("w9");
    bench.tab("w9-other");
    bench.rows.begins("w9-other-talk", ended - 1_000);
    bench.after(0);
    assert!(bench.seats.contains_key("w9-other"));
    bench.tabs.pop();
    bench.after(500);
    assert!(!bench.seats.contains_key("w9-other"));
}

#[path = "seat_worker_bench.rs"]
mod bench;

impl Bench {
    fn hookless(&mut self, tab: &str, kind: &str, pid: u32) {
        self.tab(tab).agent_kind = Some(kind.into());
        self.terminals.push(Terminal {
            target: CliTarget { tab: tab.into(), agent_kind: kind.into(), root_pid: Some(pid), hooked: None },
            conversation: None,
            hook_conversation: None,
            screen_visible: true,
            busy: false,
            entered_at: None,
            output: Some(1),
        });
    }
}

#[test]
fn a_hookless_grok_stays_busy_through_silence_and_ends_from_its_record() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    b.hookless("grok-quiet", "grok", 7);
    b.rows.add("grok-quiet-talk", b.now - 100, json!({"type":"turn_started","turn_number":1}));
    b.after(0);
    assert_eq!(b.kind("grok-quiet"), Some(SeatKind::Working));
    b.after(2 * MINUTE);
    assert_eq!(b.kind("grok-quiet"), Some(SeatKind::Working));
    b.rows.add("grok-quiet-talk", b.now, json!({"type":"turn_ended","outcome":"completed"}));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("grok-quiet"), Some(SeatKind::Ended));
}

#[test]
fn another_cli_in_the_same_terminal_does_not_inherit_a_cut_unless_it_resumes_it() {
    const ID: &str = "12345678-1234-4123-8123-123456789abc";
    let start = seat_clock::now() / 1_000 - 600;
    for (tab, kind, args, resume) in [
        ("switch-kind", "grok", &["codex", "--no-alt-screen"] as &[&str], false),
        ("switch-talk", "codex", &["codex"], false),
        ("same-talk", "codex", &["codex", "resume", ID], true),
        ("resume-talk", "claude", &["claude", "--resume", ID], true),
    ] {
        let mut b = Bench::new(&[(7, start)], no_marks());
        b.restore();
        b.hookless(tab, kind, 7);
        b.tabs[0].agent_session_id = Some(ID.into());
        b.terminals[0].conversation = Some(ID.into());
        let at = b.now - 1_000;
        match kind {
            "grok" => b.rows.add(ID, at, json!({"type":"turn_started","turn_number":1})),
            "claude" => b.rows.begins(ID, at),
            _ => b.rows.add(ID, at, json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"one"}})),
        }
        b.after(0);
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        b.end(7);
        b.terminals[0].conversation = None;
        b.after(2_500);
        assert_eq!(b.kind(tab), Some(SeatKind::Cut));

        // Same terminal and even the same PID, with a new birth time.
        b.worker.watch.processes_mut().0.insert(7, b.now / 1_000);
        b.worker.watch.processes_mut().2 = Some(args);
        b.terminals[0].target.agent_kind = args[0].into();
        b.after(2_500);
        for _ in 0..2 {
            let expected = if resume { SeatKind::Cut } else { SeatKind::Idle };
            assert_eq!(b.kind(tab), Some(expected), "{tab}");
            assert_eq!(b.seats[tab].needs_you, resume);
            assert_eq!(b.worker.hub.shown(tab).is_some(), resume);
            b.after(READ_EVERY_MS);
        }
        if !resume {
            b.terminals[0].conversation = Some("next-talk".into());
            b.rows.add("next-talk", b.now, json!({"type":"event_msg","payload":{"type":"task_started"}}));
            b.after(READ_EVERY_MS);
            assert_eq!(b.kind(tab), Some(SeatKind::Working));
            assert_eq!(b.worker.hub.shown(tab).unwrap().id, "next-talk");
        }
    }
}

#[test]
fn a_claude_hook_before_the_next_process_search_keeps_the_cut_on_resume() {
    let tab = "early-resume";
    let id = "early-resume-talk";
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    b.restore();
    b.hookless(tab, "claude", 7);
    b.rows.begins(id, b.now - MINUTE);
    b.after(0);
    b.end(7);
    b.after(12_000);
    assert_eq!(b.kind(tab), Some(SeatKind::Cut));

    // SessionStart has proved both names. Neither the monitor nor the file has caught up.
    let new = ProcessId { pid: 8, started_at: b.now / 1_000 };
    b.worker.watch.processes_mut().0.insert(new.pid, new.started_at);
    b.terminals[0].target.hooked = Some(new);
    b.terminals[0].hook_conversation = Some(id.into());
    let key = b.worker.hub.shown(tab).unwrap();
    b.worker.hub.bind(tab, key.clone());
    for _ in 0..5 {
        b.after(500);
        assert_eq!(b.worker.hub.shown(tab).as_ref(), Some(&key));
        assert_eq!(b.kind(tab), Some(SeatKind::Cut));
        assert!(b.seats[tab].needs_you);
    }
}

#[test]
fn a_numberless_codex_resume_follows_the_previous_record_only_after_a_new_turn() {
    for args in [&["codex", "resume", "--last"] as &[&str], &["codex", "resume"]] {
        let tab = "pick-resume";
        let id = "12345678-1234-4123-8123-123456789abd";
        let start = seat_clock::now() / 1_000 - 600;
        let mut b = Bench::new(&[(7, start)], no_marks());
        b.restore();
        b.hookless(tab, "codex", 7);
        b.tabs[0].agent_session_id = Some(id.into());
        b.terminals[0].conversation = Some(id.into());
        let event = |kind: &str| json!({"type":"event_msg","payload":{"type":kind}});
        b.rows.add(id, b.now - MINUTE, event("task_started"));
        b.rows.add(id, b.now - 1_000, event("task_complete"));
        b.after(0);
        b.end(7);
        b.after(2_500);
        let birth = b.now / 1_000;
        b.worker.watch.processes_mut().0.insert(7, birth);
        b.worker.watch.processes_mut().2 = Some(args);
        b.after(2_500);
        b.rows.add(id, birth * 1_000 - 1, event("task_started"));
        b.after(READ_EVERY_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Idle));
        assert!(b.worker.hub.shown(tab).is_none());

        b.terminals[0].entered_at = Some(b.now);
        b.rows.add(id, b.now, event("task_started"));
        b.after(READ_EVERY_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        assert_eq!(b.worker.hub.shown(tab).unwrap().id, id);
        b.after(NAME_TALK_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        b.rows.add(id, b.now, event("task_complete"));
        b.after(READ_EVERY_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Ended));
    }
}

#[test]
fn a_codex_resume_picker_does_not_consume_another_tabs_first_read() {
    let id = "12345678-1234-4123-8123-123456789abe";
    for expected in [SeatKind::Ended, SeatKind::Cut, SeatKind::Limit] {
        let mut b = Bench::new(&[(7, seat_clock::now() / 1_000 - 600)], no_marks());
        b.restore();
        b.hookless("picker", "codex", 7);
        b.tabs[0].agent_session_id = Some(id.into());
        b.terminals[0].conversation = Some(id.into());
        b.rows.add(id, b.now - MINUTE, json!({"type":"event_msg","payload":{"type":"task_started"}}));
        if expected != SeatKind::Cut {
            let mut end = json!({"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"ok"}});
            if expected == SeatKind::Limit {
                end["payload"]["error"] = json!({"codex_error_info":"usage_limit_exceeded"});
            }
            b.rows.add(id, b.now - 1_000, end);
        }
        b.after(0);
        b.end(7);
        b.after(2_500);
        let birth = b.now / 1_000;
        b.worker.watch.processes_mut().0.insert(7, birth);
        b.worker.watch.processes_mut().2 = Some(&["codex", "resume"]);
        b.after(2_500).after(READ_EVERY_MS);
        assert!(b.worker.hub.shown("picker").is_none());

        b.worker.watch.processes_mut().0.insert(8, birth);
        b.hookless("other-tab", "codex", 8);
        b.tabs[1].agent_session_id = Some(id.into());
        b.terminals[1].conversation = Some(id.into());
        b.after(2_500);
        assert_eq!(b.kind("other-tab"), Some(expected));
        assert!(b.worker.hub.shown("picker").is_none());
    }
}

#[test]
fn a_hookless_codex_can_get_its_first_record_after_thirty_seconds() {
    let start = seat_clock::now() / 1_000;
    let mut b = Bench::new(&[(7, start)], no_marks());
    b.hookless("late-codex", "codex", 7);
    b.tabs[0].agent_session_id = None;
    b.after(0).after(9_000);
    assert_eq!(b.kind("late-codex"), Some(SeatKind::Idle), "it may have been started with a prompt");
    assert!(!b.seats["late-codex"].needs_you && !b.seats["late-codex"].unread);
    b.after(22_000);
    let row = |event: &str| json!({"type":"event_msg","payload":{"type":event,"turn_id":"one"}});
    b.rows.add("other-codex", b.now, row("task_started"));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("late-codex"), Some(SeatKind::Unknown), "no trusted conversation yet");
    b.terminals[0].conversation = Some("late-codex-talk".into());
    b.rows.add("late-codex-talk", b.now, row("task_started"));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("late-codex"), Some(SeatKind::Working));
    b.rows.add("late-codex-talk", b.now, row("task_complete"));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("late-codex"), Some(SeatKind::Ended));
}

#[test]
fn a_codex_that_was_asked_nothing_is_idle_however_long_it_waits() {
    let start = seat_clock::now() / 1_000;
    let table = Table(HashMap::from([(7, start)]), None, Some(&["codex.exe", "--no-alt-screen"]));
    let mut b = Bench::with_table(table, no_marks());
    let tab = "new-codex";
    b.hookless(tab, "codex", 7);
    b.tabs[0].agent_session_id = None;
    // The command that started it was typed into the shell.
    b.terminals[0].entered_at = Some(start * 1_000 + 900);
    b.after(0).after(10 * MINUTE);
    assert_eq!(b.kind(tab), Some(SeatKind::Idle));
    // Enter answers the question about the folder, and then sends a message.
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    let seat = &b.seats[tab];
    assert!(seat.needs_you && seat.basis == SeatBasis::Screen && seat.ask.as_ref().is_some_and(|ask| ask.blocking));
    b.terminals[0].entered_at = Some(seat_clock::to_wall(seat_clock::now()));
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.after(10 * MINUTE);
    assert_eq!(b.kind(tab), Some(SeatKind::Idle));
    b.terminals[0].entered_at = Some(seat_clock::to_wall(b.now));
    b.after(5_000);
    assert_eq!(b.kind(tab), Some(SeatKind::Idle), "its conversation is being looked for");
    b.after(NAME_TALK_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::Unknown), "it was asked something that cannot be read");
}

#[test]
fn a_tab_whose_cli_ended_before_it_named_its_conversation_has_ended() {
    let start = seat_clock::now() / 1_000;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "left-at-the-question";
    b.hookless(tab, "claude", 7);
    b.tabs[0].agent_session_id = None;
    b.after(0);
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    b.end(7);
    b.after(2_500);
    assert_eq!(b.kind(tab), Some(SeatKind::Stopped));
    assert!(!b.seats[tab].needs_you);

    // A window lists the tab a moment before its terminal, and the CLI comes much later.
    let mut new = Bench::new(&[], no_marks());
    let tab = "just-opened";
    new.tab(tab).agent_session_id = None;
    new.after(0).after(2_000);
    assert_eq!(new.kind(tab), Some(SeatKind::Idle), "its terminal is on the way");
    new.tabs.clear();
    new.hookless(tab, "claude", 9);
    new.tabs[0].agent_session_id = None;
    new.after(500).after(45_000);
    assert_eq!(new.kind(tab), Some(SeatKind::Idle), "its CLI is still starting");
    new.worker.watch.processes_mut().0.insert(9, new.now / 1_000);
    new.after(2_500);
    assert_eq!(new.kind(tab), Some(SeatKind::Idle));
    new.end(9);
    new.after(2_500);
    assert_eq!(new.kind(tab), Some(SeatKind::Stopped));
    // Its terminal has gone as well, and is not waited for again.
    new.terminals[0].target.root_pid = None;
    new.after(500);
    assert_eq!(new.kind(tab), Some(SeatKind::Stopped));

    // A tab whose terminal never comes does not wait for ever.
    let mut never = Bench::new(&[], no_marks());
    never.tab("no-terminal").agent_session_id = None;
    never.after(0).after(START_CLI_MS);
    assert_eq!(never.kind("no-terminal"), Some(SeatKind::Stopped));

    // One that takes long to start has not ended, and one that never does has.
    let mut slow = Bench::new(&[], no_marks());
    slow.hookless("slow-start", "claude", 8);
    slow.tabs[0].agent_session_id = None;
    slow.after(0).after(30_000);
    assert_eq!(slow.kind("slow-start"), Some(SeatKind::Idle));
    slow.after(START_CLI_MS);
    assert_eq!(slow.kind("slow-start"), Some(SeatKind::Stopped));
}

#[test]
fn a_prompt_that_came_before_the_conversation_was_known_stays_until_it_is_answered() {
    let start = seat_clock::now() / 1_000;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "trust-this-folder";
    b.hookless(tab, "claude", 7);
    b.tabs[0].agent_session_id = None;
    b.after(0);
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    let since = b.seats[tab].since;
    // The tab learns the number it was started with, before there is any record.
    b.terminals[0].conversation = Some("trust-this-folder-talk".into());
    b.after(READ_EVERY_MS).after(READ_EVERY_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    assert_eq!(b.seats[tab].since, since);
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Idle));

    let mut left = Bench::new(&[(9, start)], no_marks());
    let tab = "do-not-trust";
    left.hookless(tab, "claude", 9);
    left.after(0);
    left.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    left.after(500);
    assert_eq!(left.kind(tab), Some(SeatKind::NeedsAnswer));
    left.end(9);
    left.after(2_500);
    assert_eq!(left.kind(tab), Some(SeatKind::Stopped));
    assert!(!left.seats[tab].needs_you);
}

#[test]
fn a_prompt_that_came_before_its_cli_was_found_stays_until_it_is_answered() {
    let start = seat_clock::now() / 1_000;
    for (kind, replied) in [("claude", false), ("claude", true), ("codex", false), ("codex", true), ("grok", false)] {
        let tab = &format!("asks-first-{kind}-{replied}");
        let mut b = Bench::new(&[], no_marks());
        b.hookless(tab, kind, 9);
        if replied && kind == "claude" {
            b.rows.begins(&format!("{tab}-talk"), b.now - HOUR);
            b.rows.ends(&format!("{tab}-talk"), b.now - HOUR + 1_000);
        } else if replied {
            b.rows.add(&format!("{tab}-talk"), b.now - HOUR, json!({"type":"event_msg","payload":{"type":"task_started"}}));
            b.rows.add(&format!("{tab}-talk"), b.now - HOUR + 1_000, json!({"type":"event_msg","payload":{"type":"task_complete"}}));
        }
        // A tab that was opened again: its conversation is known, its CLI not yet.
        b.after(0).after(FIND_CLI_MS).after(READ_EVERY_MS);
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
        b.after(500);
        b.worker.watch.processes_mut().0.insert(9, start);
        b.after(2_500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind} {replied}");
        b.after(MINUTE);
        assert!(b.seats[tab].needs_you, "{kind} {replied}: the screen tells it only once");
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
        b.after(500);
        assert_ne!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind} {replied}");
    }
}

#[test]
fn a_prompt_of_the_cli_before_goes_with_it() {
    let start = seat_clock::now() / 1_000;
    for kind in ["claude", "codex", "grok"] {
        let tab = &format!("asked-by-the-one-before-{kind}");
        let mut b = Bench::new(&[(9, start - 60)], no_marks());
        b.hookless(tab, kind, 9);
        b.after(0).after(READ_EVERY_MS);
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind}");
        b.asked();
        b.worker.watch.processes_mut().0.insert(9, start + 60);
        b.after(2_500);
        // The next one can ask the same, which only its screen tells.
        assert_eq!(b.asked(), [tab.as_str()], "{kind}");
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind}");
        b.worker.hub.screen_read(tab, None, true, false);
        b.after(500);
        assert_ne!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind}");
    }
}

#[test]
fn a_prompt_goes_along_when_its_cli_turns_out_to_have_a_new_conversation() {
    let start = seat_clock::now() / 1_000;
    for (kind, listed_first) in [("claude", true), ("claude", false), ("codex", true), ("codex", false), ("grok", true)] {
        let tab = &format!("asks-in-a-new-one-{kind}-{listed_first}");
        let mut b = Bench::new(&[], no_marks());
        if listed_first {
            // A window lists a tab before its terminal exists. Its record is looked for then.
            b.tab(tab).agent_kind = Some(kind.into());
            b.after(0).after(READ_EVERY_MS);
            b.tabs.clear();
        }
        b.hookless(tab, kind, 9);
        b.after(READ_EVERY_MS);
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
        b.after(500);
        // The conversation of the tab could not be opened, so its CLI began another one.
        b.terminals[0].conversation = Some(format!("{tab}-next"));
        b.worker.watch.processes_mut().0.insert(9, start);
        b.after(2_500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind} {listed_first}");
        b.after(MINUTE);
        assert!(b.seats[tab].needs_you, "{kind} {listed_first}: the screen tells it only once");
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::Idle), "{kind} {listed_first}");
        // One that was answered does not come back with the next conversation.
        b.terminals[0].conversation = Some(format!("{tab}-third"));
        b.after(READ_EVERY_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Idle), "{kind} {listed_first}");
    }
}

#[test]
fn a_prompt_of_the_next_cli_is_not_lost_with_the_conversation_before() {
    let start = seat_clock::now() / 1_000;
    for (kind, noticed) in [("claude", true), ("claude", false), ("codex", true), ("codex", false)] {
        let tab = &format!("asks-after-another-{kind}-{noticed}");
        let mut b = Bench::new(&[(9, start - 600)], no_marks());
        b.hookless(tab, kind, 9);
        b.after(0).after(READ_EVERY_MS);
        b.worker.hub.send(tab, None, SeatEvent::Hook(SeatHook { event: "SessionStart".into(), ..SeatHook::default() }));
        b.after(500);
        if noticed {
            b.end(9);
            b.after(2_500);
            assert_eq!(b.kind(tab), Some(SeatKind::Stopped), "{kind}");
        }
        // Another folder, where the next one asks before its first hook.
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
        b.after(500);
        b.worker.watch.processes_mut().0.insert(9, start);
        b.after(2_500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{kind} {noticed}");
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::Idle), "{kind} {noticed}");
    }
}

#[test]
fn a_resumed_cli_that_asks_before_its_first_hook_needs_an_answer() {
    let start = seat_clock::now() / 1_000;
    let tab = "resumed-and-asks";
    let talk = "24680000-0000-4000-8000-0000000000a1";
    let command: &[&str] = &["claude.exe", "--resume", "24680000-0000-4000-8000-0000000000a1"];
    let mut b = Bench::with_table(Table(HashMap::from([(9, start - 600)]), None, Some(command)), no_marks());
    b.hookless(tab, "claude", 9);
    b.tabs[0].agent_session_id = Some(talk.into());
    b.rows.begins(talk, b.now - MINUTE);
    b.rows.ends(talk, b.now - MINUTE + 1_000);
    b.after(0).after(READ_EVERY_MS);
    let key = b.worker.hub.shown(tab).unwrap();
    let hook = SeatHook { event: "Stop".into(), background_tasks: Some(Vec::new()), ..SeatHook::default() };
    b.worker.hub.with(&key, |facts| facts.apply((start - 50) * 1_000, SeatEvent::Hook(hook)));
    b.end(9);
    b.after(2_500);
    assert_eq!(b.kind(tab), Some(SeatKind::Stopped));
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    b.worker.watch.processes_mut().0.insert(9, start);
    b.after(2_500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended));
}

#[test]
fn a_hidden_codex_approval_ends_on_the_result_without_another_screen_scan() {
    for (hooked, late) in [(false, false), (true, false), (false, true), (true, true)] {
        let tab = "remote-approval";
        let id = "remote-approval-talk";
        let mut b = Bench::new(&[(7, seat_clock::now() / 1_000 - 600)], no_marks());
        b.restore();
        b.hookless(tab, "codex", 7);
        let start = json!({"type":"event_msg","payload":{"type":"task_started"}});
        let call = json!({"type":"response_item","payload":{
            "type":"function_call","name":"exec_command","call_id":"approved"
        }});
        if !late {
            b.rows.add(id, b.now - MINUTE, start.clone());
            b.rows.add(id, b.now - 1_000, call.clone());
        }
        b.after(0);
        let hub = b.worker.hub;
        if hooked {
            hub.send(tab, None, SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), ..SeatHook::default() }));
        }
        hub.send(tab, None, SeatEvent::Screen { approval: true });
        let output = |call: &str| json!({"type":"response_item","payload":{"type":"function_call_output","call_id":call}});
        if !late {
            b.rows.add(id, b.now, output("other"));
        }
        b.after(2_000);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
        b.terminals[0].screen_visible = false;
        b.after(READ_EVERY_MS);
        assert!(b.seats[tab].needs_you);
        if late {
            b.rows.add(id, b.now - MINUTE, start);
            b.rows.add(id, b.now - 10_000, output("earlier"));
            b.rows.add(id, b.now - 5_000, call);
            if !hooked {
                b.after(READ_EVERY_MS);
                assert!(b.seats[tab].needs_you);
            }
        }
        b.rows.add(id, b.now, output("approved"));
        b.after(READ_EVERY_MS);
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        assert!(!b.seats[tab].needs_you);
        assert!(b.seats[tab].ask.is_none());
    }
}

#[test]
fn a_codex_without_hooks_needs_an_answer_while_its_screen_asks() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "codex-without-hooks";
    b.hookless(tab, "codex", 7);
    b.rows.add(&format!("{tab}-talk"), b.now - 100,
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"one"}}));
    b.after(0);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
    let hub = b.worker.hub;
    hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    assert!(b.seats[tab].needs_you);
    // The hook works after all: it is the same question.
    let ask = || SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), ..SeatHook::default() });
    hub.send(tab, None, ask());
    b.after(500);
    let asked = b.seats[tab].ask.as_ref().unwrap().since;
    b.after(2_000);
    let ask = b.seats[tab].ask.as_ref().unwrap();
    assert_eq!((ask.since, ask.count), (asked, 1));
    hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
    // With hooks the words on the screen alone are a question once no hook followed.
    hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(2_000);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
}

#[test]
fn the_first_record_and_an_unused_cli_are_saved_without_waiting_for_the_timer() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let saved = || SeatMarks::open(Some(path.clone()), 1);
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start)], saved());
    b.restore();
    b.hookless("before-save", "claude", 7);
    b.hookless("at-exit", "claude", 8);
    b.after(0);
    let seen = |talk: &str| saved().process(talk).cloned().unwrap();
    let first = seen("before-save-talk");
    assert_eq!(first.has_record, Some(false));
    assert_eq!(seen("at-exit-talk").has_record, Some(false));
    b.after(500);
    assert_eq!(seen("before-save-talk"), first);
    b.rows.begins("before-save-talk", b.now);
    b.after(READ_EVERY_MS);
    let used = seen("before-save-talk");
    assert_eq!(used.has_record, Some(true));
    b.after(READ_EVERY_MS);
    assert_eq!(seen("before-save-talk"), used);

    // The first request in the other conversation came after the last round.
    b.rows.begins("at-exit-talk", b.now);
    assert!(b.worker.flush_marks());
    assert_eq!(seen("at-exit-talk").has_record, Some(true));
    assert_eq!(seen("before-save-talk"), used);
}

#[test]
fn a_conversation_nobody_wrote_to_is_kept_as_one_without_a_record() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start)], no_marks());
    for (tab, pid) in [("silent", 7), ("spoken", 8)] {
        b.hookless(tab, "claude", pid);
    }
    b.rows.begins("spoken-talk", b.now - MINUTE);
    b.rows.ends("spoken-talk", b.now - MINUTE + 1_000);
    b.after(0).after(NOTE_PROCESSES_EVERY_MS);
    let known = |b: &Bench, talk: &str| b.worker.marks.process(talk).map(|seen| seen.has_record);
    assert_eq!(known(&b, "silent-talk"), Some(Some(false)));
    assert_eq!(known(&b, "spoken-talk"), Some(Some(true)));
    b.rows.begins("silent-talk", b.now);
    b.after(30_000).after(NOTE_PROCESSES_EVERY_MS);
    assert_eq!(known(&b, "silent-talk"), Some(Some(true)));
}

#[test]
fn opening_a_tab_does_not_answer_its_approval_but_the_prompt_disappearing_does() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "hidden-prompt";
    b.tab(tab);
    b.terminal(tab, Some((7, start)));
    b.rows.begins("hidden-prompt-talk", b.now - MINUTE);
    b.after(0);
    let hub = b.worker.hub;
    let ask = SeatHook { event: "PermissionRequest".into(), ..SeatHook::default() };
    hub.send(tab, None, SeatEvent::Hook(ask));
    b.after(2_000);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    seat_inputs().mark_opened("hidden-prompt-talk", seat_clock::to_wall(b.now));
    hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
}

#[test]
fn a_screen_change_cannot_answer_two_codex_children() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "two-approvals";
    b.hookless(tab, "codex", 7);
    b.after(0);
    let hub = b.worker.hub;
    for id in ["first", "second"] {
        let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some(id.into()), ..SeatHook::default() };
        hub.send(tab, None, SeatEvent::Hook(ask));
    }
    b.after(2_000);
    hub.send(tab, None, SeatEvent::Screen { approval: true });
    hub.send(tab, None, SeatEvent::Screen { approval: false });
    b.rows.news.borrow_mut().insert("first".into(), ChildNews {
        ended: false, answered_at: Some(seat_clock::to_wall(b.now) as i64),
    });
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    assert_eq!(b.seats[tab].ask.as_ref().unwrap().count, 1);
}

#[test]
fn a_status_file_cannot_replace_a_known_conversation_or_follow_a_tab_to_another_one() {
    let start = seat_clock::now() / 1_000 - 600;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let status = json!({"pid":7, "startedAt":start * 1_000, "sessionId":"other-talk",
        "status":"waiting", "waitingFor":"permission prompt"});
    std::fs::write(sessions.join("7.json"), status.to_string()).unwrap();
    let mut b = Bench::with_table(Table(HashMap::from([(7, start)]), Some(folder.path().to_owned()), None), no_marks());
    b.hookless("bound", "claude", 7);
    b.rows.begins("bound-talk", b.now - MINUTE);
    b.after(0);
    assert_eq!(b.worker.hub.shown("bound").unwrap().id, "bound-talk");
    assert_eq!(b.kind("bound"), Some(SeatKind::Working));

    // The monitor confirms the change. The file itself need not change again.
    b.terminals[0].conversation = Some("other-talk".into());
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("bound"), Some(SeatKind::NeedsAnswer));
    b.terminals[0].conversation = Some("bound-talk".into());
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("bound"), Some(SeatKind::Working));
    b.rows.restarted.set(true);
    b.after(READ_EVERY_MS);
    assert_ne!(b.kind("bound"), Some(SeatKind::NeedsAnswer));
}

#[test]
fn without_a_hook_the_status_file_finds_the_conversation_and_the_record_ends_it() {
    let start = seat_clock::now() / 1_000 - 600;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let status = json!({"pid":7,"startedAt":start * 1_000,"sessionId":"unhooked-talk","status":"busy"});
    std::fs::write(sessions.join("7.json"), status.to_string()).unwrap();
    let mut b = Bench::with_table(Table(HashMap::from([(7, start)]), Some(folder.path().to_owned()), None), no_marks());
    b.hookless("unhooked", "claude", 7);
    b.tabs[0].agent_session_id = None;
    b.after(0);
    assert_eq!(b.kind("unhooked"), Some(SeatKind::Working));
    b.rows.begins("unhooked-talk", b.now);
    b.after(READ_EVERY_MS);
    // No Stop hook and no closing row yet. The status file still says busy.
    b.rows.add("unhooked-talk", b.now, json!({"type":"assistant","message":{"id":"one",
        "stop_reason":"end_turn","content":[{"type":"text","text":"x"}]}}));
    b.after(READ_EVERY_MS).after(2_000);
    assert_eq!(b.kind("unhooked"), Some(SeatKind::Ended));
}

#[test]
fn busy_after_submitting_text_starts_a_reply_before_its_hook_or_record() {
    let start = seat_clock::now() / 1_000 - 600;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let id = "busy-after-input-talk";
    let status = |value: &str| {
        let file = json!({"pid":7, "startedAt":start * 1_000, "sessionId":id, "status":value});
        // Different lengths force a fresh read even on a coarse file clock.
        let padding = if value == "idle" { " " } else { "" };
        std::fs::write(sessions.join("7.json"), format!("{file}{padding}")).unwrap();
    };
    let mut b = Bench::with_table(Table(HashMap::from([(7, start)]), Some(folder.path().to_owned()), None), no_marks());
    let tab = "busy-after-input";
    b.hookless(tab, "claude", 7);
    b.rows.begins(id, b.now - MINUTE);
    b.rows.ends(id, b.now - 10_000);
    status("idle");
    b.after(0).after(2_000);
    status("busy");
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended), "background activity alone");
    status("idle");
    b.after(500);
    b.terminals[0].entered_at = Some(seat_clock::to_wall(b.now));
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended), "Enter alone");
    status("busy");
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
    assert_eq!(b.seats[tab].turn_started_at, b.terminals[0].entered_at);
    b.after(15_000);
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
    b.rows.begins(id, b.now);
    b.after(READ_EVERY_MS);
    assert_eq!(b.seats[tab].turn_started_at, b.terminals[0].entered_at);
    b.rows.ends(id, b.now);
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended));
    status("idle");
    b.after(500);
    status("busy");
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended), "the same Enter cannot start a second reply");
}

#[test]
fn idle_seen_before_the_closing_row_is_checked_again_even_if_the_file_never_changes() {
    let start = seat_clock::now() / 1_000 - 600;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let status = json!({"pid":7, "startedAt":start * 1_000, "sessionId":"early-idle-talk", "status":"idle"});
    std::fs::write(sessions.join("7.json"), status.to_string()).unwrap();
    let mut b = Bench::with_table(Table(HashMap::from([(7, start)]), Some(folder.path().to_owned()), None), no_marks());
    b.hookless("early-idle", "claude", 7);
    b.rows.begins("early-idle-talk", b.now - MINUTE);
    b.after(0);
    b.rows.add("early-idle-talk", b.now + 2_000, json!({
        "type":"system", "subtype":"turn_duration", "pendingBackgroundAgentCount":1
    }));
    b.after(2_000).after(2_999);
    assert_eq!(b.seats["early-idle"].work.count, Some(1));
    b.after(1_001);
    assert_eq!(b.kind("early-idle"), Some(SeatKind::Ended));
    assert_eq!(b.seats["early-idle"].work, SeatWork::none());
}

#[test]
fn only_the_reply_already_in_a_partial_record_waits_for_a_closing_row() {
    let start = seat_clock::now() / 1_000 - 600;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let id = "partial-tail-talk";
    let status = json!({"pid":7, "startedAt":start * 1_000, "sessionId":id, "status":"busy"});
    std::fs::write(sessions.join("7.json"), status.to_string()).unwrap();
    let mut b = Bench::with_table(Table(HashMap::from([(7, start)]), Some(folder.path().to_owned()), None), no_marks());
    b.hookless("partial-tail", "claude", 7);
    b.rows.partial.set(true);
    b.rows.begins(id, b.now - MINUTE);
    b.after(0);
    let text = |name: &str| json!({"type":"assistant","message":{"id":name,
        "stop_reason":"end_turn","content":[{"type":"text","text":"x"}]}});
    b.rows.add(id, b.now, text("first"));
    b.after(READ_EVERY_MS).after(5_000);
    assert_eq!(b.kind("partial-tail"), Some(SeatKind::Working));
    b.rows.add(id, b.now, json!({"type":"system","subtype":"turn_duration"}));
    b.after(READ_EVERY_MS);
    b.rows.begins(id, b.now);
    b.after(READ_EVERY_MS);
    b.rows.add(id, b.now, text("next"));
    b.after(READ_EVERY_MS).after(1_999);
    assert_eq!(b.kind("partial-tail"), Some(SeatKind::Working));
    b.after(1);
    assert_eq!(b.kind("partial-tail"), Some(SeatKind::Ended));
}

#[test]
fn a_wake_reads_all_records_before_reporting_even_if_little_awake_time_passed() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start)], no_marks());
    for (tab, pid) in [("wake-one", 7), ("wake-two", 8)] {
        b.tab(tab);
        b.terminal(tab, Some((pid, start)));
        b.rows.begins(&format!("{tab}-talk"), b.now - MINUTE);
    }
    b.after(0);
    b.worker.wall_ahead -= (8 * HOUR) as i64;
    for tab in ["wake-one", "wake-two"] {
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        b.rows.ends(&format!("{tab}-talk"), b.now);
    }
    b.after(100);
    for tab in ["wake-one", "wake-two"] {
        assert_eq!(b.kind(tab), Some(SeatKind::Ended));
    }
}

#[test]
fn a_wake_retries_a_missing_first_record_without_holding_other_replies() {
    let start = seat_clock::now() / 1_000 - 600;
    for recover in [true, false] {
        let mut b = Bench::new(&[(7, start), (8, start)], no_marks());
        let ready = format!("ready-{recover}");
        let missing = format!("missing-{recover}");
        let ready_id = format!("{ready}-talk");
        let missing_id = format!("{missing}-talk");
        for (tab, pid) in [(&ready, 7), (&missing, 8)] {
            b.tab(tab);
            b.terminal(tab, Some((pid, start)));
        }
        b.rows.begins(&ready_id, b.now - MINUTE);
        b.after(0);
        let previous = b.seats[&missing].clone();
        b.worker.wall_ahead -= (8 * HOUR) as i64;
        b.rows.ends(&ready_id, b.now);
        b.after(100);
        assert_eq!(b.kind(&ready), Some(SeatKind::Ended));
        assert!(b.seats[&ready].unread && b.seats[&ready].review);
        assert_eq!(b.seats[&missing], previous);
        if recover {
            b.rows.begins(&missing_id, b.now - MINUTE);
            b.after(1_000);
            assert_eq!(b.kind(&missing), Some(SeatKind::Working));
        } else {
            b.after(9_999);
            assert_eq!(b.seats[&missing], previous);
            b.after(1).after(MINUTE);
            assert_eq!(b.seats[&missing], previous, "no unread dot for an unreadable record");
            b.rows.begins(&missing_id, b.now - MINUTE);
            // The third failed lookup backed off to four seconds.
            b.after(4 * READ_EVERY_MS);
            assert_eq!(b.kind(&missing), Some(SeatKind::Working));
        }
        assert_eq!(b.kind(&ready), Some(SeatKind::Ended));
        assert!(b.seats[&ready].unread);
    }
}

#[test]
fn a_record_lost_during_sleep_does_not_hide_a_question_in_another_tab() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start), (9, start)], no_marks());
    for (tab, pid) in [("wake-ask", 7), ("wake-parent", 8), ("wake-lost", 9)] {
        b.tab(tab);
        b.terminal(tab, Some((pid, start)));
        b.rows.begins(&format!("{tab}-talk"), b.now - MINUTE);
    }
    b.tabs[2].parent_tab_id = Some("tab-wake-parent".into());
    b.after(0);
    let lost = b.rows.lines.borrow_mut().remove("wake-lost-talk").unwrap();
    b.worker.wall_ahead -= (8 * HOUR) as i64;
    b.rows.ends("wake-parent-talk", b.now);
    b.after(100);
    for tab in ["wake-ask", "wake-lost"] {
        let ask = SeatHook { event: "PermissionRequest".into(), ..SeatHook::default() };
        b.worker.hub.send(tab, None, SeatEvent::Hook(ask));
    }
    b.after(2_000);
    assert_eq!(b.kind("wake-ask"), Some(SeatKind::NeedsAnswer));
    assert_eq!(b.kind("wake-lost"), Some(SeatKind::Working));
    let parent = &b.seats["wake-parent"];
    assert_eq!((parent.kind, parent.child_tabs, parent.review), (SeatKind::Ended, 1, false));

    b.rows.lines.borrow_mut().insert("wake-lost-talk".into(), lost);
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("wake-lost"), Some(SeatKind::NeedsAnswer));
}

#[test]
fn a_conversation_without_a_record_yet_shows_its_first_message_at_once_after_waking() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    b.tab("wake-unsent");
    b.terminal("wake-unsent", Some((7, start)));
    b.after(0).after(1_000).after(2_000);
    b.worker.wall_ahead -= (8 * HOUR) as i64;
    b.after(100);
    assert!(b.worker.waking.is_empty());
    let sent = SeatHook { event: "UserPromptSubmit".into(), ..SeatHook::default() };
    b.worker.hub.send("wake-unsent", None, SeatEvent::Hook(sent));
    b.after(100);
    assert_eq!(b.kind("wake-unsent"), Some(SeatKind::Working));
}

#[test]
fn a_wake_waits_for_the_record_that_can_answer_a_childs_approval() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "wake-child";
    b.hookless(tab, "codex", 7);
    b.rows.add("wake-child-talk", b.now - MINUTE, json!({"type":"event_msg","payload":{"type":"task_started"}}));
    b.after(0);
    let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some("helper".into()), ..SeatHook::default() };
    b.worker.hub.send(tab, None, SeatEvent::Hook(ask));
    b.worker.wall_ahead -= (8 * HOUR) as i64;
    b.after(2_000);
    assert_eq!(b.kind(tab), Some(SeatKind::Working), "no new alert before reading the answer");
    let answer = ChildNews { ended: false, answered_at: Some(seat_clock::to_wall(b.now) as i64) };
    b.rows.news.borrow_mut().insert("helper".into(), answer);
    b.after(1_000);
    assert!(b.worker.waking.is_empty());
    assert_eq!(b.kind(tab), Some(SeatKind::Working));
}

#[test]
fn a_record_found_on_wake_does_not_wait_out_the_old_search_delay() {
    let mut b = Bench::new(&[], no_marks());
    b.tab("wake-search");
    b.after(0).after(1_000).after(2_000);
    b.rows.begins("wake-search-talk", b.now - MINUTE);
    b.worker.wall_ahead -= (8 * HOUR) as i64;
    b.after(100);
    assert_eq!(b.kind("wake-search"), Some(SeatKind::Cut));
}

#[test]
fn a_closing_row_written_just_before_the_cli_exits_prevents_a_false_cut() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start), (9, start)], no_marks());
    for (tab, pid) in [("exit-ended", 7), ("exit-unfinished", 8), ("exit-user", 9)] {
        b.tab(tab);
        b.terminal(tab, Some((pid, start)));
        b.rows.begins(&format!("{tab}-talk"), b.now - MINUTE);
    }
    b.after(0);
    b.rows.ends("exit-ended-talk", b.now);
    b.rows.add("exit-user-talk", b.now, json!({"type":"user","message":{"content":"<command-name>/exit</command-name>"}}));
    b.terminals.clear();
    b.after(500);
    assert_eq!(b.kind("exit-ended"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("exit-user"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("exit-unfinished"), Some(SeatKind::Cut));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("exit-ended"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("exit-user"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("exit-unfinished"), Some(SeatKind::Cut));
}

#[test]
fn an_exit_from_the_prompt_survives_a_worker_restart_without_an_exit_row() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let saved = || SeatMarks::open(Some(path.clone()), 1);
    let tab = "prompt-exit";
    let talk = "prompt-exit-talk";
    let scene: Vec<Value> = include_str!("../../../tests/fixtures/seat_scenes/M35_exit_from_input.jsonl")
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let base = seat_clock::to_wall(seat_clock::now()) - 30_000;
    let replay = |b: &mut Bench| {
        b.tab(tab);
        for line in scene.iter().filter(|line| line["src"] == "record") {
            b.rows.add(talk, base + line["t"].as_u64().unwrap(), line["row"].clone());
        }
    };
    let start = base / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], saved());
    replay(&mut b);
    b.terminal(tab, Some((7, start)));
    b.after(0);
    assert_eq!(b.kind(tab), Some(SeatKind::Background));
    let exit = scene.iter().find(|line| line["event"] == "SessionEnd").unwrap();
    let hook = SeatHook {
        event: "SessionEnd".into(),
        reason: Some(exit["reason"].as_str().unwrap().into()),
        ..SeatHook::default()
    };
    b.worker.hub.send(tab, None, SeatEvent::Hook(hook.clone()));
    b.terminals.clear();
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::Stopped));
    assert!(saved().process(talk).unwrap().leaving, "saved before the first periodic process update");

    let next = (base + 31_000) / 1_000;
    let mut back = Bench::new(&[(8, next)], saved());
    replay(&mut back);
    back.after(0);
    let seat = &back.seats[tab];
    assert_eq!((seat.kind, seat.needs_you, seat.work.count), (SeatKind::Stopped, false, Some(0)));
    back.terminal(tab, Some((8, next)));
    back.after(2_000);
    assert_eq!(back.kind(tab), Some(SeatKind::Ended));
    assert!(!saved().process(talk).unwrap().leaving, "a new CLI has its own exit");
    back.rows.begins(talk, seat_clock::to_wall(back.now));
    back.after(READ_EVERY_MS);
    back.terminals.clear();
    back.after(500);
    assert_eq!(back.kind(tab), Some(SeatKind::Cut));

    let mut late = Bench::new(&[], no_marks());
    replay(&mut late);
    late.after(0);
    assert_eq!(late.kind(tab), Some(SeatKind::Cut), "the record alone still has a command running");
    late.worker.hub.send(tab, None, SeatEvent::Hook(hook));
    late.after(500);
    assert_eq!(late.kind(tab), Some(SeatKind::Stopped));
}

#[test]
fn a_prompt_exit_mark_lasts_until_the_next_reply_even_across_periodic_saves() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("seat-marks.json");
    let saved = || SeatMarks::open(Some(path.clone()), 1);
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], saved());
    let tab = "exit-mark";
    let talk = "exit-mark-talk";
    b.tab(tab);
    b.terminal(tab, Some((7, start)));
    b.rows.begins(talk, b.now - MINUTE);
    b.rows.ends(talk, b.now - MINUTE + 1);
    b.after(0);
    let exit = SeatHook { event: "SessionEnd".into(), reason: Some("prompt_input_exit".into()), ..SeatHook::default() };
    b.worker.hub.send(tab, None, SeatEvent::Hook(exit));
    b.after(500).after(NOTE_PROCESSES_EVERY_MS);
    assert!(saved().process(talk).unwrap().leaving);
    b.rows.begins(talk, b.now);
    b.after(READ_EVERY_MS);
    assert!(!saved().process(talk).unwrap().leaving);

    let mut later = Bench::new(&[], no_marks());
    later.tab("exit-offline");
    let id = "exit-offline-talk";
    let began = later.now - MINUTE;
    let previous = seen_process(&CliProcess { id: "old".into(), started_at: 1 }, began, true, Some(true));
    later.worker.marks.saw(id, previous);
    later.rows.begins(id, began + 1_000);
    later.after(0);
    assert_eq!(later.kind("exit-offline"), Some(SeatKind::Cut), "the reply began after the user exited");
}

#[test]
fn final_rows_cannot_bring_back_a_wakeup_from_an_earlier_process() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start), (9, start)], no_marks());
    let tabs = [("old-wakeup", 7, 20 * MINUTE), ("live-wakeup", 8, 5 * MINUTE), ("replayed-wakeup", 9, 20 * MINUTE)];
    for (tab, pid, ago) in tabs {
        let talk = format!("{tab}-talk");
        b.tab(tab);
        b.terminal(tab, Some((pid, start)));
        let made = b.now - ago;
        b.rows.begins(&talk, made - 2);
        b.rows.add(&talk, made - 1, json!({"type":"assistant","message":{"id":"a","stop_reason":"tool_use",
            "content":[{"type":"tool_use","id":"t","name":"ScheduleWakeup","input":{}}]}}));
        b.rows.add(&talk, made, json!({"type":"user","toolUseResult":{"scheduledFor": b.now + 20 * MINUTE},
            "message":{"content":[{"type":"tool_result","tool_use_id":"t"}]}}));
        b.rows.ends(&talk, made + 1);
    }
    // One CLI already has a new reply by the time the worker reads its record.
    b.rows.begins("replayed-wakeup-talk", b.now - MINUTE);
    b.after(0);
    for tab in ["old-wakeup", "live-wakeup"] {
        b.rows.begins(&format!("{tab}-talk"), b.now);
    }
    b.after(READ_EVERY_MS);
    for (tab, _, _) in tabs {
        assert_eq!(b.kind(tab), Some(SeatKind::Working));
        b.rows.ends(&format!("{tab}-talk"), b.now);
    }
    b.terminals.clear();
    b.after(500);
    assert_eq!(b.kind("old-wakeup"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("replayed-wakeup"), Some(SeatKind::Stopped));
    assert_eq!(b.kind("live-wakeup"), Some(SeatKind::Cut), "the current CLI still had work planned");
}

#[test]
fn an_old_cut_follows_the_list_of_interrupted_conversations_once_it_is_made() {
    let newest = 10 * OLD_CUT_MS;
    let old = newest - OLD_CUT_MS;
    assert!(is_old_cut(old, newest, None));
    assert!(!is_old_cut(old + 1, newest, None));
    assert!(!is_old_cut(old, newest, Some(true)), "carried over from the last start");
    assert!(is_old_cut(old + 1, newest, Some(false)), "left out of the list");
}

#[test]
fn a_dormant_cut_is_kept_until_done_but_one_exactly_three_hours_older_is_hidden() {
    let mut b = Bench::new(&[], no_marks());
    let last = b.now - MINUTE;
    for (tab, at) in [("sleeping", last), ("cut-boundary", last - 3 * HOUR)] {
        b.tab(tab).dormant = true;
        b.rows.begins(&format!("{tab}-talk"), at);
    }
    b.after(0);
    assert_eq!(b.kind("sleeping"), Some(SeatKind::Cut));
    let cut = &b.seats["sleeping"];
    assert!(!cut.dormant && cut.needs_you);
    assert_eq!(cut.since, Some(last));
    let old = &b.seats["cut-boundary"];
    assert_eq!((old.kind, old.review, old.unread), (SeatKind::Ended, false, false));
    b.after(24 * HOUR);
    assert_eq!(b.kind("sleeping"), Some(SeatKind::Cut));
    seat_inputs().set_done("sleeping-talk", Some(seat_clock::to_wall(b.now)));
    b.after(500);
    let done = &b.seats["sleeping"];
    assert!(done.done_marked && !done.needs_you && !done.review);
    assert_eq!(done.kind, SeatKind::Ended);
}

#[test]
fn only_the_reply_that_gives_up_on_retries_fails() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start), (8, start)], no_marks());
    for (tab, pid) in [("retry", 7), ("gave-up", 8)] {
        b.tab(tab);
        b.terminal(tab, Some((pid, start)));
        b.rows.begins(&format!("{tab}-talk"), b.now - MINUTE);
    }
    b.after(0);
    for _ in 0..13 {
        for tab in ["retry", "gave-up"] {
            let notice = SeatHook {
                event: "Notification".into(),
                notification_type: Some("agent_needs_input".into()),
                ..SeatHook::default()
            };
            b.worker.hub.send(tab, None, SeatEvent::Hook(notice));
            b.rows.add(&format!("{tab}-talk"), b.now, json!({"type":"system","subtype":"api_error"}));
        }
        b.after(MINUTE);
        for tab in ["retry", "gave-up"] {
            assert_eq!(b.kind(tab), Some(SeatKind::Working));
        }
    }
    b.rows.add("gave-up-talk", b.now, json!({"type":"assistant","isApiErrorMessage":true,
        "message":{"stop_reason":"stop_sequence"}}));
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind("gave-up"), Some(SeatKind::Error));
    assert_eq!(b.kind("retry"), Some(SeatKind::Working));
}

#[test]
fn only_a_new_stall_reports_its_signal_and_a_known_status_name() {
    use super::super::seat_event::SeatCli;

    let mut talk = Talk::default();
    let mut facts = SeatFacts::new(SeatCli::Claude);
    let mut check = |now: u64, facts: &SeatFacts| talk.new_stall(&derive_seat(facts, now), facts, now);
    let record = SeatEvent::Record;
    let status = |name: &str| SeatEvent::StatusFile { status: name.into(), waiting_for: None, process: None };
    facts.apply(0, record(json!({"type":"system","subtype":"turn_duration"})));
    facts.apply(1, status("idle"));
    facts.apply(2, record(json!({"type":"system","subtype":"scheduled_task_fire"})));
    assert_eq!(check(120_001, &facts), None);
    assert_eq!(check(120_002, &facts), Some(("schedule_pending", "idle")));
    facts.apply(120_003, record(json!({"type":"system","subtype":"scheduled_task_fire"})));
    assert_eq!(check(121_000, &facts), None);
    facts.apply(121_001, record(json!({"type":"api-request","querySource":"repl_main_thread"})));
    assert_eq!(check(121_002, &facts), None);
    facts.apply(121_003, record(json!({"type":"user","toolUseResult":{"backgroundTaskId":"job"},
        "message":{"content":[{"type":"tool_result","tool_use_id":"one"}]}})));
    facts.apply(121_004, record(json!({"type":"system","subtype":"turn_duration"})));
    let notice = json!({"type":"queue-operation","operation":"enqueue",
        "content":"<task-notification><task-id>job</task-id><status>completed</status></task-notification>"});
    facts.apply(122_000, record(notice.clone()));
    facts.apply(123_000, record(json!({"type":"queue-operation","operation":"dequeue"})));
    facts.apply(124_000, record(notice));
    facts.apply(125_000, status("busy"));
    assert_eq!(check(153_999, &facts), None);
    assert_eq!(check(154_000, &facts), Some(("result_returned", "busy")));
    assert_eq!(check(155_000, &facts), None);

    let mut other = SeatFacts::new(SeatCli::Claude);
    other.apply(0, record(json!({"type":"assistant","isApiErrorMessage":true,"message":{"stop_reason":"stop_sequence"}})));
    assert_eq!(check(1, &other), None);
    other.apply(2, record(json!({"type":"api-request","querySource":"repl_main_thread"})));
    other.apply(3, record(json!({"type":"system","subtype":"turn_duration"})));
    other.apply(4, record(json!({"type":"queue-operation","operation":"enqueue"})));
    other.apply(5, status("unrecognized value"));
    assert_eq!(check(120_004, &other), Some(("result_pending", "unknown")));
}

#[test]
fn the_last_text_needs_no_further_confirmation_once_its_cli_has_gone() {
    let mut b = Bench::new(&[], no_marks());
    b.tab("before-duration");
    b.rows.begins("before-duration-talk", b.now - MINUTE);
    b.rows.add("before-duration-talk", b.now - 100, json!({"type":"assistant","message":{
        "id":"done","stop_reason":"end_turn","content":[{"type":"text","text":"x"}]}}));
    b.after(0);
    assert_ne!(b.kind("before-duration"), Some(SeatKind::Cut));
    assert!(b.seats.contains_key("before-duration"));
}

#[test]
fn a_codex_child_reaching_its_limit_does_not_answer_the_others() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(7, start)], no_marks());
    let tab = "child-at-limit";
    let talk = "child-at-limit-talk";
    b.hookless(tab, "codex", 7);
    b.rows.add(talk, b.now - MINUTE, json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}));
    b.rows.add(talk, b.now - 4_000, json!({"type":"response_item","payload":{
        "type":"function_call","name":"request_user_input","call_id":"question"}}));
    b.after(0);
    for id in ["limited", "other"] {
        let ask = SeatHook { event: "PermissionRequest".into(), agent_id: Some(id.into()), ..SeatHook::default() };
        b.worker.hub.send(tab, None, SeatEvent::Hook(ask));
    }
    b.after(2_000);
    assert_eq!(b.seats[tab].ask.as_ref().unwrap().count, 3);
    // Both a failure and a limit end the child's turn in its own record.
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("child.jsonl");
    let at = chrono::DateTime::from_timestamp_millis(seat_clock::to_wall(b.now) as i64).unwrap();
    let row = json!({"type":"event_msg","timestamp":at.to_rfc3339(),"payload":{
        "type":"task_complete","error":{"codex_error_info":"usage_limit_exceeded"}}});
    std::fs::write(&path, format!("{row}\n")).unwrap();
    let mut reader = crate::livebrief::seat_reader::CodexChildReader::new("limited".into(), path);
    let news = reader.read(b.now).unwrap().unwrap();
    assert!(news.ended);
    b.rows.news.borrow_mut().insert("limited".into(), ChildNews { ended: news.ended, answered_at: news.answered_at });
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    assert_eq!(b.seats[tab].ask.as_ref().unwrap().count, 2);
}

#[test]
fn what_is_asked_after_the_mark_as_done_still_needs_an_answer() {
    let start = seat_clock::now() / 1_000 - 600;
    for (tab, named) in [("asked-after-done", true), ("trust-after-done", false)] {
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.restore();
        b.hookless(tab, "claude", 9);
        let name = if named { format!("{tab}-talk") } else { tab.to_string() };
        if named {
            b.rows.begins(&name, b.now - MINUTE);
            b.rows.ends(&name, b.now - MINUTE + 1_000);
        } else {
            b.tabs[0].agent_session_id = None;
        }
        let (before, after) = (seat_clock::to_wall(b.now - 10_000), seat_clock::to_wall(b.now + HOUR));
        b.worker.inputs().set_done(&name, Some(before));
        b.after(0).after(READ_EVERY_MS);
        assert!(b.seats[tab].done_marked, "{tab}");
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
        b.after(500);
        let seat = &b.seats[tab];
        assert_eq!((seat.kind, seat.done_marked, seat.needs_you), (SeatKind::NeedsAnswer, false, true), "{tab}");
        // The user saw this one and still says that it is done.
        b.worker.inputs().set_done(&name, Some(after));
        b.after(500);
        let seat = &b.seats[tab];
        assert_eq!((seat.done_marked, seat.needs_you), (true, false), "{tab}");
        b.worker.inputs().set_done(&name, Some(before));
        b.worker.hub.send(tab, None, SeatEvent::Screen { approval: false });
        b.after(500);
        assert!(b.seats[tab].done_marked, "{tab}: only the next reply takes the mark away");
    }
}

#[test]
fn a_late_record_does_not_hide_a_prompt_behind_the_hooks_of_the_cli_before() {
    let start = seat_clock::now() / 1_000;
    let tab = "late-record";
    let talk = "24680000-0000-4000-8000-0000000000b7";
    let command: &[&str] = &["codex.exe", "resume", "24680000-0000-4000-8000-0000000000b7"];
    let mut b = Bench::with_table(Table(HashMap::from([(9, start - 600)]), None, Some(command)), no_marks());
    b.hookless(tab, "codex", 9);
    b.tabs[0].agent_session_id = Some(talk.into());
    b.after(0).after(READ_EVERY_MS);
    let key = b.worker.hub.shown(tab).unwrap();
    let hook = SeatHook { event: "SessionStart".into(), ..SeatHook::default() };
    b.worker.hub.with(&key, |facts| facts.apply((start - 500) * 1_000, SeatEvent::Hook(hook)));
    b.worker.watch.processes_mut().0.insert(9, start);
    b.after(2_500);
    assert_eq!(b.worker.hub.shown(tab).as_ref(), Some(&key));
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    // Its record is found only now.
    b.rows.add(talk, b.now - HOUR, json!({"type":"event_msg","payload":{"type":"task_started"}}));
    b.rows.add(talk, b.now - HOUR + 1_000, json!({"type":"event_msg","payload":{"type":"task_complete"}}));
    b.after(10_000).after(READ_EVERY_MS);
    assert_eq!(b.worker.has_record(&key), Some(true));
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
}

impl Bench {
    /// The terminals the windows were asked to read since the last call.
    fn asked(&mut self) -> Vec<String> {
        self.worker.take_screens().into_iter().map(|screen| screen.session_id).collect()
    }

    fn writes(&mut self, terminal: usize) {
        let output = &mut self.terminals[terminal].output;
        *output = Some(output.unwrap_or(0) + 1);
    }

    /// A row of Codex that is `ago` old.
    fn codex(&self, talk: &str, kind: &str, ago: u64) {
        self.rows.add(talk, self.now - ago, json!({"type":"event_msg","payload":{"type":kind}}));
    }

    fn hook(&mut self, tab: &str, event: &str) {
        let hook = SeatHook { event: event.into(), ..SeatHook::default() };
        self.worker.hub.send(tab, None, SeatEvent::Hook(hook));
    }

    /// A window that does not draw the terminal answers.
    fn hidden_screen(&mut self, tab: &str, prompt: Option<SeatAskKind>) -> &mut Self {
        self.worker.hub.screen_read(tab, prompt, false, prompt.is_none());
        self.after(500)
    }
}

const APPROVAL: Option<SeatAskKind> = Some(SeatAskKind::Approval);

#[test]
fn a_terminal_nobody_looks_at_is_read_whenever_it_wrote_something() {
    let start = seat_clock::now() / 1_000 - 600;
    for (kind, named) in [("claude", true), ("claude", false), ("codex", true), ("codex", false), ("grok", true), ("grok", false)] {
        let tab = format!("hidden-{kind}-{named}");
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(&tab, kind, 9);
        if !named {
            b.tabs[0].agent_session_id = None;
        }
        b.terminals[0].screen_visible = false;
        b.after(0);
        assert_eq!(b.asked(), [tab.clone()]);
        b.hidden_screen(&tab, None).after(MINUTE);
        assert!(b.asked().is_empty(), "{tab}: nothing was written");
        assert_ne!(b.kind(&tab), Some(SeatKind::NeedsAnswer));
        b.writes(0);
        b.after(500);
        assert_eq!(b.asked(), [tab.clone()]);
        b.hidden_screen(&tab, APPROVAL);
        assert_eq!(b.kind(&tab), Some(SeatKind::NeedsAnswer), "{tab}");
        b.writes(0);
        b.after(500);
        assert!(b.asked().is_empty(), "{tab}: it was read a second ago");
        b.after(1_000);
        assert_eq!(b.asked(), [tab.clone()]);
        let since = b.seats[&tab].since;
        b.hidden_screen(&tab, APPROVAL);
        assert_eq!((b.kind(&tab), b.seats[&tab].since), (Some(SeatKind::NeedsAnswer), since), "{tab}: still the same one");
        b.hidden_screen(&tab, None);
        assert_ne!(b.kind(&tab), Some(SeatKind::NeedsAnswer), "{tab}");
    }
}

#[test]
fn a_screen_nobody_answers_for_is_asked_for_less_and_less() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.hookless("no-window", "codex", 9);
    b.after(0);
    assert_eq!(b.asked().len(), 1);
    let mut waits = Vec::new();
    let mut last = b.now;
    while waits.len() < 5 {
        b.after(500);
        if !b.asked().is_empty() {
            waits.push(b.now - last);
            last = b.now;
        }
    }
    assert_eq!(waits, [2_000, 4_000, 8_000, 16_000, 16_000]);
    // One that writes may have begun to ask.
    b.writes(0);
    b.after(4_000);
    assert_eq!(b.asked().len(), 1);
    b.worker.hub.screen_read("no-window", None, false, false);
    b.writes(0);
    b.after(2_000);
    assert_eq!(b.asked().len(), 1);
}

#[test]
fn a_terminal_is_read_as_soon_as_it_has_written_anything() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.hookless("silent", "claude", 9);
    b.terminals[0].output = None;
    b.after(0).after(MINUTE);
    assert!(b.asked().is_empty());
    b.writes(0);
    b.after(500);
    assert_eq!(b.asked(), ["silent"]);
}

#[test]
fn a_window_that_draws_the_terminal_is_asked_only_after_the_values_were_made_anew() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    let tab = "drawn";
    b.hookless(tab, "codex", 9);
    b.rows.add("drawn-talk", b.now - MINUTE, json!({"type":"event_msg","payload":{"type":"task_started"}}));
    b.after(0);
    assert_eq!(b.asked(), [tab]);
    b.worker.hub.screen_read(tab, None, true, true);
    b.writes(0);
    b.after(MINUTE);
    assert!(b.asked().is_empty());

    // It tells by itself what it asks. Reading the whole record again loses that.
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    b.rows.restarted.set(true);
    b.after(READ_EVERY_MS);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "nobody has looked yet");
    assert_eq!(b.asked(), [tab]);
    b.worker.hub.screen_read(tab, APPROVAL, true, false);
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));

    // Another CLI may show the same words, and the window does not tell them twice.
    b.worker.watch.processes_mut().0.insert(9, b.now / 1_000);
    b.after(2_500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "nobody has looked yet");
    assert_eq!(b.asked(), [tab]);
    b.worker.hub.screen_read(tab, APPROVAL, true, false);
    b.after(500);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));

    // The user looks elsewhere: from now on nobody tells.
    b.terminals[0].screen_visible = false;
    b.writes(0);
    b.after(2_000);
    assert_eq!(b.asked(), [tab]);
}

#[test]
fn a_screen_is_not_read_where_something_else_tells_what_is_asked() {
    let start = seat_clock::now() / 1_000 - 600;
    let hook = |event: &str| SeatEvent::Hook(SeatHook { event: event.into(), ..SeatHook::default() });
    let idle = SeatEvent::StatusFile { status: "idle".into(), waiting_for: None, process: None };
    for (tab, kind, told) in [
        ("told-by-hook", "claude", Some(hook("UserPromptSubmit"))),
        ("told-by-file", "claude", Some(idle)),
        ("told-by-codex", "codex", Some(hook("UserPromptSubmit"))),
        ("told-by-nobody-here", "gemini", None),
    ] {
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(tab, kind, 9);
        b.terminals[0].screen_visible = false;
        b.after(0);
        if let Some(event) = told {
            b.worker.hub.send(tab, None, event);
        }
        if kind == "codex" {
            b.codex(&format!("{tab}-talk"), "task_started", MINUTE);
        }
        b.after(READ_EVERY_MS);
        b.asked();
        b.writes(0);
        b.after(MINUTE);
        assert!(b.asked().is_empty(), "{tab}");
    }
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.hookless("no-cli", "claude", 9);
    b.after(0);
    b.asked();
    b.end(9);
    b.after(2_500);
    b.asked();
    assert!(b.worker.take_cli_ended() && !b.worker.take_cli_ended(), "the monitor is told once");
    b.writes(0);
    b.after(MINUTE);
    assert!(b.asked().is_empty(), "its CLI ended");
}

#[test]
fn an_approval_answered_from_elsewhere_ends_in_a_hidden_terminal_while_its_command_runs() {
    let start = seat_clock::now() / 1_000 - 600;
    for (tab, kind) in [("answered-codex", "codex"), ("answered-claude", "claude")] {
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(tab, kind, 9);
        b.terminals[0].screen_visible = false;
        if kind == "codex" {
            b.codex(&format!("{tab}-talk"), "task_started", MINUTE);
        } else {
            b.rows.begins(&format!("{tab}-talk"), b.now - MINUTE);
        }
        b.after(0);
        b.hook(tab, "UserPromptSubmit");
        b.after(500);
        b.asked();
        b.writes(0);
        b.after(READ_SCREEN_EVERY_MS);
        assert!(b.asked().is_empty(), "{tab}: a hook would tell");
        b.hook(tab, "PermissionRequest");
        b.after(500);
        assert_eq!(b.asked(), [tab]);
        b.hidden_screen(tab, None);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{tab}: its text comes any moment");
        if kind == "claude" {
            b.after(READ_SCREEN_EVERY_MS);
        }
        b.writes(0);
        b.after(500);
        assert_eq!(b.asked(), [tab]);
        b.hidden_screen(tab, APPROVAL);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{tab}");
        b.writes(0);
        b.after(READ_SCREEN_EVERY_MS);
        assert_eq!(b.asked(), [tab]);
        b.hidden_screen(tab, None);
        assert_eq!(b.kind(tab), Some(SeatKind::Working), "{tab}");
    }
}

#[test]
fn the_question_about_a_plan_is_found_in_a_hidden_terminal_with_hooks() {
    let start = seat_clock::now() / 1_000 - 600;
    let tab = "plan";
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.hookless(tab, "codex", 9);
    b.terminals[0].screen_visible = false;
    b.codex("plan-talk", "task_started", MINUTE);
    b.after(0);
    b.hook(tab, "UserPromptSubmit");
    b.after(500);
    b.asked();
    b.codex("plan-talk", "task_complete", 10_000);
    b.after(READ_EVERY_MS);
    assert_eq!((b.kind(tab), b.asked()), (Some(SeatKind::Ended), vec![tab.to_string()]));
    b.hidden_screen(tab, APPROVAL);
    assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
    b.writes(0);
    b.after(READ_SCREEN_EVERY_MS);
    assert_eq!(b.asked(), [tab]);
    b.hidden_screen(tab, None);
    assert_eq!(b.kind(tab), Some(SeatKind::Ended));
}

#[test]
fn a_tab_goes_on_asking_until_a_window_has_read_its_screen_again() {
    let start = seat_clock::now() / 1_000 - 600;
    for answer in [Some(APPROVAL), Some(None), None] {
        let tab = "read-again";
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(tab, "codex", 9);
        b.tab("its-parent");
        b.tabs[0].parent_tab_id = Some("tab-its-parent".into());
        b.codex("read-again-talk", "task_started", MINUTE);
        b.after(0);
        b.hidden_screen(tab, APPROVAL);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer));
        // Its record is another file now, with the same reply in it.
        b.codex("read-again-talk", "task_started", MINUTE);
        b.rows.restarted.set(true);
        b.after(READ_EVERY_MS).after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{answer:?}");
        assert_eq!(b.seats["its-parent"].child_tabs, 1);
        match answer {
            Some(prompt) => b.hidden_screen(tab, prompt),
            None => b.after(WAIT_SCREEN_MS),
        };
        let expected = if answer == Some(APPROVAL) { SeatKind::NeedsAnswer } else { SeatKind::Working };
        assert_eq!(b.kind(tab), Some(expected), "{answer:?}");
    }
}

#[test]
fn a_prompt_ends_with_the_tab_that_showed_it() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start), (10, start)], no_marks());
    b.hookless("shows-it", "codex", 9);
    b.hookless("same-talk", "codex", 10);
    b.tabs[1].agent_session_id = b.tabs[0].agent_session_id.clone();
    b.after(0);
    b.hidden_screen("shows-it", APPROVAL).hidden_screen("same-talk", None);
    assert_eq!(b.kind("same-talk"), Some(SeatKind::NeedsAnswer));
    b.after(MINUTE);
    b.asked();
    b.after(READ_SCREEN_EVERY_MS);
    assert!(b.asked().is_empty(), "the other tab asks");
    b.tabs.remove(0);
    b.terminals.remove(0);
    b.after(READ_SCREEN_EVERY_MS);
    assert_eq!(b.asked(), ["same-talk"]);
    b.hidden_screen("same-talk", None);
    assert_ne!(b.kind("same-talk"), Some(SeatKind::NeedsAnswer));
    b.after(MINUTE);
    assert!(b.asked().is_empty(), "there is nothing left to find out");
}

#[test]
fn an_approval_after_the_mark_as_done_is_told_although_a_question_was_open_before() {
    let start = seat_clock::now() / 1_000 - 600;
    let tab = "two-questions";
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.restore();
    b.hookless(tab, "codex", 9);
    b.codex("two-questions-talk", "task_started", MINUTE);
    b.rows.add("two-questions-talk", b.now - MINUTE + 1_000, json!({"type":"response_item","payload":{
        "type":"function_call","name":"request_user_input_async","call_id":"question"}}));
    b.after(0);
    b.worker.inputs().set_done("two-questions-talk", Some(seat_clock::to_wall(b.now - 10_000)));
    b.after(READ_EVERY_MS);
    let seat = &b.seats[tab];
    assert_eq!((seat.kind, seat.done_marked), (SeatKind::NeedsAnswer, true));
    b.worker.hub.send(tab, None, SeatEvent::Screen { approval: true });
    b.after(500);
    let seat = &b.seats[tab];
    assert_eq!((seat.ask.as_ref().unwrap().count, seat.done_marked, seat.needs_you), (2, false, true));
}

#[test]
fn a_screen_without_a_prompt_ends_only_what_a_screen_told() {
    let start = seat_clock::now() / 1_000 - 600;
    let mut b = Bench::new(&[(9, start)], no_marks());
    b.hookless("by-hook", "codex", 9);
    b.after(0);
    let asked = SeatHook { event: "PermissionRequest".into(), ..SeatHook::default() };
    b.worker.hub.send("by-hook", None, SeatEvent::Hook(asked));
    b.after(2_000);
    assert_eq!(b.kind("by-hook"), Some(SeatKind::NeedsAnswer));
    b.hidden_screen("by-hook", None);
    assert_eq!(b.kind("by-hook"), Some(SeatKind::NeedsAnswer));

    // The same conversation in two tabs, and only the first one asks.
    let mut b = Bench::new(&[(9, start), (10, start)], no_marks());
    b.hookless("asks", "codex", 9);
    b.hookless("asks-not", "codex", 10);
    b.tabs[1].agent_session_id = b.tabs[0].agent_session_id.clone();
    b.after(0);
    b.hidden_screen("asks", APPROVAL).hidden_screen("asks-not", None);
    assert_eq!(b.kind("asks"), Some(SeatKind::NeedsAnswer));
    b.hidden_screen("asks", None);
    assert_ne!(b.kind("asks"), Some(SeatKind::NeedsAnswer));
}

#[test]
fn an_approval_that_never_reached_the_screen_ends_once_the_input_box_is_there() {
    let start = seat_clock::now() / 1_000 - 600;
    for drawn in [false, true] {
        let tab = "never-asked";
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(tab, "codex", 9);
        b.terminals[0].screen_visible = drawn;
        b.codex("never-asked-talk", "task_started", MINUTE);
        b.after(0);
        b.hook(tab, "UserPromptSubmit");
        b.worker.hub.screen_read(tab, None, drawn, true);
        b.after(READ_EVERY_MS);
        b.asked();
        let asked = seat_clock::to_wall(seat_clock::now() - 10_000) as i64;
        let hook = SeatHook { event: "PermissionRequest".into(), fired_at: Some(asked), ..SeatHook::default() };
        b.worker.hub.send(tab, None, SeatEvent::Hook(hook));
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{drawn}");
        // Ten seconds after the hook nothing on the screen has asked. It is read again, also without new output.
        assert_eq!(b.asked(), [tab], "{drawn}");
        // What is there instead can be a prompt that nobody here knows.
        b.worker.hub.screen_read(tab, None, drawn, false);
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{drawn}");
        b.after(READ_SCREEN_EVERY_MS);
        assert_eq!(b.asked(), [tab], "{drawn}");
        b.worker.hub.screen_read(tab, None, drawn, true);
        b.after(500);
        assert_eq!(b.kind(tab), Some(SeatKind::Working), "{drawn}");
        b.after(MINUTE);
        assert!(b.asked().is_empty(), "{drawn}");
    }
}

#[test]
fn a_question_ends_with_the_tab_that_showed_it() {
    let start = seat_clock::now() / 1_000 - 600;
    let input = Some(SeatAskKind::Input);
    let mut b = Bench::new(&[(9, start), (10, start)], no_marks());
    b.hookless("asks-this", "claude", 9);
    b.hookless("same-one", "claude", 10);
    b.tabs[1].agent_session_id = b.tabs[0].agent_session_id.clone();
    b.after(0);
    b.hidden_screen("asks-this", input).hidden_screen("same-one", None);
    assert_eq!(b.kind("same-one"), Some(SeatKind::NeedsAnswer));
    b.after(MINUTE);
    b.asked();
    b.after(READ_SCREEN_EVERY_MS);
    assert!(b.asked().is_empty(), "the other tab asks");
    b.tabs.remove(0);
    b.terminals.remove(0);
    b.after(READ_SCREEN_EVERY_MS);
    assert_eq!(b.asked(), ["same-one"]);
    b.hidden_screen("same-one", None);
    assert_ne!(b.kind("same-one"), Some(SeatKind::NeedsAnswer));
    b.after(MINUTE);
    assert!(b.asked().is_empty(), "there is nothing left to find out");
}

#[test]
fn an_answer_given_while_nobody_looked_is_found_out_when_the_conversation_gets_its_name() {
    let start = seat_clock::now() / 1_000 - 600;
    for (tab, kind) in [("trusted-by-phone", "claude"), ("approved-by-phone", "codex")] {
        let mut b = Bench::new(&[(9, start)], no_marks());
        b.hookless(tab, kind, 9);
        b.tabs[0].agent_session_id = None;
        b.terminals[0].screen_visible = false;
        b.after(0);
        b.hidden_screen(tab, APPROVAL);
        assert_eq!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{tab}");
        b.asked();
        // The answer, the reply and its end all come before the name does.
        let talk = format!("{tab}-talk");
        if kind == "codex" {
            b.rows.add(&talk, b.now, json!({"type":"event_msg","payload":{"type":"task_started"}}));
            b.rows.add(&talk, b.now, json!({"type":"event_msg","payload":{"type":"task_complete"}}));
        }
        b.writes(0);
        b.worker.hub.bind(tab, ConversationKey { kind: kind.into(), id: talk, account_id: None });
        b.after(READ_EVERY_MS);
        assert_eq!(b.asked(), [tab], "at once, not two seconds after the last reading");
        b.hidden_screen(tab, None);
        assert_ne!(b.kind(tab), Some(SeatKind::NeedsAnswer), "{tab}");
    }
}
