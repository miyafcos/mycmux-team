//! The one thread that works out every seat. Files and processes are looked at
//! here and nowhere else, so that no hook and no command waits for them.
//!
//! Each round: learn which conversation every tab shows, ask what its CLI process
//! reports, read the rows added to its record, decide, and tell the store about
//! the tabs whose seat changed. A window is asked to read the terminals where
//! nothing else tells what the CLI asks.

use super::cli_status::{CliChange, CliReport, CliTarget, CliWatch, OsProcesses, ProcessId, Processes};
use super::seat::{Seat, SeatAsk, SeatBasis, SeatErrorReason, SeatKind, SeatWork};
use super::seat_claude::CliStatus;
use super::seat_clock;
use super::seat_event::{CliProcess, SeatEvent};
use super::seat_facts::{derive_seat, SeatFacts};
use super::seat_hub::{cli_of, seat_hub, ConversationKey, SeatHub};
use super::seat_inputs::{input_store, seat_inputs, SeatContext, SeatInputs, SeatTab};
use super::seat_marks::{SeatMarks, SeenProcess};
use super::store::DecidedSeat;
use super::{unix_epoch_millis, SessionStateStore};
use crate::livebrief::waiting_work::WaitingWork;
use crate::pty::manager::SessionManager;
use crate::pty::monitor::{session_id_from_args, MetadataStore};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::{mpsc, Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

const ROUND: Duration = Duration::from_millis(500);
/// Hooks can come many times a second. One round serves all of them.
const SHORTEST_ROUND: Duration = Duration::from_millis(100);
const READ_EVERY_MS: u64 = 1_000;
/// A terminal nobody looks at: how often what it shows is read while it changes.
const READ_SCREEN_EVERY_MS: u64 = 2_000;
/// The same once a hook told that a prompt is about to appear there.
const READ_SCREEN_SOON_MS: u64 = 500;
/// How long a window may take to tell again what a screen asks.
const WAIT_SCREEN_MS: u64 = 3_000;
/// What the user did is saved at once. When that fails, it is tried again after this.
const SAVE_AGAIN_MS: u64 = 2_000;
const NOTE_PROCESSES_EVERY_MS: u64 = 30_000;
/// A terminal that was just opened: how long its CLI may take to be found.
const FIND_CLI_MS: u64 = 5_000;
/// On a busy PC it can take this long before the terminal counts as one without a CLI.
const START_CLI_MS: u64 = 60_000;
/// How long the first message may take to bring out the name of its conversation.
const NAME_TALK_MS: u64 = 20_000;
/// An Enter this soon after the CLI began was typed to start it.
const STARTING_ENTER_MS: u64 = 2_000;
/// Do not pair an old submission with unrelated background activity.
const PROMPT_BUSY_MS: u64 = 3_000;
/// A conversation cut off this long before the last one that ran is old news.
const OLD_CUT_MS: i64 = 3 * 3_600_000;

/// Rows added to a record since the last time.
#[derive(Debug, Default)]
pub(super) struct NewRows {
    pub rows: Vec<Value>,
    /// Everything from the beginning has been read.
    pub whole: bool,
    /// The file was cut or replaced: what the earlier rows said is gone.
    pub restarted: bool,
}

/// What a child of a Codex conversation wrote into its own record.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct ChildNews {
    /// Its reply is finished.
    pub ended: bool,
    /// What it asked for before this time has been answered (Unix ms).
    pub answered_at: Option<i64>,
}

pub(super) trait Records {
    /// A wake cancels any delay before looking for a missing record.
    fn look_again(&mut self) {}
    /// `None` while there is no record, or none that can be read.
    fn read(&mut self, key: &ConversationKey, now: u64, running: bool) -> Option<NewRows>;
    /// The picker must not advance the first read of a tab that opens this file.
    fn latest_codex_start(&mut self, _key: &ConversationKey, _now: u64) -> Option<u64> {
        None
    }
    /// An unchanged record has been checked; a missing one still needs a retry.
    fn child_news(&mut self, parent: &ConversationKey, id: &str, now: u64, asking: bool) -> Result<Option<ChildNews>, ()>;
    fn keep_only(&mut self, shown: &HashSet<ConversationKey>);
}

/// A running terminal, as the process monitor sees it.
pub(super) struct Terminal {
    pub target: CliTarget,
    pub conversation: Option<String>,
    /// The hook may be ahead of both the monitor and the process list.
    pub hook_conversation: Option<String>,
    pub screen_visible: bool,
    /// It works or asks something, as the terminal alone tells. For CLIs whose
    /// record is not read here.
    pub busy: bool,
    /// When Enter last submitted text (Unix ms).
    pub entered_at: Option<u64>,
    /// How much the terminal has written, as far as it can be read. `None` before that.
    pub output: Option<u64>,
}

/// A terminal whose screen a window has to read.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ScreenToRead {
    pub session_id: String,
    pub cli: String,
}

struct ScreenAsked {
    at: u64,
    /// How much the terminal had written by then.
    output: u64,
    /// How often its screen had been read by then.
    answers: u64,
    /// How often nobody answered before.
    tries: u32,
}

