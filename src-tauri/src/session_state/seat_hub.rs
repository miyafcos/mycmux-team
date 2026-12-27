//! Where reports about conversations arrive, and which conversation each tab
//! shows. `send` only queues, so that a hook is never held up; what is queued is
//! taken in before a seat is worked out.

#[cfg(test)]
use super::seat::Seat;
use super::seat::SeatAskKind;
use super::seat_clock;
use super::seat_event::{SeatCli, SeatEvent};
#[cfg(test)]
use super::seat_facts::derive_seat;
use super::seat_facts::SeatFacts;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

/// One conversation of one CLI. The id alone tells them apart: those who report
/// about one do not always agree on its account, or on what claude-codex is called.
#[derive(Debug, Clone, Eq)]
pub struct ConversationKey {
    /// As a tab names its CLI: `claude`, `claude-codex`, `codex` or `grok`.
    pub kind: String,
    /// The CLI's own id of the conversation.
    pub id: String,
    pub account_id: Option<String>,
}

impl PartialEq for ConversationKey {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id && cli_of(&self.kind) == cli_of(&other.kind)
    }
}

impl Hash for ConversationKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

/// `None` for a CLI whose record is not read.
pub(super) fn cli_of(kind: &str) -> Option<SeatCli> {
    match kind {
        "claude" | "claude-codex" => Some(SeatCli::Claude),
        "codex" => Some(SeatCli::Codex),
        "grok" => Some(SeatCli::Grok),
        _ => None,
    }
}

/// What the screen of a tab without a known conversation told last.
#[derive(Debug, Clone, Copy)]
pub(super) struct EarlyPrompt {
    pub at: u64,
    /// `None` once the prompt was answered.
    pub open: Option<SeatAskKind>,
}

/// What a window found on the screen of a terminal.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct ScreenAnswer {
    /// How often it has been read because the seat thread asked.
    pub count: u64,
    /// How often a window told what it asks, also without being asked.
    pub told: u64,
    /// The window draws this terminal, so it tells by itself when something changes.
    pub drawn: bool,
    prompt: Option<SeatAskKind>,
}

/// Why the screen of a terminal should be read.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct ScreenNeed {
    /// Nothing else tells what the CLI asks, or that it was answered.
    pub relies: bool,
    /// The values do not agree with what the screen told last.
    pub differs: bool,
    /// A prompt is about to appear.
    pub awaits: bool,
}

#[derive(Default)]
struct Hub {
    /// Kept per conversation, so that a question of one never shows on the next.
    facts: HashMap<ConversationKey, SeatFacts>,
    tabs: HashMap<String, ConversationKey>,
    /// A CLI can ask before it names its conversation, such as whether to trust the
    /// folder. The screen tells that once, so it is kept until the name is known.
    early: HashMap<String, EarlyPrompt>,
    screens: HashMap<String, ScreenAnswer>,
    /// Conversations that reports of a tab named while it showed another one.
    strays: HashMap<String, Vec<ConversationKey>>,
    /// Reports in the order they arrived, each with the time it did.
    queue: Vec<(ConversationKey, u64, SeatEvent)>,
    /// A thread reads the records. What is reported about a conversation then waits
    /// until its record, which is older, has been read.
    reads_records: bool,
    unread: HashSet<ConversationKey>,
    /// A window or the phone changed something the next round has to take in.
    woken: bool,
}

impl Hub {
    /// `None` for a CLI whose records are not read.
    fn facts_of(&mut self, key: &ConversationKey, at: u64) -> Option<&mut SeatFacts> {
        if !self.facts.contains_key(key) {
            let mut facts = SeatFacts::new(cli_of(&key.kind)?);
            facts.apply(at, SeatEvent::Conversation(key.id.clone()));
            self.insert(key, facts);
        }
        self.facts.get_mut(key)
    }

    fn insert(&mut self, key: &ConversationKey, facts: SeatFacts) {
        self.facts.insert(key.clone(), facts);
        if self.reads_records {
            self.unread.insert(key.clone());
        }
    }

    fn take_in(&mut self) {
        for (key, at, event) in std::mem::take(&mut self.queue) {
            if self.unread.contains(&key) {
                self.queue.push((key, at, event));
            } else if let Some(facts) = self.facts_of(&key, at) {
                facts.apply(at, event);
            }
        }
    }

