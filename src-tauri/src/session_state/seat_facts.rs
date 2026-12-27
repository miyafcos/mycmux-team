//! What is known about one conversation, and the one function that turns it into
//! a `Seat`. Nothing here reads a clock, a file or the network.

use super::seat::{Seat, SeatAskKind};
use super::seat_claude::ClaudeFacts;
use super::seat_event::{SeatCli, SeatEvent};
use super::seat_turns::TurnFacts;
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub enum SeatFacts {
    Claude(Box<ClaudeFacts>),
    Turns(Box<TurnFacts>),
}

impl SeatFacts {
    pub fn new(cli: SeatCli) -> Self {
        match cli {
            SeatCli::Claude => Self::Claude(Box::default()),
            SeatCli::Codex | SeatCli::Grok => Self::Turns(Box::new(TurnFacts::new(cli))),
        }
    }

    /// Until the first successful read, live reports also have to be applied
    /// after the older rows. Window marks are supplied again by the worker.
    pub(super) fn pending(&mut self) -> &mut Option<Vec<(u64, SeatEvent)>> {
        match self {
            Self::Claude(facts) => &mut facts.pending,
            Self::Turns(facts) => &mut facts.pending,
        }
    }

    /// `at` is when the report reached this app.
    pub fn apply(&mut self, at: u64, event: SeatEvent) {
        if let Some(pending) = self.pending() {
            match &event {
                SeatEvent::Hook(_) | SeatEvent::Screen { .. } | SeatEvent::ScreenInput
                | SeatEvent::ChildAnswered { .. } | SeatEvent::Child { .. }
                | SeatEvent::StatusFile { .. }
                | SeatEvent::UsageAccountChanged { .. } | SeatEvent::UsageAvailable | SeatEvent::UsageDecreased => {
                    pending.push((at, event.clone()));
                }
                SeatEvent::Process { process: None, .. } => pending.clear(),
                // The CLI was replaced and nobody saw the one before end.
                SeatEvent::Process { process: Some(new), .. } => pending.retain(|(at, told)| {
                    let usage = matches!(
                        told,
                        SeatEvent::UsageAccountChanged { .. } | SeatEvent::UsageAvailable | SeatEvent::UsageDecreased
                    );
                    usage || *at as i64 >= new.started_at
                }),
                _ => {}
            }
        }
        match self {
            Self::Claude(facts) => facts.apply(at as i64, event),
            Self::Turns(facts) => facts.apply(at as i64, event),
        }
    }

    /// Takes over the CLI's process from the conversation the tab showed before.
    pub(super) fn keep_process(&mut self, before: &Self) {
        match (self, before) {
            (Self::Claude(facts), Self::Claude(before)) => facts.keep_process(before),
            (Self::Turns(facts), Self::Turns(before)) => facts.keep_process(before),
            _ => {}
        }
    }

    /// What the terminal asks and since when, as far as only its screen told. The CLI
    /// was `replaced` when the tab's process is another one now.
    pub(super) fn prompt_on_screen(&self, replaced: bool) -> Option<(u64, SeatAskKind)> {
        let (at, kind) = match self {
            Self::Claude(facts) => facts.prompt_on_screen(replaced)?,
            Self::Turns(facts) => (facts.prompt_on_screen()?, SeatAskKind::Approval),
        };
        Some((at.max(0) as u64, kind))
    }

    /// Whether only the screen can tell that the CLI asks something, or that what it
    /// asked has been answered.
    pub(super) fn relies_on_screen(&self) -> bool {
        match self {
            Self::Claude(facts) => facts.relies_on_screen(),
            Self::Turns(facts) => facts.relies_on_screen(),
        }
    }

    /// What the screen asks, as far as these values took it in. `again`: it asks now, which
    /// can be another prompt than the one known.
    pub(super) fn seen_on_screen(&self, again: bool) -> Option<SeatAskKind> {
        match self {
            Self::Claude(facts) => facts.prompt_on_screen(!again).map(|(_, kind)| kind),
            Self::Turns(facts) => facts.seen_on_screen(again).then_some(SeatAskKind::Approval),
        }
    }

    /// Whether the screen is about to ask what a hook told already.
    pub(super) fn awaits_screen(&self, now: u64) -> bool {
        matches!(self, Self::Turns(facts) if facts.awaits_screen(now as i64))
    }

    /// Whether what a hook told should have been on the screen by now.
    pub(super) fn missed_on_screen(&self, now: u64) -> bool {
        matches!(self, Self::Turns(facts) if facts.missed_on_screen(now as i64))
    }

    /// Whether the record has been read from its beginning. Until then work may
    /// be missing from what was counted.
    pub fn set_whole(&mut self, whole: bool) {
        if let Self::Claude(facts) = self {
            facts.whole = whole;
        }
    }

    /// How far the PC's clock is ahead of the times given here. It changes when the
    /// PC slept, and only lifted limits and schedules are compared with it.
    pub fn set_wall_ahead(&mut self, ahead: i64) {
        match self {
            Self::Claude(facts) => facts.wall_ahead = ahead,
            Self::Turns(facts) => facts.wall_ahead = ahead,
        }
    }