/// The values of a tab that asked something were made anew.
struct Renewed {
    /// How often a window had told what its screen asks.
    told: u64,
    /// Until when the next time is waited for, once a window was asked.
    until: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Told {
    Seat(Box<DecidedSeat>),
    /// The terminal alone tells the state of this tab.
    Context(SeatContext),
    Gone,
}

#[derive(Default)]
struct Talk {
    /// What the values know about the outside.
    context: SeatContext,
    /// When it was last active, if that was before the app began.
    active_before: Option<i64>,
    /// Children named in the Codex record and those already reported.
    waiting: WaitingWork,
    children: BTreeSet<String>,
    /// The saved process became available after the first reading.
    recheck_exit: bool,
    stalled: bool,
}

impl Talk {
    /// A single line per transition, even when two tabs show this conversation.
    fn new_stall(&mut self, seat: &Seat, facts: &SeatFacts, now: u64) -> Option<(&'static str, &'static str)> {
        let signal = match (seat.error_reason, facts) {
            (Some(SeatErrorReason::ScheduleNotTaken), _) => "schedule_pending",
            (Some(SeatErrorReason::ResultNotTaken), SeatFacts::Claude(c)) if c.result_returned(now as i64) => "result_returned",
            (Some(SeatErrorReason::ResultNotTaken), _) => "result_pending",
            _ => {
                self.stalled = false;
                return None;
            }
        };
        if std::mem::replace(&mut self.stalled, true) {
            return None;
        }
        let SeatFacts::Claude(c) = facts else { return None };
        let status = match c.own {
            Some(CliStatus::Idle) => "idle",
            Some(CliStatus::Busy) => "busy",
            Some(CliStatus::Shell) => "shell",
            Some(CliStatus::Waiting) => "waiting",
            Some(CliStatus::Other) => "unknown",
            None => "unavailable",
        };
        Some((signal, status))
    }
}

pub(super) struct Worker<'a, R: Records, P: Processes = OsProcesses> {
    hub: &'a SeatHub,
    inputs: &'a Mutex<SeatInputs>,
    records: R,
    watch: CliWatch<P>,
    marks: SeatMarks,
    talks: HashMap<ConversationKey, Talk>,
    /// The CLI of each tab, `None` once it ended or none was found in time.
    processes: HashMap<String, Option<CliProcess>>,
    /// Since when a terminal without a known CLI has been looked at.
    looked_since: HashMap<String, u64>,
    /// The first process of each tab's newest terminal, also after that terminal has ended.
    roots: HashMap<String, u32>,
    /// The conversation the monitor named last. It can be ten seconds behind.
    monitored: HashMap<String, String>,
    /// The last conversation seen with a live CLI, even across a return to the shell.
    last_named: HashMap<String, (String, ConversationKey)>,
    /// Last report delivered to the matching conversation on each tab.
    reports: HashMap<String, CliReport>,
    busy: HashSet<String>,
    /// When a window was last asked to read each terminal.
    screens: HashMap<String, ScreenAsked>,
    renewed: HashMap<String, Renewed>,
    to_read: Vec<ScreenToRead>,
    /// The process of a CLI has gone since the last time anyone asked.
    cli_ended: bool,
    told: HashMap<String, Told>,
    started_at: u64,
    /// When the last conversation was active before the app began.
    newest_before: i64,
    read_at: Option<u64>,
    wall_ahead: i64,
    /// Records not yet read successfully since the PC woke.
    waking: HashSet<ConversationKey>,
    /// Up to which change the user's marks are saved, and whether that worked.
    saved_changes: u64,
    unsaved: bool,
    saved_at: u64,
    noted_at: u64,
    process_changed: bool,
}

impl<'a, R: Records, P: Processes> Worker<'a, R, P> {
    pub(super) fn new(hub: &'a SeatHub, records: R, watch: CliWatch<P>, marks: SeatMarks, now: u64) -> Self {
        hub.read_records();
        Self {
            hub,
            inputs: input_store(),
            records,
            watch,
            marks,
            talks: HashMap::new(),
            processes: HashMap::new(),
            looked_since: HashMap::new(),
            roots: HashMap::new(),
            monitored: HashMap::new(),
            last_named: HashMap::new(),
            reports: HashMap::new(),
            busy: HashSet::new(),
            screens: HashMap::new(),
            renewed: HashMap::new(),
            to_read: Vec::new(),
            cli_ended: false,
            told: HashMap::new(),
            started_at: now,
            newest_before: i64::MIN / 2,
            read_at: None,
            wall_ahead: seat_clock::wall_ahead(),
            waking: HashSet::new(),
            saved_changes: 0,
            unsaved: false,
            saved_at: now,
            noted_at: now,
            process_changed: false,
        }
    }

    fn inputs(&self) -> MutexGuard<'a, SeatInputs> {
        self.inputs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Returns what changed since the last round.
    pub(super) fn round(&mut self, listed: &[SeatTab], terminals: &[Terminal], now: u64) -> Vec<(String, Told)> {
        // After a sleep everything is looked at again before anything is decided.
        let ahead = seat_clock::wall_ahead();
        let woke = ahead != std::mem::replace(&mut self.wall_ahead, ahead);
        if woke {
            self.records.look_again();
            self.read_at = None;
            self.watch.look_again();
        }
        self.busy = terminals.iter().filter(|terminal| terminal.busy).map(|terminal| terminal.target.tab.clone()).collect();
        let kinds = self.learn_conversations(listed, terminals);
        let mut told = self.forget_tabs(&kinds);
        let ended = self.ask_processes(&kinds, terminals, now);
        if woke {
            // Only a record read before can hold what happened while the PC slept.
            self.waking = kinds.keys().filter_map(|tab| self.hub.shown(tab))
                .filter(|key| self.has_record(key) == Some(true)).collect();
        }
        if !ended.is_empty() || self.read_at.is_none_or(|at| now.saturating_sub(at) >= READ_EVERY_MS) {
            self.read_at = Some(now);
            self.read_records(&kinds, terminals, now);
            self.note_processes(now, false);
        }
        self.cli_ended |= !ended.is_empty();
        // A final reply or an explicit exit can be written just before the process disappears.
        for tab in ended {
            self.hub.send(&tab, None, SeatEvent::Process { process: None, last_seen: None });
            self.processes.insert(tab, None);
        }

        // Decide every tab before counting children. Nothing intermediate reaches the store.
        let mut undone = Vec::new();
        let mut current = BTreeMap::new();
        let mut running = self.busy.clone();
        let parents: HashSet<_> = listed.iter().filter_map(|tab| tab.parent_tab_id.as_ref()).collect();
        for (tab, kind) in &kinds {
            let shown = self.hub.shown(tab);
            if let (Some(Some(process)), Some(key)) = (self.processes.get(tab), &shown) {
                if cli_of(kind) == cli_of(&key.kind)
                    && self.last_named.get(tab).is_none_or(|(id, old)| id != &process.id || old != key)
                {
                    self.last_named.insert(tab.clone(), (process.id.clone(), key.clone()));
                }
            }
            // A missing record can stay missing forever. Keep just its last seat,
            // including whether its parent is still waiting for it.
            if shown.as_ref().is_some_and(|key| self.waking.contains(key)) {
                if self.is_running(tab) {
                    running.insert(tab.clone());
                }
                continue;
            }
            let context = {
                let mut inputs = self.inputs();
                let shown_id = shown.as_ref().map(|key| key.id.clone());
                let name = if self.last_named.contains_key(tab) { shown_id } else { inputs.name_of(tab, shown_id) };
                if let Some(name) = &name {
                    inputs.adopt(tab, name);
                }
                let shows = |other: &str| self.hub.shown(other).map(|key| key.id);
                inputs.context(tab, name.as_deref().unwrap_or(tab), |_| false, shows)
            };
            let new = match shown {
                Some(key) if self.hub.is_unread(&key) => None,
                Some(key) => self.decide(&key, &context, now, &mut undone).map(|seat| Told::Seat(Box::new(seat))),
                None if cli_of(kind).is_some() => {
                    let terminal = terminals.iter().find(|terminal| &terminal.target.tab == tab);
                    let seat = self.unnamed(tab, terminal, &context, now);
                    Some(Told::Seat(Box::new(DecidedSeat { seat, attention_id: None })))
                }
                None => Some(Told::Context(SeatContext { readable: false, ..context })),
            };
            if let Some(new) = new {
                if self.may_still_ask(tab, kind, &new, terminals, now) {
                    running.insert(tab.clone());
                    continue;
                }
                if matches!(&new, Told::Seat(s) if is_busy(&s.seat)) {
                    running.insert(tab.clone());
                }
                current.insert(tab.clone(), new);
            }
        }
        // A child can keep its parent's long-running work active, which also
        // changes the count for the next parent up.
        let mut changed = true;
        while changed {
            changed = false;
            for parent in listed.iter().filter(|tab| parents.contains(&tab.tab_id)) {
                let tab = &parent.session_id;
                let Some(new) = current.get_mut(tab) else { continue };
                let shown = self.hub.shown(tab);
                let shows = |other: &str| self.hub.shown(other).map(|key| key.id);
                let name = shown.as_ref().map_or(tab.as_str(), |key| key.id.as_str());
                let context = self.inputs().context(tab, name, |other| running.contains(other), shows);
                match (new, shown) {
                    (Told::Seat(s), Some(key)) if s.seat.child_tabs != context.child_tabs => {
                        if let Some(next) = self.decide(&key, &context, now, &mut undone) {
                            if is_busy(&next.seat) {
                                changed |= running.insert(tab.clone());
                            }
                            **s = next;
                        }
                    }
                    (Told::Context(c), _) => c.child_tabs = context.child_tabs,
                    _ => {}
                }
            }
        }
        for (tab, new) in current {
            if self.told.get(&tab).is_none_or(|known| !is_same(known, &new)) {
                self.told.insert(tab.clone(), new.clone());
                told.push((tab, new));
            }
        }
        self.keep_marks(&undone, now);
        self.ask_screens(&kinds, terminals, now);
        told
    }