    fn forget_unless_shown(&mut self, key: &ConversationKey) {
        if !self.tabs.values().any(|shown| shown == key) {
            self.facts.remove(key);
            self.unread.remove(key);
            self.queue.retain(|(waiting, ..)| waiting != key);
        }
    }

    fn note_early(&mut self, tab: &str, at: u64, event: &SeatEvent) {
        let known = self.early.get(tab).copied();
        let open = match event {
            SeatEvent::Screen { approval: true } => Some(SeatAskKind::Approval),
            SeatEvent::ScreenInput => Some(SeatAskKind::Input),
            SeatEvent::Screen { approval: false } if known.is_some() => None,
            // The prompt of a CLI that ended, or of the one before it.
            SeatEvent::Process { process, .. } => {
                if known.is_some_and(|early| process.as_ref().is_none_or(|new| (early.at as i64) < new.started_at)) {
                    self.early.remove(tab);
                }
                return;
            }
            _ => return,
        };
        if known.is_none_or(|early| early.open != open) {
            self.early.insert(tab.to_string(), EarlyPrompt { at, open });
        }
    }

    /// The screen tells a prompt once, and the CLI that asks can turn out to have a
    /// conversation of its own. So what the terminal still asks stays with the tab.
    fn keep_prompt(&mut self, tab: &str, left: &ConversationKey, replaced: bool) {
        // The other tab with this conversation may be the one that asks.
        if self.tabs.values().any(|shown| shown == left) {
            return;
        }
        if let Some((at, kind)) = self.facts.get(left).and_then(|facts| facts.prompt_on_screen(replaced)) {
            self.early.insert(tab.to_string(), EarlyPrompt { at, open: Some(kind) });
        }
        // Until its record has been read, what was reported is still waiting here.
        let waiting: Vec<_> =
            self.queue.iter().filter(|(key, ..)| key == left).map(|(_, at, event)| (*at, event.clone())).collect();
        for (at, event) in waiting {
            self.note_early(tab, at, &event);
        }
    }

    /// Another tab with this conversation may be the one that asks.
    fn asked_elsewhere(&self, tab: &str, key: &ConversationKey) -> bool {
        self.tabs.iter().any(|(other, shown)| {
            other != tab && shown == key && self.screens.get(other).is_some_and(|answer| answer.prompt.is_some())
        })
    }

    /// Without this, one that is never shown would be kept until the app ends.
    fn forget_strays(&mut self, tab: &str) {
        for key in self.strays.remove(tab).unwrap_or_default() {
            self.forget_unless_shown(&key);
        }
    }
}

#[derive(Default)]
pub struct SeatHub {
    hub: Mutex<Hub>,
    arrived: Condvar,
}

impl SeatHub {
    fn lock(&self) -> MutexGuard<'_, Hub> {
        self.hub.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The tab's conversation is known, or is another one now. Nothing happens
    /// for the same one.
    pub fn bind(&self, tab: &str, conversation: ConversationKey) {
        self.bind_locked(self.lock(), tab, conversation);
    }

    /// A hook may have identified the conversation while the file was being read.
    pub(super) fn bind_if_unknown(&self, tab: &str, conversation: ConversationKey) {
        let hub = self.lock();
        if !hub.tabs.contains_key(tab) {
            self.bind_locked(hub, tab, conversation);
        }
    }

    fn bind_locked(&self, mut hub: MutexGuard<'_, Hub>, tab: &str, conversation: ConversationKey) {
        if hub.tabs.get(tab) == Some(&conversation) {
            return;
        }
        hub.take_in();
        let now = seat_clock::now();
        let before = hub.tabs.remove(tab);
        if let Some(before) = &before {
            hub.keep_prompt(tab, before, false);
        }
        let early = hub.early.remove(tab);
        if let Some(cli) = cli_of(&conversation.kind) {
            // The CLI's process stays with the tab, also when a late report made
            // values for the next conversation already. One that another tab
            // shows has that tab's process.
            let old = before
                .as_ref()
                .filter(|old| cli_of(&old.kind) == Some(cli))
                .and_then(|old| hub.facts.get(old))
                .cloned();
            let shared = hub.tabs.values().any(|shown| *shown == conversation);
            if let (Some(facts), Some(old), false) = (hub.facts_of(&conversation, now), old, shared) {
                facts.keep_process(&old);
            }
            if let Some((at, kind)) = early.and_then(|early| Some((early.at, early.open?))) {
                let event = match kind {
                    SeatAskKind::Approval => SeatEvent::Screen { approval: true },
                    SeatAskKind::Input => SeatEvent::ScreenInput,
                };
                hub.queue.push((conversation.clone(), at, event));
            }
            hub.tabs.insert(tab.to_string(), conversation);
        }
        if let Some(before) = before {
            hub.forget_unless_shown(&before);
        }
        hub.forget_strays(tab);
        drop(hub);
        self.arrived.notify_all();
    }