    /// Names the reply or the question that the user is told about.
    pub fn attention_id(&self, now: u64) -> Option<String> {
        match self {
            Self::Claude(facts) => facts.attention_id(now as i64),
            Self::Turns(facts) => facts.attention_id(now as i64),
        }
    }

    /// Subagents that wait for an approval, by their id (Codex).
    pub(super) fn asking_children(&self) -> BTreeSet<String> {
        match self {
            Self::Claude(_) => BTreeSet::new(),
            Self::Turns(facts) => facts.asking_children(),
        }
    }

    /// Cleared by the reply that follows, so the mark kept elsewhere must go too.
    pub fn is_marked_done(&self) -> bool {
        match self {
            Self::Claude(facts) => facts.done,
            Self::Turns(facts) => facts.done,
        }
    }
}

pub fn derive_seat(facts: &SeatFacts, now: u64) -> Seat {
    match facts {
        SeatFacts::Claude(facts) => facts.seat(now as i64),
        SeatFacts::Turns(facts) => facts.seat(now as i64),
    }
}

#[cfg(test)]
mod tests {
    use super::super::seat::SeatKind;
    use super::super::seat_event::{CliProcess, SeatHook};
    use super::*;
    use serde_json::json;

    const HOUR: i64 = 3_600_000;

    fn hook(event: &str) -> SeatEvent {
        SeatEvent::Hook(SeatHook { event: event.into(), background_tasks: Some(Vec::new()), ..SeatHook::default() })
    }

    #[test]
    fn what_the_cli_before_reported_does_not_wait_for_the_record() {
        for cli in [SeatCli::Claude, SeatCli::Codex, SeatCli::Grok] {
            let process = |id: &str, started_at: i64| SeatEvent::Process {
                process: Some(CliProcess { id: id.into(), started_at }),
                last_seen: None,
            };
            let mut facts = SeatFacts::new(cli);
            facts.apply(0, process("one", 1_000));
            *facts.pending() = Some(Vec::new());
            facts.apply(2_000, hook("SessionStart"));
            facts.apply(3_000, SeatEvent::Screen { approval: true });
            facts.apply(4_000, SeatEvent::UsageAvailable);
            facts.apply(12_000, SeatEvent::Screen { approval: true });
            facts.apply(13_000, process("two", 10_000));
            facts.apply(14_000, hook("SessionStart"));
            let kept: Vec<u64> = facts.pending().take().unwrap().into_iter().map(|(at, _)| at).collect();
            assert_eq!(kept, [4_000, 12_000, 14_000], "{cli:?}");
        }
    }