    /// Where no hook, status file or record tells what a CLI asks, only its screen does.
    /// A window that draws the terminal tells each change once, so it is asked again when
    /// the values were made anew or say something else. Nobody watches the other terminals:
    /// they are read again whenever they wrote something.
    fn ask_screens(&mut self, kinds: &BTreeMap<String, String>, terminals: &[Terminal], now: u64) {
        for terminal in terminals {
            let tab = &terminal.target.tab;
            // What is reported waits for the record, so the screen is read after it.
            if self.hub.shown(tab).is_some_and(|key| self.hub.is_unread(&key)) {
                continue;
            }
            let need = self.hub.screen_need(tab, now);
            let cli = kinds.get(tab).filter(|kind| (need.relies || need.differs) && self.can_ask(tab, kind));
            // Before the first output there is nothing to read.
            let (Some(cli), Some(output)) = (cli, terminal.output) else {
                self.screens.remove(tab);
                continue;
            };
            let answer = self.hub.screen_answer(tab);
            let known = self.screens.get(tab);
            let unanswered = known.is_some_and(|asked| asked.answers == answer.count);
            let due = known.is_none_or(|asked| {
                let waited = now.saturating_sub(asked.at);
                let wrote = output != asked.output;
                if unanswered {
                    // One that has written since may ask now.
                    return waited >= READ_SCREEN_EVERY_MS << if wrote { asked.tries.min(1) } else { asked.tries };
                }
                let watched = terminal.screen_visible && answer.drawn;
                let every = if need.awaits { READ_SCREEN_SOON_MS } else { READ_SCREEN_EVERY_MS };
                waited >= every && (need.differs || wrote && !watched)
            });
            if due {
                let tries = known.filter(|_| unanswered).map_or(0, |asked| (asked.tries + 1).min(3));
                self.screens.insert(tab.clone(), ScreenAsked { at: now, output, answers: answer.count, tries });
                if let Some(renewed) = self.renewed.get_mut(tab) {
                    renewed.until.get_or_insert(now + WAIT_SCREEN_MS);
                }
                self.to_read.push(ScreenToRead { session_id: tab.clone(), cli: cli.clone() });
            }
        }
    }

    fn can_ask(&self, tab: &str, kind: &str) -> bool {
        cli_of(kind).is_some() && !self.processes.get(tab).is_some_and(Option::is_none)
    }

    /// The values of this tab are made anew, without what only its screen had told.
    fn renew(&mut self, tab: &str) {
        if self.told.get(tab).is_some_and(asks) {
            let told = self.hub.screen_answer(tab).told;
            self.renewed.insert(tab.to_string(), Renewed { told, until: None });
        }
    }

    /// Until a window has read the screen again, nobody knows whether it still asks. The tab
    /// goes on as it was then.
    fn may_still_ask(&mut self, tab: &str, kind: &str, new: &Told, terminals: &[Terminal], now: u64) -> bool {
        let Some(renewed) = self.renewed.get(tab) else { return false };
        let need = self.hub.screen_need(tab, now);
        let unknown = !asks(new)
            && renewed.until.is_none_or(|until| now < until)
            && renewed.told == self.hub.screen_answer(tab).told
            && (need.relies || need.differs)
            && self.can_ask(tab, kind)
            && terminals.iter().any(|terminal| &terminal.target.tab == tab && terminal.output.is_some());
        if !unknown {
            self.renewed.remove(tab);
        }
        unknown
    }

    pub(super) fn take_screens(&mut self) -> Vec<ScreenToRead> {
        std::mem::take(&mut self.to_read)
    }

    pub(super) fn take_cli_ended(&mut self) -> bool {
        std::mem::take(&mut self.cli_ended)
    }

    /// Every tab with the kind of its CLI. A window knows the conversation of a tab
    /// without a terminal; of the others the hooks, the status file and the monitor
    /// tell sooner.
    fn learn_conversations(&mut self, listed: &[SeatTab], terminals: &[Terminal]) -> BTreeMap<String, String> {
        let mut kinds = BTreeMap::new();
        let running: HashSet<&str> = terminals.iter().map(|terminal| terminal.target.tab.as_str()).collect();
        for tab in listed {
            let kind = tab.agent_kind.clone().unwrap_or_default();
            let known = self.hub.shown(&tab.session_id).is_some();
            if let Some(id) = tab.agent_session_id.clone().filter(|id| !id.is_empty()) {
                let previous = self.last_named.get(&tab.session_id);
                if !running.contains(tab.session_id.as_str()) || !known && previous.is_none_or(|(_, old)| old.id != id) {
                    let account_id = tab.account_id.clone();
                    self.hub.bind(&tab.session_id, ConversationKey { kind: kind.clone(), id, account_id });
                }
            }
            kinds.insert(tab.session_id.clone(), kind);
        }
        for terminal in terminals {
            let (tab, kind) = (&terminal.target.tab, &terminal.target.agent_kind);
            let previous = self.last_named.get(tab).map(|(_, old)| old);
            if let Some(old) = previous.filter(|old| !kind.is_empty() && cli_of(kind) != cli_of(&old.kind)) {
                self.hub.close_if_shown(tab, Some(old));
            }
            if let Some(id) = terminal.conversation.clone().filter(|id| !id.is_empty()) {
                if self.monitored.insert(tab.clone(), id.clone()).as_ref() != Some(&id)
                    && previous.is_none_or(|old| old.id != id)
                {
                    self.hub.bind(tab, ConversationKey { kind: kind.clone(), id, account_id: None });
                }
            }
            if !kind.is_empty() || !kinds.contains_key(tab) {
                kinds.insert(tab.clone(), kind.clone());
            }
        }
        kinds
    }