    /// Hands a report to the tab's conversation. One that names another
    /// conversation goes to that one's values; only `bind` changes what a tab
    /// shows. A tab without a conversation takes no reports but what its screen asks.
    pub fn send(&self, tab: &str, conversation_id: Option<&str>, mut event: SeatEvent) {
        let at = seat_clock::now();
        if let SeatEvent::Hook(hook) = &mut event {
            hook.fired_at = hook.fired_at.map(|fired| (seat_clock::from_wall(fired.max(0) as u64) as i64).min(at as i64));
        }
        let mut hub = self.lock();
        if let Some(prompt) = asked_on_screen(&event) {
            let answer = hub.screens.entry(tab.to_string()).or_default();
            *answer = ScreenAnswer { told: answer.told + 1, prompt, ..*answer };
        }
        let Some(mut key) = hub.tabs.get(tab).cloned() else {
            hub.note_early(tab, at, &event);
            return;
        };
        if let Some(id) = conversation_id.filter(|id| !id.is_empty() && *id != key.id) {
            key.id = id.to_string();
            let strays = hub.strays.entry(tab.to_string()).or_default();
            if !strays.contains(&key) {
                strays.push(key.clone());
            }
        }
        hub.queue.push((key, at, event));
        drop(hub);
        self.arrived.notify_all();
    }

    /// The answer of a window that was asked to read a terminal. Only a difference is
    /// taken in: a prompt that a hook or the record told of does not end just because
    /// the screen does not show it. After a while the CLI's own input box in its place
    /// (`composer`) does end it.
    pub fn screen_read(&self, tab: &str, prompt: Option<SeatAskKind>, drawn: bool, composer: bool) {
        let at = seat_clock::now();
        let mut hub = self.lock();
        let answer = hub.screens.entry(tab.to_string()).or_default();
        *answer = ScreenAnswer { count: answer.count + 1, told: answer.told + 1, drawn, prompt };
        let event = match prompt {
            Some(SeatAskKind::Approval) => SeatEvent::Screen { approval: true },
            Some(SeatAskKind::Input) => SeatEvent::ScreenInput,
            None => SeatEvent::Screen { approval: false },
        };
        let Some(key) = hub.tabs.get(tab).cloned() else {
            hub.note_early(tab, at, &event);
            return;
        };
        hub.take_in();
        let facts = hub.facts.get(&key);
        let known = facts.and_then(|facts| facts.seen_on_screen(prompt.is_some()));
        let missed = composer && prompt.is_none() && facts.is_some_and(|facts| facts.missed_on_screen(at));
        if (known != prompt || missed) && (prompt.is_some() || !hub.asked_elsewhere(tab, &key)) {
            hub.queue.push((key, at, event));
            drop(hub);
            self.arrived.notify_all();
        }
    }

    pub(super) fn screen_answer(&self, tab: &str) -> ScreenAnswer {
        self.lock().screens.get(tab).copied().unwrap_or_default()
    }

    pub(super) fn screen_need(&self, tab: &str, now: u64) -> ScreenNeed {
        let mut hub = self.lock();
        hub.take_in();
        let Some(key) = hub.tabs.get(tab) else {
            return ScreenNeed { relies: true, ..ScreenNeed::default() };
        };
        let Some(facts) = hub.facts.get(key) else {
            return ScreenNeed::default();
        };
        let approval = Some(SeatAskKind::Approval);
        let told = hub.screens.get(tab).and_then(|answer| answer.prompt);
        let known = facts.seen_on_screen(false);
        // A question on the screen can be one the record told of, so only its end differs.
        let differs = (told == approval) != (known == approval) || told.is_none() && known.is_some();
        ScreenNeed {
            relies: facts.relies_on_screen(),
            differs: (differs || facts.missed_on_screen(now)) && (told == approval || !hub.asked_elsewhere(tab, key)),
            awaits: facts.awaits_screen(now),
        }
    }