    #[test]
    fn a_start_hours_away_is_told_without_putting_off_the_review() {
        for (cli, start, end) in [
            (SeatCli::Claude, hook("UserPromptSubmit"), hook("Stop")),
            (
                SeatCli::Codex,
                SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_started"}})),
                SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "x"}})),
            ),
        ] {
            let mut facts = SeatFacts::new(cli);
            facts.apply(1_000, start);
            facts.apply(2_000, end);
            facts.apply(2_000, SeatEvent::ResumeAt(Some(5 * HOUR)));
            let far = derive_seat(&facts, 3_000);
            assert_eq!((far.kind, far.scheduled, far.resume_at, far.review), (SeatKind::Ended, true, None, true));
            let near = derive_seat(&facts, 4 * HOUR as u64 + 1);
            assert_eq!((near.scheduled, near.resume_at, near.review), (true, Some(5 * HOUR as u64), false));
            let missed = derive_seat(&facts, 6 * HOUR as u64);
            assert_eq!((missed.scheduled, missed.resume_at, missed.review), (false, None, true));
        }
    }

    #[test]
    fn a_wakeup_and_a_cron_job_are_both_waited_for() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let stop = |at: Option<i64>| {
            SeatEvent::Hook(SeatHook { event: "Stop".into(), background_tasks: Some(Vec::new()), resume_at: Some(at), ..SeatHook::default() })
        };
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(2_000, SeatEvent::ResumeAt(Some(HOUR / 2)));
        facts.apply(2_000, stop(None));
        let seat = derive_seat(&facts, 3_000);
        assert_eq!((seat.resume_at, seat.review), (Some(HOUR as u64 / 2), false), "the CLI lists no job");
        facts.apply(4_000, stop(Some(HOUR / 4)));
        assert_eq!(derive_seat(&facts, 5_000).resume_at, Some(HOUR as u64 / 4), "the job comes first");
        assert_eq!(derive_seat(&facts, HOUR as u64 / 3).resume_at, Some(HOUR as u64 / 2), "the job was missed");
        facts.apply(6_000, SeatEvent::ResumeAt(None));
        let seat = derive_seat(&facts, HOUR as u64 / 3);
        assert_eq!((seat.scheduled, seat.review), (false, true));
    }

    #[test]
    fn a_job_that_runs_once_is_known_from_the_record_until_the_cli_lists_its_jobs() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let resume_at = |facts: &SeatFacts| derive_seat(facts, 10_000).resume_at;
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(2_000, SeatEvent::OnceAt(Some(HOUR / 2)));
        facts.apply(3_000, hook("Stop"));
        assert_eq!(resume_at(&facts), Some(HOUR as u64 / 2), "the end came without a list");
        let listed = SeatHook { event: "Stop".into(), background_tasks: Some(Vec::new()), resume_at: Some(None), ..SeatHook::default() };
        facts.apply(4_000, SeatEvent::Hook(listed));
        assert_eq!(resume_at(&facts), None, "it was deleted");
        facts.apply(5_000, hook("UserPromptSubmit"));
        facts.apply(6_000, hook("Stop"));
        assert_eq!(resume_at(&facts), None, "the next reply cannot restore an entry removed by the list");
        facts.apply(7_000, SeatEvent::OnceAt(None));
        assert_eq!(resume_at(&facts), None);
    }

    #[test]
    fn a_cron_deleted_after_a_stop_is_gone_even_when_the_next_stop_has_no_list() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let first = HOUR / 2;
        let second = HOUR * 3 / 4;
        let action = |id: &str, name: &str, input: serde_json::Value| SeatEvent::Record(json!({
            "type":"assistant","message":{"id":id,"stop_reason":"tool_use",
                "content":[{"type":"tool_use","id":id,"name":name,"input":input}]}
        }));
        let result = |id: &str, value: serde_json::Value, failed: bool| SeatEvent::Record(json!({
            "type":"user","toolUseResult":value,
            "message":{"content":[{"type":"tool_result","tool_use_id":id,"is_error":failed}]}
        }));
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(1_100, action("create", "CronCreate", json!({})));
        facts.apply(1_200, result("create", json!({"id":"one","recurring":false,"nextFireAt":first}), false));
        facts.apply(2_000, SeatEvent::Hook(SeatHook {
            event: "Stop".into(), background_tasks: Some(vec![]), resume_at: Some(Some(first)),
            cron_runs: Some(vec![("one".into(), first), ("two".into(), second)]), ..SeatHook::default()
        }));
        assert_eq!(derive_seat(&facts, 2_100).resume_at, Some(first as u64));
        facts.apply(3_000, hook("UserPromptSubmit"));
        facts.apply(3_100, action("delete", "CronDelete", json!({"id":"one"})));
        facts.apply(3_200, result("delete", json!({"id":"one"}), false));
        facts.apply(3_300, action("refused", "CronDelete", json!({"id":"two"})));
        facts.apply(3_400, result("refused", json!({}), true));
        facts.apply(4_000, hook("Stop"));
        assert_eq!(derive_seat(&facts, 4_100).resume_at, Some(second as u64));
        facts.apply(5_000, hook("UserPromptSubmit"));
        facts.apply(5_100, action("last", "CronDelete", json!({"id":"two"})));
        facts.apply(5_200, result("last", json!({"id":"two"}), false));
        facts.apply(6_000, hook("Stop"));
        let seat = derive_seat(&facts, 6_100);
        assert_eq!((seat.resume_at, seat.scheduled, seat.review), (None, false, true));
    }

    #[test]
    fn a_late_end_of_the_reply_before_does_not_change_what_is_planned() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let stop = |at: i64, next: i64| {
            SeatEvent::Hook(SeatHook {
                event: "Stop".into(),
                fired_at: Some(at),
                background_tasks: Some(Vec::new()),
                resume_at: Some(Some(next)),
                ..SeatHook::default()
            })
        };
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(1_100, SeatEvent::StatusFile { status: "busy".into(), waiting_for: None, process: None });
        facts.apply(9_000, stop(9_000, HOUR / 2));
        facts.apply(9_100, stop(500, HOUR / 4));
        assert_eq!(derive_seat(&facts, 10_000).resume_at, Some(HOUR as u64 / 2));
    }

    #[test]
    fn what_was_due_by_then_is_the_reply_that_begins() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let ahead = 5 * HOUR;
        facts.set_wall_ahead(ahead);
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(2_000, SeatEvent::ResumeAt(Some(ahead + 60_000)));
        facts.apply(2_000, SeatEvent::OnceAt(Some(ahead + 600_000)));
        facts.apply(3_000, hook("Stop"));
        assert_eq!(derive_seat(&facts, 10_000).resume_at, Some((ahead + 60_000) as u64));
        let stamp = chrono::DateTime::from_timestamp_millis(ahead + 60_100).unwrap().to_rfc3339();
        facts.apply(60_100, SeatEvent::Record(json!({
            "type":"user","turnOrigin":"scheduled","timestamp":stamp,"message":{"content":"x"}
        })));
        facts.apply(70_000, hook("Stop"));
        let seat = derive_seat(&facts, 72_000);
        assert_eq!(seat.resume_at, Some((ahead + 600_000) as u64), "the wakeup has begun, the job is still to come");
    }

    #[test]
    fn a_closing_count_cannot_bring_back_a_subagent_that_already_returned() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let closing = |count: u32| SeatEvent::Record(json!({
            "type":"system", "subtype":"turn_duration", "pendingBackgroundAgentCount":count
        }));
        facts.apply(1_000, hook("UserPromptSubmit"));
        for id in ["first", "second"] {
            facts.apply(1_100, SeatEvent::Record(json!({
                "type":"user", "toolUseResult":{"isAsync":true, "agentId":id},
                "message":{"content":[{"type":"tool_result", "tool_use_id":id}]}
            })));
        }
        facts.apply(2_000, closing(2));
        assert_eq!(derive_seat(&facts, 2_000).work.shown, Some(2));
        for (at, id, left) in [(10_000, "first", 1), (40_000, "second", 0)] {
            let notice = format!("<task-notification><task-id>{id}</task-id><status>completed</status></task-notification>");
            facts.apply(at, SeatEvent::Record(json!({"type":"queue-operation", "operation":"enqueue", "content":notice})));
            facts.apply(at + 50, SeatEvent::Record(json!({
                "type":"user", "origin":{"kind":"peer", "handback":true, "senderTaskId":id},
                "message":{"content":"result"}
            })));
            facts.apply(at + 5_000, SeatEvent::Record(json!({
                "type":"assistant", "message":{"stop_reason":"end_turn", "content":"done"}
            })));
            facts.apply(at + 6_000, SeatEvent::Hook(SeatHook { event:"Stop".into(), ..SeatHook::default() }));
            assert_eq!(derive_seat(&facts, at + 6_000).work.shown, Some(left));
            facts.apply(at + 7_000, closing(left + 1));
            assert_eq!(derive_seat(&facts, at + 7_000).work.shown, Some(left));
            facts.apply(at + 8_000, SeatEvent::Record(json!({
                "type":"user", "queueTranscriptOnly":true, "origin":{"kind":"task-notification"},
                "message":{"content":notice}
            })));
            assert_eq!(derive_seat(&facts, at + 8_000).work.shown, Some(left));
        }
    }

    #[test]
    fn only_what_can_lose_its_end_stops_counting_after_six_hours() {
        let count = |kinds: &[&str]| {
            let mut facts = SeatFacts::new(SeatCli::Claude);
            facts.apply(1_000, hook("UserPromptSubmit"));
            facts.apply(2_000, SeatEvent::Hook(SeatHook {
                event: "Stop".into(),
                background_tasks: Some(kinds.iter().map(|kind| kind.to_string()).collect()),
                ..SeatHook::default()
            }));
            derive_seat(&facts, 7 * HOUR as u64).work.count
        };
        assert_eq!(count(&["subagent", "workflow"]), Some(0));
        assert_eq!(count(&["teammate", "cloud session", "subagent"]), Some(2));
    }

    fn status(status: &str, waiting_for: Option<&str>) -> SeatEvent {
        SeatEvent::StatusFile { status: status.into(), waiting_for: waiting_for.map(str::to_string), process: None }
    }

    #[test]
    fn compaction_after_enter_restores_the_previous_reply_and_its_command() {
        let mut facts = ClaudeFacts::default();
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(2_000, SeatEvent::Hook(SeatHook {
            event: "Stop".into(),
            background_tasks: Some(vec!["shell".into()]),
            ..SeatHook::default()
        }));
        facts.apply(2_100, status("shell", None));
        let before = facts.seat(3_000);
        assert_eq!((before.kind, before.work.count), (SeatKind::Background, Some(1)));

        facts.busy_after_input(4_000);
        facts.apply(4_500, status("busy", None));
        assert_eq!(facts.seat(4_500).kind, SeatKind::Working);
        for confirmation in [
            hook("UserPromptSubmit"),
            SeatEvent::Record(json!({"type":"user","origin":{"kind":"human"},"message":{"content":"go"}})),
        ] {
            let mut reply = facts.clone();
            reply.apply(5_000, confirmation);
            reply.apply(6_000, status("shell", None));
            assert_eq!(reply.seat(30_000).kind, SeatKind::Working);
            assert_eq!(reply.seat(30_000).turn_started_at, Some(4_000));
        }

        facts.apply(29_000, SeatEvent::Record(json!({"type":"system","subtype":"compact_boundary"})));
        facts.apply(29_100, SeatEvent::Record(json!({"type":"user","isCompactSummary":true,"message":{"content":"summary"}})));
        for back in ["shell", "idle"] {
            let mut compacted = facts.clone();
            compacted.apply(30_000, status(back, None));
            let seat = compacted.seat(30_000);
            assert!(!seat.turn_active);
            assert_eq!(seat.turn_started_at, before.turn_started_at);
            assert_eq!(seat.turn_ended_at, before.turn_ended_at);
            if back == "shell" {
                assert_eq!((seat.kind, seat.work.count), (SeatKind::Background, Some(1)));
            }
        }
    }

    #[test]
    fn only_its_own_call_start_or_result_releases_an_approval_while_the_status_file_is_unreadable() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        facts.apply(1_000, SeatEvent::Record(json!({"type": "assistant", "message": {"id": "a", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "t", "name": "Bash"}]}})));
        facts.apply(2_000, status("waiting", Some("permission prompt")));
        facts.apply(6_000, status("", None));
        let started = |id: &str| SeatEvent::Record(json!({"type": "call-started", "toolUseId": id, "name": "Bash"}));
        let result = |id: &str| SeatEvent::Record(json!({"type": "user", "message": {
            "content": [{"type": "tool_result", "tool_use_id": id, "content": "ok"}]
        }}));
        assert_eq!(derive_seat(&facts, 6_500).kind, SeatKind::NeedsAnswer);
        for answer in [started("t"), result("t")] {
            let mut answered = facts.clone();
            answered.apply(7_000, answer);
            let seat = derive_seat(&answered, 7_000);
            assert_eq!((seat.kind, seat.turn_waited_ms), (SeatKind::Working, 5_000));
            assert!(seat.ask.is_none());
        }
        facts.apply(7_000, started("other"));
        facts.apply(7_100, result("other"));
        assert_eq!(derive_seat(&facts, 7_500).kind, SeatKind::NeedsAnswer);
    }

    #[test]
    fn a_question_only_the_status_file_told_stays_while_it_cannot_be_read() {
        use super::super::seat::SeatAskKind;

        let mut facts = SeatFacts::new(SeatCli::Claude);
        facts.apply(0, SeatEvent::Conversation("talk".into()));
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(1_000, status("busy", None));
        facts.apply(5_000, status("waiting", Some("permission prompt")));
        let first = derive_seat(&facts, 6_000);
        let id = facts.attention_id(6_000);
        assert_eq!((first.kind, first.since), (SeatKind::NeedsAnswer, Some(5_000)));
        facts.apply(8_000, status("", None));
        let unread = derive_seat(&facts, 9_000);
        assert_eq!((unread.kind, unread.since, unread.ask.map(|ask| ask.kind)), (SeatKind::NeedsAnswer, Some(5_000), first.ask.map(|ask| ask.kind)));
        assert_eq!(facts.attention_id(9_000), id, "the user is not told twice");
        facts.apply(9_500, status("waiting", Some("permission prompt")));
        assert_eq!((derive_seat(&facts, 10_000).since, facts.attention_id(10_000)), (Some(5_000), id));
        facts.apply(12_000, status("", None));
        facts.apply(13_000, SeatEvent::Record(json!({"type": "assistant", "message": {"id": "a", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "t", "name": "Bash"}]}})));
        assert_eq!(derive_seat(&facts, 13_000).kind, SeatKind::Working, "the record goes on, so it was answered");
        facts.apply(14_000, status("waiting", None));
        let question = facts.attention_id(14_000).unwrap();
        facts.apply(15_000, status("", None));
        facts.apply(60_000, SeatEvent::Opened);
        let waiting = derive_seat(&facts, 60_000);
        assert_eq!((waiting.kind, waiting.since), (SeatKind::NeedsAnswer, Some(14_000)));
        assert_eq!(waiting.ask.unwrap().kind, SeatAskKind::Input);
        assert_eq!(facts.attention_id(60_000), Some(question));

        let mut resumed = facts.clone();
        resumed.apply(61_000, SeatEvent::Record(json!({
            "type": "user", "origin": {"kind": "human"}, "message": {"content": "x"}
        })));
        assert_eq!(derive_seat(&resumed, 61_000).kind, SeatKind::Working);
        facts.apply(61_000, SeatEvent::Process { process: None, last_seen: None });
        let exited = derive_seat(&facts, 61_000);
        assert_eq!(exited.kind, SeatKind::Cut);
        assert!(exited.ask.is_none());
    }

    #[test]
    fn leaving_a_screen_prompt_cuts_off_recorded_work_but_not_folder_trust() {
        for (work, expected) in [(true, SeatKind::Cut), (false, SeatKind::Stopped)] {
            let mut facts = SeatFacts::new(SeatCli::Claude);
            if work {
                facts.apply(1_000, SeatEvent::Record(json!({
                    "type":"system","subtype":"turn_duration","pendingBackgroundAgentCount":1
                })));
                assert_eq!(derive_seat(&facts, 1_500).kind, SeatKind::Background);
            }
            facts.apply(2_000, SeatEvent::Screen { approval: true });
            assert_eq!(derive_seat(&facts, 2_000).kind, SeatKind::NeedsAnswer);
            facts.apply(3_000, SeatEvent::Process { process: None, last_seen: None });
            let seat = derive_seat(&facts, 3_000);
            assert_eq!(seat.kind, expected);
            assert!(seat.ask.is_none());
            assert_eq!(seat.work.count, Some(0));
        }
    }

    #[test]
    fn a_new_cli_keeps_only_the_prompt_that_came_after_it_started() {
        let process = |id: &str, started_at: i64| SeatEvent::Process {
            process: Some(CliProcess { id: id.into(), started_at }), last_seen: None,
        };
        let hook = |event: &str| SeatEvent::Hook(SeatHook { event: event.into(), ..SeatHook::default() });
        for cli in [SeatCli::Claude, SeatCli::Codex] {
            let mut own = SeatFacts::new(cli);
            own.apply(1_000, process("old", 1_000));
            own.apply(5_000, SeatEvent::Screen { approval: true });
            let id = own.attention_id(5_000);
            own.apply(8_000, process("new", 4_000));
            let seat = derive_seat(&own, 8_000);
            assert_eq!((seat.kind, seat.since), (SeatKind::NeedsAnswer, Some(5_000)), "{cli:?}");
            assert_eq!(own.attention_id(8_000), id, "{cli:?}: the user is not told twice");
            own.apply(9_000, SeatEvent::Screen { approval: false });
            assert!(derive_seat(&own, 9_000).ask.is_none(), "{cli:?}");

            // The approval of the CLI before is not one of the new CLI.
            let mut old = SeatFacts::new(cli);
            old.apply(1_000, process("old", 1_000));
            old.apply(2_000, hook("UserPromptSubmit"));
            old.apply(3_000, hook("PermissionRequest"));
            old.apply(20_000, process("new", 19_000));
            assert!(derive_seat(&old, 20_000).ask.is_none(), "{cli:?}");
        }
        // Codex: the CLI before ran hooks, and the new one asks before its first hook.
        let mut hooked = SeatFacts::new(SeatCli::Codex);
        hooked.apply(1_000, process("old", 1_000));
        hooked.apply(2_000, hook("SessionStart"));
        hooked.apply(25_000, SeatEvent::Screen { approval: true });
        hooked.apply(28_000, process("new", 24_000));
        assert_eq!(derive_seat(&hooked, 28_000).kind, SeatKind::NeedsAnswer);
    }

    #[test]
    fn a_text_that_leaves_the_screen_closes_only_its_own_approval() {
        let row = |payload: serde_json::Value| SeatEvent::Record(json!({"type": "event_msg", "payload": payload}));
        let ask = |child: Option<&str>| SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), agent_id: child.map(str::to_string), ..SeatHook::default() });
        let open = |facts: &SeatFacts, at: u64| derive_seat(facts, at).ask.map_or(0, |ask| ask.count);
        let begun = || {
            let mut facts = SeatFacts::new(SeatCli::Codex);
            facts.apply(1_000, row(json!({"type": "task_started", "turn_id": "one"})));
            facts
        };
        let mut two = begun();
        two.apply(2_000, ask(Some("helper")));
        two.apply(2_000, ask(Some("other")));
        two.apply(2_100, SeatEvent::Screen { approval: true });
        two.apply(5_000, SeatEvent::Screen { approval: false });
        assert_eq!(open(&two, 6_000), 2, "the screen does not say which one was answered");
        two.apply(6_000, SeatEvent::ChildAnswered { id: "helper".into(), at: 5_000 });
        two.apply(6_500, SeatEvent::Screen { approval: false });
        assert_eq!(open(&two, 7_000), 1, "it was the one the record has told about");
        two.apply(9_000, SeatEvent::Screen { approval: false });
        assert_eq!(open(&two, 9_000), 1, "the other approval was never identified on screen");

        let mut own = begun();
        own.apply(2_000, ask(Some("helper")));
        own.apply(3_000, ask(None));
        own.apply(4_000, row(json!({"type": "task_complete", "turn_id": "one", "last_agent_message": "x"})));
        own.apply(4_300, SeatEvent::Screen { approval: false });
        assert_eq!(open(&own, 5_000), 1, "the conversation's own went with its reply");

        let mut next = begun();
        next.apply(2_000, ask(None));
        next.apply(2_100, SeatEvent::Screen { approval: true });
        next.apply(5_000, ask(None));
        next.apply(5_200, SeatEvent::Screen { approval: false });
        assert_eq!(open(&next, 7_000), 1, "a later one than the text that was seen");
    }

    #[test]
    fn a_late_screen_clear_cannot_answer_a_different_child() {
        let ask = |child: &str| SeatEvent::Hook(SeatHook {
            event: "PermissionRequest".into(), agent_id: Some(child.into()), ..SeatHook::default()
        });
        let mut facts = SeatFacts::new(SeatCli::Codex);
        facts.apply(1_000, ask("first"));
        facts.apply(1_100, SeatEvent::Screen { approval: true });
        facts.apply(1_200, ask("second"));
        let mut both = facts.clone();
        facts.apply(3_000, SeatEvent::ChildAnswered { id: "first".into(), at: 2_900 });
        facts.apply(6_000, SeatEvent::Screen { approval: false });
        assert_eq!(facts.asking_children(), BTreeSet::from(["second".to_string()]));
        assert_eq!(derive_seat(&facts, 6_000).kind, SeatKind::NeedsAnswer);

        both.apply(6_000, SeatEvent::Screen { approval: false });
        assert_eq!(both.asking_children(), facts.asking_children(), "only the first was on screen");
        both.apply(6_100, SeatEvent::ChildAnswered { id: "second".into(), at: 6_000 });
        assert!(both.asking_children().is_empty());
    }

    #[test]
    fn a_hook_that_comes_after_the_answer_opens_nothing() {
        let ask = |fired: i64| {
            SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), agent_id: Some("helper".into()), fired_at: Some(fired), ..SeatHook::default() })
        };
        let mut facts = SeatFacts::new(SeatCli::Codex);
        facts.apply(1_000, SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "one"}})));
        facts.apply(3_000, SeatEvent::ChildAnswered { id: "helper".into(), at: 2_500 });
        facts.apply(3_100, ask(2_000));
        assert_eq!(derive_seat(&facts, 5_000).kind, SeatKind::Working);
        facts.apply(6_000, ask(5_900));
        assert_eq!(derive_seat(&facts, 8_000).kind, SeatKind::NeedsAnswer, "this is another one");
        facts.apply(9_000, SeatEvent::Child { id: "helper".into(), ended: true });
        facts.apply(9_100, ask(8_800));
        assert_eq!(derive_seat(&facts, 11_000).kind, SeatKind::Working, "it has ended");
    }

    #[test]
    fn a_limit_report_without_windows_leaves_the_time_known_before() {
        let mut facts = SeatFacts::new(SeatCli::Codex);
        let row = |payload: serde_json::Value| SeatEvent::Record(json!({"type": "event_msg", "payload": payload}));
        facts.apply(1_000, row(json!({"type": "task_started"})));
        let full = json!({"primary": {"used_percent": 100.0, "resets_at": 7_200}, "secondary": {"used_percent": 40.0, "resets_at": 90_000}});
        facts.apply(1_000, row(json!({"type": "token_count", "rate_limits": full})));
        facts.apply(2_000, row(json!({"type": "token_count", "rate_limits": {"limit_id": "premium", "primary": null, "secondary": null}})));
        facts.apply(2_000, row(json!({"type": "task_complete", "error": {"codex_error_info": "usage_limit_exceeded"}})));
        let seat = derive_seat(&facts, 3_000);
        assert_eq!((seat.kind, seat.reset_at, seat.limit_reset), (SeatKind::Limit, Some(7_200_000), false));
    }

    #[test]
    fn what_is_due_goes_by_the_clock_of_the_pc_and_every_wait_does_not() {
        let mut facts = SeatFacts::new(SeatCli::Codex);
        let row = |kind: &str| SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": kind, "last_agent_message": "x"}}));
        facts.apply(1_000, row("task_started"));
        facts.apply(1_000, SeatEvent::Child { id: "helper".into(), ended: false });
        facts.apply(2_000, row("task_complete"));
        facts.apply(2_000, SeatEvent::ResumeAt(Some(9 * HOUR)));
        // Asleep for eight and a half hours, or the clock was set.
        facts.set_wall_ahead(8 * HOUR + HOUR / 2);
        let seat = derive_seat(&facts, 9 * 60_000);
        assert_eq!(seat.kind, SeatKind::Background, "a subagent counts for ten minutes after it was last heard of");
        let seat = derive_seat(&facts, 11 * 60_000);
        assert_eq!((seat.kind, seat.resume_at, seat.review), (SeatKind::Ended, Some(9 * HOUR as u64), false));
        let seat = derive_seat(&facts, 40 * 60_000);
        assert_eq!((seat.resume_at, seat.review), (None, true), "missed");
    }

    #[test]
    fn a_question_is_not_answered_by_a_status_file_that_cannot_be_read() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let status = |status: &str| SeatEvent::StatusFile { status: status.into(), waiting_for: None, process: None };
        facts.apply(1_000, hook("UserPromptSubmit"));
        facts.apply(1_000, status("busy"));
        facts.apply(2_000, SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), tool_name: Some("Bash".into()), ..SeatHook::default() }));
        facts.apply(2_000, status("waiting"));
        assert_eq!(derive_seat(&facts, 4_000).kind, SeatKind::NeedsAnswer);
        facts.apply(9_000, status(""));
        assert_eq!(derive_seat(&facts, 11_000).kind, SeatKind::NeedsAnswer);
        facts.apply(20_000, status("busy"));
        assert_eq!(derive_seat(&facts, 21_000).kind, SeatKind::Working, "the user answered in between");
    }

    #[test]
    fn the_time_a_reply_waits_for_the_user_is_added_up() {
        let approval = || SeatEvent::Hook(SeatHook { event: "PermissionRequest".into(), tool_name: Some("Bash".into()), ..SeatHook::default() });
        let status = |status: &str| SeatEvent::StatusFile { status: status.into(), waiting_for: None, process: None };
        let row = |payload: serde_json::Value| SeatEvent::Record(json!({"type": "event_msg", "payload": payload}));
        for (cli, start, answered, end) in [
            (SeatCli::Claude, status("busy"), status("busy"), status("idle")),
            (
                SeatCli::Codex,
                row(json!({"type": "task_started"})),
                SeatEvent::Screen { approval: false },
                row(json!({"type": "task_complete", "last_agent_message": "x"})),
            ),
        ] {
            let mut facts = SeatFacts::new(cli);
            facts.apply(1_000, hook("UserPromptSubmit"));
            facts.apply(1_000, start.clone());
            for (asked, until) in [(10_000, 70_000), (100_000, 110_000)] {
                facts.apply(asked, approval());
                facts.apply(asked, status("waiting"));
                facts.apply(until, answered.clone());
            }
            let seat = derive_seat(&facts, 200_000);
            assert_eq!((seat.kind, seat.turn_started_at, seat.turn_waited_ms), (SeatKind::Working, Some(1_000), 70_000), "{cli:?}");
            facts.apply(210_000, end);
            facts.apply(300_000, hook("UserPromptSubmit"));
            facts.apply(300_000, start);
            let seat = derive_seat(&facts, 301_000);
            assert_eq!((seat.turn_started_at, seat.turn_waited_ms), (Some(300_000), 0), "{cli:?}: the next reply");
        }
    }

    #[test]
    fn a_new_record_after_a_quiet_end_starts_its_own_reply_and_clears_done() {
        let mut facts = SeatFacts::new(SeatCli::Claude);
        let prompt = || SeatEvent::Record(json!({
            "type": "user", "origin": {"kind": "human"}, "message": {"content": "x"}
        }));
        facts.apply(1_000, prompt());
        facts.apply(2_000, SeatEvent::Record(json!({"type": "assistant", "message": {
            "id": "first", "stop_reason": "end_turn", "content": [{"type": "text", "text": "x"}]
        }})));
        assert_eq!(derive_seat(&facts, 5_000).kind, SeatKind::Ended);
        facts.apply(6_000, SeatEvent::Done(true));
        assert!(derive_seat(&facts, 6_000).done_marked);
        facts.apply(10_000, prompt());
        let next = derive_seat(&facts, 10_500);
        assert_eq!((next.kind, next.turn_started_at, next.done_marked), (SeatKind::Working, Some(10_000), false));
    }

    #[test]
    fn a_question_known_before_the_row_of_its_prompt_stays_a_question() {
        use super::super::seat::SeatAskKind;

        const AHEAD: i64 = 3_600_000;
        let asks = |event: &str, id: Option<&str>, at: i64| SeatEvent::Hook(SeatHook {
            event: event.into(),
            tool_name: Some("AskUserQuestion".into()),
            tool_use_id: id.map(str::to_string),
            fired_at: Some(at),
            ..SeatHook::default()
        });
        let prompt = |at: i64| SeatEvent::Record(json!({"type": "user", "uuid": "row", "origin": {"kind": "human"},
            "timestamp": chrono::DateTime::from_timestamp_millis(at + AHEAD).unwrap().to_rfc3339(), "message": {"content": "hi"}}));
        let ask = |facts: &SeatFacts| derive_seat(facts, 13_000).ask.map(|ask| (ask.kind, ask.since));
        let mut facts = SeatFacts::new(SeatCli::Claude);
        facts.set_wall_ahead(AHEAD);
        facts.apply(10_000, SeatEvent::Conversation("talk".into()));
        facts.apply(10_000, hook("UserPromptSubmit"));
        let mut late = facts.clone();
        facts.apply(11_000, asks("PreToolUse", Some("toolu_1"), 11_000));
        facts.apply(11_010, prompt(10_005));
        facts.apply(11_050, asks("PermissionRequest", None, 11_050));
        assert_eq!(ask(&facts), Some((SeatAskKind::Input, 11_000)));
        facts.apply(20_000, prompt(19_000));
        assert_eq!(derive_seat(&facts, 20_000).kind, SeatKind::Working, "a later prompt closes it");
        // Without the first hook the second one still tells what is asked.
        late.apply(11_050, asks("PermissionRequest", None, 11_050));
        assert_eq!(ask(&late), Some((SeatAskKind::Input, 11_050)));
    }

    #[test]
    fn the_same_question_keeps_its_name_however_it_became_known() {
        let asked = |event: SeatEvent| {
            let mut facts = SeatFacts::new(SeatCli::Claude);
            facts.apply(1_000, SeatEvent::Conversation("talk".into()));
            facts.apply(1_000, SeatEvent::Record(json!({"type": "user", "uuid": "row", "origin": {"kind": "human"}, "message": {"content": "hi"}})));
            facts.apply(2_000, event);
            (derive_seat(&facts, 4_000).kind, facts.attention_id(4_000))
        };
        let by_hook = asked(SeatEvent::Hook(SeatHook {
            event: "PreToolUse".into(),
            tool_name: Some("AskUserQuestion".into()),
            tool_use_id: Some("toolu_1".into()),
            ..SeatHook::default()
        }));
        let by_record = asked(SeatEvent::Record(json!({"type": "assistant", "message": {"id": "m", "stop_reason": "tool_use",
            "content": [{"type": "tool_use", "id": "toolu_1", "name": "AskUserQuestion"}]}})));
        assert_eq!(by_hook, (SeatKind::NeedsAnswer, Some("talk:toolu_1".into())));
        assert_eq!(by_hook, by_record);
        let end = asked(hook("Stop"));
        assert_eq!(end, (SeatKind::Ended, Some("talk:row".into())));
    }
}