    fn forget_tabs(&mut self, kinds: &BTreeMap<String, String>) -> Vec<(String, Told)> {
        for tab in self.hub.tabs().iter().filter(|tab| !kinds.contains_key(*tab)) {
            self.hub.close_tab(tab);
        }
        self.processes.retain(|tab, _| kinds.contains_key(tab));
        self.looked_since.retain(|tab, _| kinds.contains_key(tab));
        self.roots.retain(|tab, _| kinds.contains_key(tab));
        self.monitored.retain(|tab, _| kinds.contains_key(tab));
        self.last_named.retain(|tab, _| kinds.contains_key(tab));
        self.reports.retain(|tab, _| kinds.contains_key(tab));
        self.screens.retain(|tab, _| kinds.contains_key(tab));
        self.renewed.retain(|tab, _| kinds.contains_key(tab));
        let gone: Vec<String> = self.told.keys().filter(|tab| !kinds.contains_key(*tab)).cloned().collect();
        gone.into_iter()
            .map(|tab| {
                self.told.remove(&tab);
                (tab, Told::Gone)
            })
            .collect()
    }

    /// The monitor's tab name can lag behind the CLI. Only use evidence from this process.
    fn resumes(&self, tab: &str, id: ProcessId, old: &ConversationKey, terminals: &[Terminal]) -> bool {
        if let Some(report) = self.watch.report(tab) {
            return report.process == id && report.session_id == old.id;
        }
        if let Some(name) = terminals.iter()
            .find(|terminal| terminal.target.tab == tab && terminal.target.hooked == Some(id))
            .and_then(|terminal| terminal.hook_conversation.as_deref())
        {
            return name == old.id;
        }
        if let Some((kind, args)) = self.watch.command(tab) {
            let resume = kind == "codex" && args.iter().any(|arg| arg == "resume");
            return cli_of(kind) == cli_of(&old.kind)
                && session_id_from_args(&args, resume).as_deref() == Some(old.id.as_str());
        }
        false
    }

    fn ask_processes(&mut self, kinds: &BTreeMap<String, String>, terminals: &[Terminal], now: u64) -> Vec<String> {
        let mut ended = Vec::new();
        let targets: Vec<CliTarget> = kinds
            .iter()
            .filter(|(_, kind)| cli_of(kind).is_some())
            .map(|(tab, kind)| {
                let running = terminals.iter().find(|terminal| &terminal.target.tab == tab);
                running.map_or_else(
                    || CliTarget { tab: tab.clone(), agent_kind: kind.clone(), root_pid: None, hooked: None },
                    |terminal| terminal.target.clone(),
                )
            })
            .collect();
        for (tab, change) in self.watch.poll(&targets, now) {
            let event = match change {
                CliChange::Process(id) => {
                    self.reports.remove(&tab);
                    let Some(id) = id else {
                        // The last rows still belong to this process, including its schedule.
                        ended.push(tab);
                        continue;
                    };
                    let running = process(id);
                    if let Some((previous, old)) = self.last_named.get(&tab) {
                        let same_kind = cli_of(&kinds[&tab]) == cli_of(&old.kind);
                        if same_kind && (previous == &running.id || self.resumes(&tab, id, old, terminals)) {
                            self.hub.bind_if_unknown(&tab, old.clone());
                        } else {
                            self.hub.close_if_shown(&tab, Some(old));
                        }
                    }
                    let process = Some(running);
                    self.processes.insert(tab.clone(), process.clone());
                    self.looked_since.remove(&tab);
                    self.screens.remove(&tab);
                    self.renew(&tab);
                    SeatEvent::Process { process, last_seen: None }
                }
                CliChange::Report(report) => {
                    // A file can identify an unnamed tab, but cannot switch a known one.
                    if let Some(report) = report {
                        let kind = kinds.get(&tab).cloned().unwrap_or_default();
                        self.hub.bind_if_unknown(&tab, ConversationKey { kind, id: report.session_id, account_id: None });
                    }
                    continue;
                }
            };
            self.hub.send(&tab, None, event);
        }
        for target in &targets {
            let tab = &target.tab;
            if matches!(target.agent_kind.as_str(), "claude" | "claude-codex") {
                let shown = self.hub.shown(tab);
                let report = self.watch.report(tab).filter(|r| shown.as_ref().is_some_and(|key| key.id == r.session_id));
                if report != self.reports.get(tab) {
                    if let (Some(key), Some(report)) = (&shown, report) {
                        if report.status.as_deref() == Some("busy") {
                            let entered = terminals.iter().find(|t| &t.target.tab == tab)
                                .and_then(|t| t.entered_at).map(seat_clock::from_wall);
                            if let Some(at) = entered.filter(|at| now.saturating_sub(*at) <= PROMPT_BUSY_MS) {
                                self.hub.with(key, |facts| {
                                    if let SeatFacts::Claude(c) = facts {
                                        c.busy_after_input(at as i64);
                                    }
                                });
                            }
                        }
                        self.hub.send(tab, Some(&report.session_id), status_event(Some(report)));
                        self.reports.insert(tab.clone(), report.clone());
                    } else if let Some(old) = self.reports.remove(tab) {
                        if shown.is_some_and(|key| key.id == old.session_id) {
                            self.hub.send(tab, Some(&old.session_id), status_event(None));
                        }
                    }
                }
            }
            // A window lists a tab before its terminal exists. That there was no CLI
            // then says nothing about the terminal which has started since.
            if let Some(root) = target.root_pid {
                let new = self.roots.insert(tab.clone(), root) != Some(root);
                if new && self.processes.get(tab).is_some_and(Option::is_none) {
                    self.processes.remove(tab);
                    self.looked_since.remove(tab);
                }
            }
            if !self.processes.contains_key(tab) {
                let since = *self.looked_since.entry(tab.clone()).or_insert(now);
                if target.root_pid.is_none() || now.saturating_sub(since) >= FIND_CLI_MS {
                    self.processes.insert(tab.clone(), None);
                }
            }
        }
        ended
    }

    /// `None` until its record has been looked for.
    fn has_record(&self, key: &ConversationKey) -> Option<bool> {
        if self.hub.is_unread(key) {
            return None;
        }
        self.hub.with(key, |facts| facts.pending().is_none())
    }