    /// The tab's terminal is gone.
    pub fn close_tab(&self, tab: &str) {
        self.close_if_shown(tab, None);
    }

    /// A hook may already have bound the replacement CLI to another conversation.
    pub(super) fn close_if_shown(&self, tab: &str, previous: Option<&ConversationKey>) {
        let mut hub = self.lock();
        if previous.is_some() && hub.tabs.get(tab) != previous {
            return;
        }
        hub.take_in();
        hub.early.remove(tab);
        if previous.is_none() {
            hub.screens.remove(tab);
        }
        let Some(shown) = hub.tabs.remove(tab) else {
            return;
        };
        if previous.is_some() {
            hub.keep_prompt(tab, &shown, true);
        }
        hub.forget_unless_shown(&shown);
        hub.forget_strays(tab);
        drop(hub);
        self.arrived.notify_all();
    }

    /// What the tab's conversation is doing now, on `seat_clock`; `None` for a tab whose
    /// conversation is not read.
    #[cfg(test)]
    pub fn seat(&self, tab: &str) -> Option<Seat> {
        let mut hub = self.lock();
        hub.take_in();
        let shown = hub.tabs.get(tab).filter(|shown| !hub.unread.contains(shown))?;
        hub.facts
            .get(shown)
            .map(|facts| derive_seat(facts, seat_clock::now()))
    }

    /// From now on a thread reads the records and calls `read_now` for each.
    pub(super) fn read_records(&self) {
        self.lock().reads_records = true;
    }

    /// Returns when something was reported, or after `longest`.
    pub(super) fn wait(&self, longest: Duration) {
        let hub = self.lock();
        let idle = |hub: &mut Hub| !hub.woken && hub.queue.iter().all(|(key, ..)| hub.unread.contains(key));
        let waited = self.arrived.wait_timeout_while(hub, longest, idle);
        let (mut hub, _) = waited.unwrap_or_else(PoisonError::into_inner);
        hub.woken = false;
    }

    /// Has the next round begin now instead of half a second later.
    pub fn wake(&self) {
        self.lock().woken = true;
        self.arrived.notify_all();
    }

    pub fn shown(&self, tab: &str) -> Option<ConversationKey> {
        self.lock().tabs.get(tab).cloned()
    }

    /// Every tab something is kept for.
    pub(super) fn tabs(&self) -> Vec<String> {
        let hub = self.lock();
        let tabs: HashSet<&String> = hub.tabs.keys().chain(hub.early.keys()).chain(hub.screens.keys()).collect();
        tabs.into_iter().cloned().collect()
    }

    pub(super) fn early_prompt(&self, tab: &str) -> Option<EarlyPrompt> {
        self.lock().early.get(tab).copied()
    }

    pub(super) fn is_unread(&self, key: &ConversationKey) -> bool {
        self.lock().unread.contains(key)
    }

    /// The record has been read up to now, so what was reported since may follow.
    pub(super) fn set_read(&self, key: &ConversationKey) {
        let mut hub = self.lock();
        hub.unread.remove(key);
        hub.take_in();
    }

    /// Its record is another one now, so everything is learnt again.
    pub(super) fn forget(&self, key: &ConversationKey) {
        let mut hub = self.lock();
        hub.take_in();
        if let Some(mut facts) = cli_of(&key.kind).map(SeatFacts::new) {
            facts.apply(seat_clock::now(), SeatEvent::Conversation(key.id.clone()));
            hub.insert(key, facts);
        }
    }

    /// Lets `change` see the values of one conversation, with everything reported
    /// so far taken in.
    pub(super) fn with<R>(&self, key: &ConversationKey, change: impl FnOnce(&mut SeatFacts) -> R) -> Option<R> {
        let mut hub = self.lock();
        hub.take_in();
        hub.facts.get_mut(key).map(change)
    }
}

/// What the screen asks now, if this event is about that.
fn asked_on_screen(event: &SeatEvent) -> Option<Option<SeatAskKind>> {
    match event {
        SeatEvent::Screen { approval } => Some(approval.then_some(SeatAskKind::Approval)),
        SeatEvent::ScreenInput => Some(Some(SeatAskKind::Input)),
        _ => None,
    }
}