    fn read_records(&mut self, kinds: &BTreeMap<String, String>, terminals: &[Terminal], now: u64) {
        // Retry on the record clock, even without user actions. Only conversations
        // from before startup can need a different judgement of the previous CLI.
        if self.marks.read_again() {
            self.marks.restore(&mut self.inputs());
            let mut keep = HashSet::new();
            for (key, talk) in &mut self.talks {
                if talk.active_before.is_some() && self.marks.process(&key.id).is_some() {
                    talk.recheck_exit = true;
                } else {
                    keep.insert(key.clone());
                }
            }
            self.records.keep_only(&keep);
        }
        let mut shown = HashSet::new();
        for tab in kinds.keys() {
            let Some(key) = self.hub.shown(tab) else { continue };
            if !shown.insert(key.clone()) {
                continue;
            }
            let first = self.hub.is_unread(&key);
            let process = self.processes.get(tab).cloned();
            if first && process.is_none() {
                continue;
            }
            let process = process.flatten();
            // Only Grok relies on its first record to tell us that a reply began.
            let running = self.is_running(tab) || key.kind == "grok" && process.is_some();
            let new = self.records.read(&key, now, running);
            let read = new.is_some();
            if first {
                self.read_first(&key, new, process, now);
            } else if let Some(new) = new {
                if new.restarted || self.talks.get(&key).is_some_and(|talk| talk.recheck_exit) {
                    for tab in kinds.keys().filter(|tab| self.hub.shown(tab).as_ref() == Some(&key)).collect::<Vec<_>>() {
                        self.renew(tab);
                    }
                    self.hub.forget(&key);
                    self.read_first(&key, Some(new), process, now);
                    if let Some(report) = self.reports.get(tab).filter(|r| r.session_id == key.id) {
                        self.hub.send(tab, Some(&key.id), status_event(Some(report)));
                    }
                } else if self.hub.with(&key, |facts| facts.pending().is_some()) == Some(true) {
                    self.read_first(&key, Some(new), process, now);
                } else if !new.rows.is_empty() {
                    let talk = self.talks.entry(key.clone()).or_default();
                    self.hub.with(&key, |facts| {
                        for row in new.rows {
                            if key.kind == "codex" {
                                talk.waiting.feed(&row);
                            }
                            facts.apply(now, SeatEvent::Record(row));
                            // A trailing end_turn alone cannot establish a new start.
                            if let SeatFacts::Claude(c) = &mut *facts {
                                if !c.whole && c.started_at == Some(now as i64) && c.end_row.is_none() {
                                    c.following_replies = true;
                                }
                            }
                        }
                    });
                    self.tell_waiting(&key, process.map(|cli| cli.started_at), now);
                }
            }
            if let Some(idle) = self.watch.confirmed_idle(tab, &key.id) {
                self.hub.with(&key, |facts| {
                    if matches!(facts, SeatFacts::Claude(c) if c.needs_idle_confirmation(now as i64)) {
                        facts.apply(now, status_event(Some(idle)));
                    }
                });
            }
            let children_read = key.kind != "codex" || self.listen_to_children(&key, now, seat_clock::from_wall);
            if read && children_read {
                self.waking.remove(&key);
            }
        }
        self.waking.retain(|key| shown.contains(key));
        self.talks.retain(|key, _| shown.contains(key));
        // Check candidates last: a tab already showing the record owns its cursor.
        for terminal in terminals {
            let tab = &terminal.target.tab;
            if !kinds.get(tab).is_some_and(|kind| kind == "codex") {
                continue;
            }
            let key = self.hub.shown(tab).or_else(|| self.read_codex_resume(tab, &mut shown, now));
            if let Some(key) = key {
                self.hub.with(&key, |facts| {
                    if let SeatFacts::Turns(turns) = facts {
                        turns.finish_codex_read(terminal.screen_visible);
                    }
                });
            }
        }
        self.records.keep_only(&shown);
    }

    /// A picker or --last can reopen an old file. The number alone could be stale.
    fn read_codex_resume(&mut self, tab: &str, watched: &mut HashSet<ConversationKey>, now: u64) -> Option<ConversationKey> {
        let (previous, key) = self.last_named.get(tab)?;
        let process = self.processes.get(tab)?.as_ref()?;
        if key.kind != "codex" || previous == &process.id || watched.contains(key) {
            return None;
        }
        let ("codex", args) = self.watch.command(tab)? else { return None };
        if !args.iter().any(|arg| arg == "resume") || session_id_from_args(&args, true).is_some() {
            return None;
        }
        watched.insert(key.clone());
        let started = self.records.latest_codex_start(key, now)?;
        if (seat_clock::from_wall(started) as i64) < process.started_at {
            return None;
        }
        let key = key.clone();
        self.hub.bind_if_unknown(tab, key.clone());
        if self.hub.shown(tab).as_ref() != Some(&key) {
            return None;
        }
        let new = self.records.read(&key, now, true);
        self.read_first(&key, new, Some(process.clone()), now);
        Some(key)
    }

    /// Goes through what happened before anyone looked, at the times it happened.
    /// The CLI of that time is gone unless it is the one running now.
    fn read_first(&mut self, key: &ConversationKey, new: Option<NewRows>, running: Option<CliProcess>, now: u64) {
        // Without a record nothing was said yet, as far as anyone can tell.
        let no_record = new.is_none();
        let new = new.unwrap_or(NewRows { whole: true, ..NewRows::default() });
        // Seeing an empty CLI does not tell us who wrote a record found later.
        let seen = self.marks.process(&key.id).filter(|seen| seen.has_record != Some(false) || seen.leaving).cloned();
        let last_seen = seen.as_ref().map(|seen| seat_clock::from_wall(seen.last_seen.max(0) as u64));
        let left_at = last_seen.filter(|_| seen.as_ref().is_some_and(|seen| seen.leaving));
        let before = seen.map_or_else(|| CliProcess { id: String::new(), started_at: 0 }, |seen| seen.process());
        let mut talk = Talk::default();
        if key.kind == "codex" {
            new.rows.iter().for_each(|row| talk.waiting.feed(row));
        }
        let started = running.as_ref().map(|cli| cli.started_at);
        let last = self.hub.with(key, |facts| {
            let pending = facts.pending().take();
            let previous = pending.as_ref().map(|_| {
                // Restore even this CLI's earlier rows at their original times.
                let mut initial = SeatFacts::new(cli_of(&key.kind).unwrap());
                initial.apply(0, SeatEvent::Conversation(key.id.clone()));
                std::mem::replace(facts, initial)
            });
            facts.set_wall_ahead(seat_clock::wall_ahead());
            facts.apply(0, SeatEvent::Process { process: Some(before.clone()), last_seen: None });
            let mut last = 0;
            for row in new.rows {
                last = time_of(&row).map_or(last, seat_clock::from_wall).max(last).min(now);
                facts.apply(last, SeatEvent::Record(row));
            }
            facts.set_whole(new.whole);
            // A prompt exit has no row. A later reply may have begun while the app was away.
            let current = if let SeatFacts::Claude(c) = facts {
                if left_at.is_some_and(|left| c.started_at.is_none_or(|at| at <= left as i64)) {
                    c.leaving = true;
                }
                // If the new CLI has already replied, only its own wakeups apply.
                started.filter(|start| c.started_at.is_some_and(|at| at >= *start))
            } else {
                None
            };
            for event in waiting_events(&mut talk, current, last) {
                facts.apply(last, event);
            }
            if running.as_ref().is_none_or(|running| running.id != before.id) {
                facts.apply(last_seen.unwrap_or(last).max(last), SeatEvent::Process { process: None, last_seen: None });
                if running.is_some() {
                    facts.apply(now, SeatEvent::Process { process: running, last_seen: None });
                }
            }
            if no_record {
                *facts.pending() = Some(Vec::new());
            } else if let Some(reports) = pending {
                for (at, event) in reports {
                    facts.apply(at, event);
                }
                if let (SeatFacts::Turns(current), Some(SeatFacts::Turns(old))) = (facts, previous) {
                    current.keep_approval_ids(*old);
                }
            }
            last
        });
        let active = last.filter(|last| (1..self.started_at).contains(last)).map(|last| last as i64);
        self.newest_before = self.newest_before.max(active.unwrap_or(i64::MIN));
        // Count only children of the running process when reporting the current seat.
        self.talks.insert(key.clone(), Talk { active_before: active, waiting: talk.waiting, ..Talk::default() });
        self.tell_waiting(key, started, now);
        self.hub.set_read(key);
        // What the screen told before may have been answered in the rows just read.
        self.screens.retain(|tab, _| self.hub.shown(tab).as_ref() != Some(key));
    }

    fn tell_waiting(&mut self, key: &ConversationKey, started: Option<i64>, now: u64) {
        let Some(talk) = self.talks.get_mut(key) else { return };
        let events = waiting_events(talk, started, now);
        if !events.is_empty() {
            self.hub.with(key, |facts| events.into_iter().for_each(|event| facts.apply(now, event)));
        }
    }

    fn listen_to_children(&mut self, key: &ConversationKey, now: u64, from_wall: impl Fn(u64) -> u64) -> bool {
        let Some(talk) = self.talks.get_mut(key) else { return false };
        let mut read = true;
        let wall = seat_clock::to_wall(now) as i64;
        let asking = self.hub.with(key, |facts| facts.asking_children()).unwrap_or_default();
        // One that waits for an approval writes nothing, however long that takes.
        for id in asking.intersection(&talk.children) {
            talk.waiting.heard(id, wall, false);
        }
        let listened: BTreeSet<String> = asking.union(&talk.children).cloned().collect();
        for id in listened {
            let news = match self.records.child_news(key, &id, now, asking.contains(&id)) {
                Ok(Some(news)) => news,
                Ok(None) => continue,
                Err(()) => {
                    read = false;
                    continue;
                }
            };
            self.hub.with(key, |facts| {
                facts.set_wall_ahead(seat_clock::wall_ahead());
                if let Some(at) = news.answered_at {
                    let at = from_wall(at.max(0) as u64) as i64;
                    facts.apply(now, SeatEvent::ChildAnswered { id: id.clone(), at });
                }
                // A child can still say "ended" on a later, unrelated line.
                if news.ended && asking.contains(&id) && facts.asking_children().contains(&id) {
                    return;
                }
                talk.waiting.heard(&id, wall, news.ended);
                if talk.children.contains(&id) {
                    facts.apply(now, SeatEvent::Child { id, ended: news.ended });
                }
            });
        }
        read
    }

    /// The CLI has not identified its conversation yet: Codex does so at the first
    /// message. Its process, its screen and the Enter key are all there is.
    fn unnamed(&self, tab: &str, terminal: Option<&Terminal>, context: &SeatContext, now: u64) -> Seat {
        let mut seat = Seat::new(SeatKind::Unknown, now);
        let prompt = self.hub.early_prompt(tab);
        let since = self.looked_since.get(tab).copied();
        let late = since.is_none_or(|since| now.saturating_sub(since) >= START_CLI_MS);
        let ended = match (terminal.and_then(|terminal| terminal.target.root_pid), self.processes.get(tab)) {
            (None, _) => late || self.roots.contains_key(tab),
            (Some(_), Some(None)) => late,
            _ => false,
        };
        if ended {
            seat.kind = SeatKind::Stopped;
            seat.basis = SeatBasis::Process;
        } else if let Some((at, kind)) = prompt.and_then(|prompt| Some((prompt.at, prompt.open?))) {
            let since = seat_clock::to_wall(at);
            seat.kind = SeatKind::NeedsAnswer;
            seat.since = Some(since);
            seat.ask = Some(SeatAsk { kind, since, newest: since, count: 1, blocking: true });
            seat.basis = SeatBasis::Screen;
        } else {
            let answered = prompt.map_or(0, |prompt| prompt.at);
            let asked = self.may_be_asked_at(tab, terminal, answered);
            if asked.is_none_or(|at| now.saturating_sub(at) < NAME_TALK_MS) {
                seat.kind = SeatKind::Idle;
                seat.basis = SeatBasis::Process;
            }
        }
        seat.dormant = context.dormant;
        seat.done_marked = context.done_at.is_some() && !asks_since(&seat, context.done_at);
        seat.child = context.child;
        seat.needs_you = seat.kind == SeatKind::NeedsAnswer && !seat.dormant && !seat.done_marked;
        seat
    }

    /// When the running CLI may have been given something to do: by its command line,
    /// or by an Enter that neither started it nor answered a prompt at `answered`.
    fn may_be_asked_at(&self, tab: &str, terminal: Option<&Terminal>, answered: u64) -> Option<u64> {
        let started = self.processes.get(tab)?.as_ref()?.started_at.max(0) as u64;
        // ponytail: a slash command counts as well, so after one the tab says that its
        // state cannot be known until the first message. The text is not kept here.
        let entered = terminal?.entered_at.map(seat_clock::from_wall);
        entered
            .filter(|at| *at > answered.max(started + STARTING_ENTER_MS))
            .or_else(|| self.watch.may_have_prompt(tab).then_some(started))
    }