pub fn seat_hub() -> &'static SeatHub {
    static HUB: OnceLock<SeatHub> = OnceLock::new();
    HUB.get_or_init(SeatHub::default)
}

#[cfg(test)]
mod tests {
    use super::super::seat::SeatKind;
    use super::super::seat_event::{CliProcess, SeatHook};
    use super::*;
    use serde_json::json;

    fn codex(id: &str) -> ConversationKey {
        ConversationKey {
            kind: "codex".into(),
            id: id.into(),
            account_id: None,
        }
    }

    fn reply_begins() -> SeatEvent {
        SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_started"}}))
    }

    fn process(id: &str, started_at: i64) -> SeatEvent {
        SeatEvent::Process {
            process: Some(CliProcess { id: id.into(), started_at }),
            last_seen: None,
        }
    }

    fn kind(hub: &SeatHub, tab: &str) -> Option<SeatKind> {
        hub.seat(tab).map(|seat| seat.kind)
    }

    #[test]
    fn a_tab_takes_reports_only_once_its_conversation_is_known() {
        let hub = SeatHub::default();
        hub.send("tab", None, reply_begins());
        assert_eq!(kind(&hub, "tab"), None);
        hub.bind("tab", codex("talk"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle));
        hub.send("tab", Some("talk"), reply_begins());
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Working));
    }

    #[test]
    fn a_prompt_seen_before_the_conversation_is_known_is_kept_for_it() {
        let hub = SeatHub::default();
        let claude = |id: &str| ConversationKey { kind: "claude".into(), id: id.into(), account_id: None };
        let open = |tab: &str| hub.early_prompt(tab).map(|early| early.open);
        // An answered prompt that was never seen is none.
        hub.send("tab", None, SeatEvent::Screen { approval: false });
        assert_eq!(open("tab"), None);
        hub.send("tab", None, SeatEvent::Screen { approval: true });
        assert_eq!(open("tab"), Some(Some(SeatAskKind::Approval)));
        hub.bind("tab", claude("talk"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::NeedsAnswer));
        hub.send("tab", None, SeatEvent::Screen { approval: false });
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle));

        hub.send("answered", None, SeatEvent::ScreenInput);
        hub.send("answered", None, SeatEvent::Screen { approval: false });
        assert_eq!(open("answered"), Some(None));
        hub.bind("answered", claude("next"));
        assert_eq!(kind(&hub, "answered"), Some(SeatKind::Idle));
    }

    #[test]
    fn a_prompt_still_on_the_screen_goes_along_to_the_tabs_next_conversation() {
        let claude = |id: &str| ConversationKey { kind: "claude".into(), id: id.into(), account_id: None };
        for reads_records in [false, true] {
            let hub = SeatHub::default();
            if reads_records {
                hub.read_records();
            }
            hub.bind("tab", claude("first"));
            hub.send("tab", None, SeatEvent::Screen { approval: true });
            let next = claude("second");
            hub.bind("tab", next.clone());
            hub.set_read(&next);
            assert_eq!(kind(&hub, "tab"), Some(SeatKind::NeedsAnswer), "{reads_records}");
            hub.send("tab", None, SeatEvent::Screen { approval: false });
            assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle), "{reads_records}");
            let last = claude("third");
            hub.bind("tab", last.clone());
            hub.set_read(&last);
            assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle), "{reads_records}: it was answered");
        }

        // With two terminals in one conversation the other one may be asking.
        let hub = SeatHub::default();
        hub.bind("one", codex("both"));
        hub.bind("two", codex("both"));
        hub.send("two", None, SeatEvent::Screen { approval: true });
        hub.bind("one", codex("own"));
        assert_eq!(kind(&hub, "one"), Some(SeatKind::Idle));
        assert_eq!(kind(&hub, "two"), Some(SeatKind::NeedsAnswer));
    }

    #[test]
    fn an_early_prompt_goes_with_its_cli_and_its_tab() {
        let hub = SeatHub::default();
        let ask = || SeatEvent::Screen { approval: true };
        let seen = |tab: &str| hub.early_prompt(tab).is_some();
        hub.send("tab", None, ask());
        hub.send("tab", None, process("1:1", 1_000));
        assert!(seen("tab"), "the CLI that asks is found after its prompt");
        hub.send("tab", None, SeatEvent::Process { process: None, last_seen: None });
        assert!(!seen("tab"), "the CLI ended");
        hub.send("tab", None, ask());
        hub.send("tab", None, process("2:2", seat_clock::now() as i64 + 1_000));
        assert!(!seen("tab"), "the prompt is older than this CLI");
        hub.send("tab", None, ask());
        assert_eq!(hub.tabs(), ["tab"]);
        hub.close_tab("tab");
        assert!(!seen("tab") && hub.tabs().is_empty());
    }

    #[test]
    fn a_report_that_names_another_conversation_waits_there_until_the_tab_shows_it() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("first"));
        hub.send("tab", Some("second"), reply_begins());
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle));
        hub.bind("tab", codex("second"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Working));
    }

    #[test]
    fn binding_the_same_conversation_again_keeps_its_values() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("talk"));
        hub.send("tab", None, reply_begins());
        hub.bind("tab", codex("talk"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Working));
    }

    #[test]
    fn the_next_conversation_of_a_tab_keeps_the_process_and_nothing_else() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("first"));
        hub.send("tab", None, process("one", 0));
        hub.send("tab", None, reply_begins());
        hub.bind("tab", codex("second"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Idle));
        hub.send("tab", None, reply_begins());
        let later = seat_clock::now() as i64 + 60_000;
        hub.send("tab", None, process("two", later));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Cut), "the first process was still known");
    }

    #[test]
    fn a_late_report_about_the_next_conversation_does_not_lose_the_process() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("first"));
        hub.send("tab", None, process("one", 0));
        hub.send("tab", Some("second"), reply_begins());
        hub.bind("tab", codex("second"));
        let later = seat_clock::now() as i64 + 60_000;
        hub.send("tab", None, process("two", later));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Cut), "the first process was not known");
    }

    #[test]
    fn what_no_tab_shows_is_forgotten_when_the_tab_moves_on_or_closes() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("first"));
        hub.send("tab", Some("late"), reply_begins());
        hub.bind("tab", codex("second"));
        assert_eq!(hub.lock().facts.len(), 1);
        hub.send("tab", Some("first"), reply_begins());
        hub.close_tab("tab");
        assert!(hub.lock().facts.is_empty());
    }

    #[test]
    fn a_closed_tab_is_forgotten_unless_another_shows_its_conversation() {
        let hub = SeatHub::default();
        hub.bind("one", codex("talk"));
        hub.bind("two", codex("talk"));
        hub.send("one", None, reply_begins());
        hub.close_tab("one");
        assert_eq!(kind(&hub, "one"), None);
        assert_eq!(kind(&hub, "two"), Some(SeatKind::Working));
        hub.close_tab("two");
        hub.bind("two", codex("talk"));
        assert_eq!(kind(&hub, "two"), Some(SeatKind::Idle));
    }

    #[test]
    fn reports_wait_until_the_older_record_has_been_read() {
        let hub = SeatHub::default();
        hub.read_records();
        hub.bind("tab", codex("talk"));
        hub.send("tab", None, reply_begins());
        assert_eq!(kind(&hub, "tab"), None);
        hub.with(&codex("talk"), |facts| {
            facts.apply(1, SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "x"}})));
        });
        hub.set_read(&codex("talk"));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Working));
    }

    #[test]
    fn a_conversation_named_with_and_without_its_account_is_one() {
        let hub = SeatHub::default();
        let claude = |kind: &str, account: Option<&str>| ConversationKey {
            kind: kind.into(),
            id: "talk".into(),
            account_id: account.map(str::to_string),
        };
        hub.bind("tab", claude("claude", None));
        hub.send("tab", None, SeatEvent::Hook(SeatHook { event: "UserPromptSubmit".into(), ..SeatHook::default() }));
        hub.bind("tab", claude("claude-codex", Some("two")));
        assert_eq!(kind(&hub, "tab"), Some(SeatKind::Working));
        assert_ne!(claude("claude", None), ConversationKey { kind: "codex".into(), ..claude("claude", None) });
    }

    #[test]
    fn a_cli_whose_records_are_not_read_has_no_seat() {
        let hub = SeatHub::default();
        hub.bind("tab", codex("talk"));
        hub.bind("tab", ConversationKey { kind: "hermes".into(), ..codex("other") });
        hub.send("tab", None, reply_begins());
        assert_eq!(kind(&hub, "tab"), None);
    }
}