    fn decide(
        &mut self,
        key: &ConversationKey,
        context: &SeatContext,
        now: u64,
        undone: &mut Vec<(String, u64, u64)>,
    ) -> Option<DecidedSeat> {
        let talk = self.talks.entry(key.clone()).or_default();
        let known = std::mem::replace(&mut talk.context, context.clone());
        let saved = self.marks.process(&key.id);
        let leaving = saved.is_some_and(|seen| seen.leaving);
        let had_record = saved.is_some_and(|seen| seen.has_record == Some(true));
        let (mut seat, attention_id, done, stall) = self.hub.with(key, |facts| {
            facts.set_wall_ahead(seat_clock::wall_ahead());
            tell_context(facts, &known, context, now);
            let seat = derive_seat(facts, now);
            let stall = talk.new_stall(&seat, facts, now);
            let has_record = had_record || facts.pending().is_none();
            if let SeatFacts::Claude(c) = facts {
                if c.leaving != leaving {
                    self.marks.saw(&key.id, seen_process(&c.last_process(), now, c.leaving, Some(has_record)));
                    self.process_changed = true;
                }
            }
            (seat, facts.attention_id(now), facts.is_marked_done(), stall)
        })?;
        if let Some((signal, status)) = stall {
            crate::diag_warn!("seat", "stalled signal={signal} status={status}");
        }
        if let Some(at) = context.done_at.filter(|_| !done && !undone.iter().any(|(id, ..)| id == &key.id)) {
            undone.push((key.id.clone(), at, context.done_change));
        }
        if seat.kind == SeatKind::Working {
            talk.active_before = None;
        }
        let old = talk
            .active_before
            .is_some_and(|at| is_old_cut(at, self.newest_before, crate::resume_state::listed_cut(&key.id)));
        // A cut needs attention even before a dormant tab is reopened.
        seat.dormant = context.dormant && seat.kind != SeatKind::Cut;
        if seat.kind == SeatKind::Cut && (old || context.dismissed || done) {
            seat.kind = SeatKind::Ended;
            seat.work = SeatWork::none();
            seat.needs_you = false;
            seat.unread = false;
        }
        // Until the tab is listed nobody knows whose child it is.
        seat.review &= context.listed;
        for at in [&mut seat.since, &mut seat.turn_started_at, &mut seat.turn_ended_at].into_iter().flatten() {
            *at = seat_clock::to_wall(*at);
        }
        if let Some(ask) = &mut seat.ask {
            ask.since = seat_clock::to_wall(ask.since);
            ask.newest = seat_clock::to_wall(ask.newest);
        }
        if seat.done_marked && asks_since(&seat, context.done_at) {
            seat.done_marked = false;
            seat.needs_you = true;
        }
        Some(DecidedSeat { seat, attention_id })
    }

    fn is_running(&self, tab: &str) -> bool {
        match self.told.get(tab) {
            Some(Told::Seat(decided)) => is_busy(&decided.seat),
            Some(Told::Context(_)) => self.busy.contains(tab),
            Some(Told::Gone) | None => false,
        }
    }

    /// Save the first finding and the first record promptly, not every poll.
    fn note_processes(&mut self, now: u64, at_exit: bool) {
        if self.marks.unread() {
            return;
        }
        let periodic = now.saturating_sub(self.noted_at) >= NOTE_PROCESSES_EVERY_MS;
        if periodic {
            self.noted_at = now;
        }
        for (tab, process) in &self.processes {
            let (Some(process), Some(key)) = (process, self.hub.shown(tab)) else { continue };
            let seen = self.marks.process(&key.id);
            let previous = seen.and_then(|seen| seen.has_record);
            if !periodic && previous == Some(true) {
                continue;
            }
            let mut found = self.has_record(&key);
            if at_exit && previous != Some(true) && found != Some(true) {
                // The first message may have arrived since the last read.
                found = Some(self.records.read(&key, now, true).is_some());
            }
            let Some(found) = found else { continue };
            // A record which later went missing is not an unused conversation.
            if !found && previous == Some(true) || !periodic && previous == Some(found) {
                continue;
            }
            let leaving = seen.is_some_and(|seen| seen.leaving && seen.id == process.id);
            self.marks.saw(&key.id, seen_process(process, now, leaving, Some(found)));
            self.process_changed = true;
        }
    }

    fn keep_marks(&mut self, undone: &[(String, u64, u64)], now: u64) {
        let changed = self.process_changed || self.inputs().changes() != self.saved_changes;
        let again = self.unsaved && now.saturating_sub(self.saved_at) >= SAVE_AGAIN_MS;
        if !changed && !again && undone.is_empty() {
            return;
        }
        self.saved_at = now;
        let (changes, marks) = {
            let mut inputs = self.inputs();
            for (id, at, change) in undone {
                inputs.clear_if_unchanged(id, *at, *change);
            }
            (inputs.changes(), inputs.marks())
        };
        self.saved_changes = changes;
        let process_changed = std::mem::take(&mut self.process_changed);
        self.unsaved = !self.marks.save(marks, self.unsaved || process_changed);
    }

    /// A command can have succeeded just after the last round took its snapshot.
    fn flush_marks(&mut self) -> bool {
        if self.marks.read_again() {
            self.marks.restore(&mut self.inputs());
        }
        self.records.look_again();
        self.note_processes(seat_clock::now(), true);
        if !self.unsaved && !self.process_changed && self.inputs().changes() == self.saved_changes {
            return true;
        }
        let marks = self.inputs().marks();
        self.marks.flush(marks)
    }
}

// Only the seat thread writes the file, including during shutdown.
static EXIT_SAVE: OnceLock<mpsc::Sender<mpsc::Sender<bool>>> = OnceLock::new();

/// A conversation cut before this start stays quiet when it is that much older
/// than the newest one. The list of interrupted conversations decides first:
/// it also keeps the ones carried over from the last start.
fn is_old_cut(at: i64, newest: i64, listed: Option<bool>) -> bool {
    listed.map_or(at <= newest - OLD_CUT_MS, |listed| !listed)
}

/// Start the save alongside layout cleanup. Both waits share the app's deadline.
pub(crate) fn save_at_exit(deadline: Instant) -> impl FnOnce() {
    let deadline = deadline.min(Instant::now() + Duration::from_secs(1));
    let (done, saved) = mpsc::channel();
    if let Some(requests) = EXIT_SAVE.get() {
        let _ = requests.send(done);
    }
    move || {
        if saved.recv_timeout(deadline.saturating_duration_since(Instant::now())) != Ok(true) {
            crate::diag_warn!("seat", "could not finish saving the marks at exit");
        }
    }
}

/// Starts the thread. Nothing else gives a tab its seat. `read_screens` has the windows
/// answer with `SeatHub::screen_read`.
pub fn start(
    store: SessionStateStore,
    sessions: Arc<SessionManager>,
    monitored: MetadataStore,
    read_screens: impl Fn(Vec<ScreenToRead>) + Send + 'static,
) {
    let (request, requests) = mpsc::channel();
    let _ = EXIT_SAVE.set(request);
    let spawned = std::thread::Builder::new().name("seat".into()).spawn(move || {
        let path = crate::test_profile::runtime_dir().ok().map(|folder| folder.join("seat-marks.json"));
        let marks = SeatMarks::open(path, unix_epoch_millis());
        marks.restore(&mut seat_inputs());
        let records = super::seat_records::RecordFiles::default();
        let mut worker = Worker::new(seat_hub(), records, CliWatch::<OsProcesses>::default(), marks, seat_clock::now());
        let mut failures: u32 = 0;
        loop {
            if let Ok(done) = requests.try_recv() {
                let _ = done.send(worker.flush_marks());
                break;
            }
            let began = Instant::now();
            let round = std::panic::catch_unwind(AssertUnwindSafe(|| {
                let listed: Vec<SeatTab> = seat_inputs().tabs().cloned().collect();
                worker.round(&listed, &terminals(&sessions, &monitored, &store), seat_clock::now())
            }));
            match round {
                Ok(told) => {
                    for (tab, told) in told {
                        if !tell(&store, &tab, told) {
                            worker.told.remove(&tab);
                        }
                    }
                    let screens = worker.take_screens();
                    if !screens.is_empty() {
                        read_screens(screens);
                    }
                    // The windows learn from the monitor that text now goes to the shell.
                    if worker.take_cli_ended() {
                        sessions.wake_monitor();
                    }
                }
                Err(_) => {
                    failures += 1;
                    if failures.is_power_of_two() {
                        crate::diag_warn!("seat", "working out the seats failed x{failures}");
                    }
                }
            }
            std::thread::sleep(SHORTEST_ROUND.saturating_sub(began.elapsed()));
            seat_hub().wait(ROUND);
        }
    });
    if let Err(error) = spawned {
        crate::diag_warn!("seat", "the thread did not start: {error}");
    }
}

fn terminals(sessions: &SessionManager, monitored: &MetadataStore, store: &SessionStateStore) -> Vec<Terminal> {
    let mut terminals = Vec::new();
    for (tab, _) in sessions.iter_pids() {
        let seen = monitored.get(&tab).map(|seen| seen.clone());
        let kind = seen.as_ref().and_then(|seen| seen.live_agent_kind.clone().or(seen.agent_kind.clone()));
        let conversation = seen.filter(|seen| seen.agent_session_trusted).and_then(|seen| seen.agent_session_id);
        let kind = kind.unwrap_or_default();
        let busy = cli_of(&kind).is_none()
            && store.current_projection(&tab).and_then(|shown| shown.seat).is_some_and(|seat| is_busy(&seat));
        let (target, hook_conversation) = CliTarget::of(sessions, &tab, &kind);
        let session = sessions.get(&tab);
        let entered_at = session.as_ref().and_then(|session| session.entered_at());
        let output = session.as_ref().and_then(|session| session.output_end());
        let screen_visible = session.is_some_and(|session| session.frontend_visible());
        terminals.push(Terminal { target, conversation, hook_conversation, screen_visible, busy, entered_at, output });
    }
    terminals
}

/// At work or asking something, so whoever asked for it has nothing to look at yet.
fn is_busy(seat: &Seat) -> bool {
    seat.is_running() || seat.kind == SeatKind::NeedsAnswer
}

fn asks(told: &Told) -> bool {
    matches!(told, Told::Seat(s) if s.seat.kind == SeatKind::NeedsAnswer)
}

/// It asks something the user had not seen when marking the conversation as done.
/// The mark itself stays until the next reply.
fn asks_since(seat: &Seat, done_at: Option<u64>) -> bool {
    done_at.is_some_and(|done| seat.ask.as_ref().is_some_and(|ask| ask.newest > done))
}

/// `false` if it has to be told again.
fn tell(store: &SessionStateStore, tab: &str, told: Told) -> bool {
    match told {
        Told::Seat(decided) => store.set_seat(tab, *decided),
        Told::Context(context) => return store.set_seat_context(tab, context),
        Told::Gone => store.clear_seat(tab),
    }
    true
}

/// Changes to Codex children since the previous reading.
fn waiting_events(talk: &mut Talk, started: Option<i64>, now: u64) -> Vec<SeatEvent> {
    let (now, started) = (seat_clock::to_wall(now) as i64, started.map(|at| seat_clock::to_wall(at.max(0) as u64) as i64));
    let mut events = Vec::new();
    let running: BTreeSet<String> = talk.waiting.running_children(now, started).into_iter().map(str::to_string).collect();
    let told = std::mem::replace(&mut talk.children, running);
    let child = |id: &String, ended: bool| SeatEvent::Child { id: id.clone(), ended };
    events.extend(told.difference(&talk.children).map(|id| child(id, true)));
    events.extend(talk.children.difference(&told).map(|id| child(id, false)));
    events
}

/// Tells the values what the windows changed.
fn tell_context(facts: &mut SeatFacts, known: &SeatContext, context: &SeatContext, now: u64) {
    if known.child != context.child {
        facts.apply(now, SeatEvent::AskedByAnother(context.child));
    }
    if known.child_tabs != context.child_tabs {
        facts.apply(now, SeatEvent::RunningChildTabs(context.child_tabs));
    }
    if known.done_at != context.done_at || known.done_change != context.done_change || known.brought != context.brought {
        let holds = context.done_at.is_some_and(|at| {
            !context.brought || derive_seat(facts, now).turn_started_at.map(seat_clock::to_wall).is_none_or(|start| start <= at)
        });
        facts.apply(now, SeatEvent::Done(holds));
    }
    if let Some(opened) = context.opened_at.filter(|_| known.opened_at != context.opened_at) {
        facts.apply(seat_clock::from_wall(opened).min(now), SeatEvent::Opened);
    }
}

fn is_same(known: &Told, new: &Told) -> bool {
    match (known, new) {
        (Told::Seat(known), Told::Seat(new)) => {
            known.attention_id == new.attention_id && known.seat.says_the_same(&new.seat)
        }
        _ => known == new,
    }
}

fn seen_process(process: &CliProcess, now: u64, leaving: bool, has_record: Option<bool>) -> SeenProcess {
    SeenProcess {
        id: process.id.clone(),
        started_at: seat_clock::to_wall(process.started_at.max(0) as u64) as i64,
        last_seen: seat_clock::to_wall(now) as i64,
        leaving,
        has_record,
    }
}

fn status_event(report: Option<&CliReport>) -> SeatEvent {
    SeatEvent::StatusFile {
        status: report.and_then(|r| r.status.clone()).unwrap_or_default(),
        waiting_for: report.and_then(|r| r.waiting_for.clone()),
        process: None,
    }
}

fn process(id: ProcessId) -> CliProcess {
    CliProcess { started_at: seat_clock::from_wall(id.started_at * 1_000) as i64, ..id.seat_process() }
}

pub(super) fn codex_start_time(row: &Value) -> Option<u64> {
    if row["type"] == "event_msg" && row["payload"]["type"] == "task_started" {
        time_of(row)
    } else {
        None
    }
}

/// Claude Code and Codex write `timestamp`, Grok `ts`.
pub(super) fn time_of(row: &Value) -> Option<u64> {
    let text = row["timestamp"].as_str().or_else(|| row["ts"].as_str())?;
    u64::try_from(chrono::DateTime::parse_from_rfc3339(text).ok()?.timestamp_millis()).ok()
}

#[cfg(test)]
#[path = "seat_worker_tests.rs"]
pub(super) mod tests;
