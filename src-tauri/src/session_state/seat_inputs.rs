//! What the windows and the phone tell the backend about conversations: which tabs
//! exist, who asked for whom, what has been opened, marked as done or put to sleep.
//! `Seat` needs these, and only the outside knows them.
//!
//! Conversations are named by the CLI's own id, so a mark survives a restart and
//! does not move to the next conversation of the same tab.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

/// One tab as its window knows it. Tabs without a running terminal are listed too.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatTab {
    /// The tab itself, which keeps its name when another terminal opens in it.
    pub tab_id: String,
    /// The tab's terminal id, the same as `FeedSession::session_id`.
    pub session_id: String,
    pub agent_kind: Option<String>,
    pub agent_session_id: Option<String>,
    pub account_id: Option<String>,
    /// The tab whose conversation asked for this one. It can be in another window,
    /// or closed by now.
    pub parent_tab_id: Option<String>,
    /// The conversation that asked, if known. Its tab can show another one by now.
    #[serde(default)]
    pub parent_agent_session_id: Option<String>,
    pub dormant: bool,
    /// The user wrote to this tab, so it counts as an ordinary conversation.
    pub human_wrote: bool,
}

/// What only the outside knows about one conversation, ready for `derive_seat`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SeatContext {
    /// Whether the tab has been listed yet. Until then nobody knows who asked for
    /// whom, and nothing is shown as "needs review".
    pub listed: bool,
    /// Another conversation asked for this one and the user has not written to it.
    pub child: bool,
    /// How many tabs this conversation asked for are still running.
    pub child_tabs: u32,
    pub opened_at: Option<u64>,
    pub done_at: Option<u64>,
    /// Only marks handed over by an old window are dated against the record.
    pub brought: bool,
    /// Two clicks can have the same wall time.
    pub done_change: u64,
    /// "Do not show again" was chosen for a conversation that was cut off.
    pub dismissed: bool,
    pub dormant: bool,
    /// The conversation itself says how it is doing. Then nothing is said about it
    /// before that has been read; a shell is judged by its terminal right away.
    pub readable: bool,
}

/// CLIs whose records or screen this app knows how to read.
pub fn is_readable(agent_kind: &str) -> bool {
    matches!(agent_kind, "claude" | "claude-codex" | "codex" | "grok" | "gemini" | "agy")
}

/// What the user did with conversations, by the CLI's own ids.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct UserMarks {
    pub opened_at: BTreeMap<String, u64>,
    pub done_at: BTreeMap<String, u64>,
    /// A window hands the same mark over after every restart, even after a tab
    /// has moved on to another conversation.
    pub received_done: BTreeSet<(String, u64)>,
    /// Conversation to source tab, only for marks brought from an earlier version.
    pub brought_by: BTreeMap<String, String>,
    pub dismissed: BTreeSet<String>,
    /// Session ids holding marks until their conversation is known.
    pub unnamed: BTreeSet<String>,
}

#[derive(Debug, Default)]
pub struct SeatInputs {
    tabs_by_window: HashMap<String, Vec<SeatTab>>,
    next_list: u64,
    pending_lists: HashMap<String, u64>,
    user: UserMarks,
    /// Everything counts as opened at this time at the latest.
    all_opened_at: Option<u64>,
    /// Local actions, including undo, take precedence over a delayed restore.
    done_changes: HashMap<String, u64>,
    /// Counts what the user did, so that it can be saved at once.
    changes: u64,
}

impl SeatInputs {
    /// The link to the human's messages may finish out of order or after closure.
    pub fn begin_list(&mut self, window: &str) -> u64 {
        self.next_list += 1;
        self.pending_lists.insert(window.to_string(), self.next_list);
        self.next_list
    }

    pub fn finish_list(&mut self, window: &str, number: u64, tabs: Vec<SeatTab>) -> bool {
        if self.pending_lists.get(window) != Some(&number) {
            return false;
        }
        self.pending_lists.remove(window);
        self.set_tabs(window, tabs)
    }

    /// Replaces the list of one window. Returns whether anything changed.
    pub fn set_tabs(&mut self, window: &str, tabs: Vec<SeatTab>) -> bool {
        if self.tabs_by_window.get(window) == Some(&tabs) {
            return false;
        }
        self.tabs_by_window.insert(window.to_string(), tabs);
        true
    }

    /// `name` is what the marks of the tab's conversation are kept under. `is_running`
    /// answers for another tab: working, background work or an open question. `shows`
    /// names the conversation of a tab, if known sooner than its window tells.
    pub fn context(
        &self,
        session_id: &str,
        name: &str,
        is_running: impl Fn(&str) -> bool,
        shows: impl Fn(&str) -> Option<String>,
    ) -> SeatContext {
        let Some(tab) = self.tabs().find(|tab| tab.session_id == session_id) else {
            return SeatContext::default();
        };
        let asked = |parent: &SeatTab, child: &SeatTab| {
            child.parent_tab_id.as_ref() == Some(&parent.tab_id)
                && child.parent_agent_session_id.as_ref().is_none_or(|asker| {
                    let shown = shows(&parent.session_id).or_else(|| parent.agent_session_id.clone());
                    shown.is_none_or(|shown| shown == *asker)
                })
        };
        let asked_by_open_tab = tab.parent_tab_id.is_some() && self.tabs().any(|other| asked(other, tab));
        SeatContext {
            listed: true,
            child: asked_by_open_tab && !tab.human_wrote,
            child_tabs: self
                .tabs()
                .filter(|other| asked(tab, other))
                .filter(|other| is_running(&other.session_id))
                .count() as u32,
            opened_at: self.opened_at(name),
            done_at: self.done_at(name),
            brought: self.user.brought_by.contains_key(name),
            done_change: self.done_change(name),
            dismissed: self.is_dismissed(name),
            dormant: tab.dormant,
            readable: tab.agent_kind.as_deref().is_some_and(is_readable),
        }
    }

    /// What the marks of a tab's conversation are kept under: the conversation, or
    /// the tab when it has none. `shown` is what the hub knows sooner than a window.
    pub fn name_of(&self, session_id: &str, shown: Option<String>) -> Option<String> {
        shown.or_else(|| {
            let tab = self.tabs().find(|tab| tab.session_id == session_id)?;
            tab.agent_session_id.clone().filter(|id| !id.is_empty())
        })
    }

    pub fn drop_window(&mut self, window: &str) -> bool {
        self.pending_lists.remove(window);
        self.tabs_by_window.remove(window).is_some()
    }

    pub fn tabs(&self) -> impl Iterator<Item = &SeatTab> {
        self.tabs_by_window.values().flatten()
    }

    /// The last call counts, also when the PC's clock was set back since.
    pub fn mark_opened(&mut self, agent_session_id: &str, at: u64) {
        self.user.opened_at.insert(agent_session_id.to_string(), at);
        self.changes += 1;
    }

    pub fn opened_at(&self, agent_session_id: &str) -> Option<u64> {
        self.user.opened_at.get(agent_session_id).copied().or(self.all_opened_at)
    }

    /// The window keeps a copy under its stable tab id for a possible downgrade.
    pub fn mark_done(&mut self, tab: &str, name: &str, at: Option<u64>, now: u64) {
        if let Some(old) = self.done_at(name).filter(|_| at.is_none()) {
            self.user.received_done.insert((tab.to_string(), old));
        }
        self.user.received_done.insert((tab.to_string(), at.unwrap_or(now)));
        self.set_done(name, at);
        self.done_changes.insert(name.to_string(), self.changes);
    }

    pub fn bring_done(&mut self, tab: &str, name: &str, at: u64) {
        if !self.user.received_done.insert((tab.to_string(), at)) {
            return;
        }
        if self.done_changes.contains_key(name) {
            self.changes += 1;
            return;
        }
        self.set_done(name, Some(at));
        self.user.brought_by.insert(name.to_string(), tab.to_string());
    }

    pub(super) fn set_done(&mut self, name: &str, at: Option<u64>) {
        self.changes += 1;
        self.user.brought_by.remove(name);
        match at {
            Some(at) => drop(self.user.done_at.insert(name.to_string(), at)),
            None => drop(self.user.done_at.remove(name)),
        }
    }

    pub fn done_at(&self, name: &str) -> Option<u64> {
        self.user.done_at.get(name).copied()
    }

    fn done_change(&self, name: &str) -> u64 {
        self.done_changes.get(name).copied().unwrap_or_default()
    }

    pub(super) fn clear_if_unchanged(&mut self, name: &str, at: u64, change: u64) {
        if self.done_at(name) == Some(at) && self.done_change(name) == change {
            self.set_done(name, None);
        }
    }

    /// "Do not show again" for conversations that were cut off.
    pub fn dismiss(&mut self, agent_session_ids: impl IntoIterator<Item = String>) -> bool {
        let before = self.user.dismissed.len();
        self.user.dismissed.extend(agent_session_ids);
        self.changes += 1;
        self.user.dismissed.len() != before
    }

    pub fn changes(&self) -> u64 {
        self.changes
    }

    /// The tab's conversation is not known yet, so its marks are kept under the tab.
    /// A shell never gets one, and then they just stay there.
    pub fn keep_for(&mut self, tab: &str) {
        self.user.unnamed.insert(tab.to_string());
    }

    /// Now it is known, and gets what the user did with the tab.
    pub fn adopt(&mut self, tab: &str, name: &str) {
        if !self.user.unnamed.remove(tab) {
            return;
        }
        self.changes += 1;
        if let Some(at) = self.user.opened_at.remove(tab) {
            self.user.opened_at.insert(name.to_string(), at);
        }
        let done = self.user.done_at.remove(tab);
        let brought = self.user.brought_by.remove(tab);
        let change = self.done_changes.remove(tab);
        if (done.is_none() && change.is_none()) || change.unwrap_or_default() < self.done_change(name) {
            return;
        }
        self.set_done(name, done);
        if let Some(source) = brought {
            self.user.brought_by.insert(name.to_string(), source);
        } else {
            self.done_changes.insert(name.to_string(), change.unwrap_or(self.changes));
        }
    }

    pub fn is_dismissed(&self, agent_session_id: &str) -> bool {
        self.user.dismissed.contains(agent_session_id)
    }

    /// A window can report before the file is readable. Discard its duplicates
    /// before merging the saved conversations, even if the phone cleared one.
    pub fn restore(&mut self, all_opened_at: u64, mut marks: UserMarks) {
        self.all_opened_at = Some(all_opened_at);
        for (id, at) in marks.opened_at {
            self.user.opened_at.entry(id).or_insert(at);
        }
        self.user.brought_by.retain(|id, tab| {
            if let Some(at) = self.user.done_at.get(id) {
                if marks.received_done.contains(&(tab.clone(), *at)) {
                    self.user.done_at.remove(id);
                    return false;
                }
            }
            true
        });
        for (id, at) in marks.done_at {
            if !self.done_changes.contains_key(&id) && !self.user.done_at.contains_key(&id) {
                if let Some(tab) = marks.brought_by.remove(&id) {
                    self.user.brought_by.insert(id.clone(), tab);
                }
                self.user.done_at.insert(id, at);
            }
        }
        self.user.received_done.extend(marks.received_done);
        self.user.unnamed.extend(marks.unnamed);
        self.user.dismissed.extend(marks.dismissed);
    }

    pub fn marks(&self) -> UserMarks {
        self.user.clone()
    }
}

static INPUTS: OnceLock<Mutex<SeatInputs>> = OnceLock::new();

pub(super) fn input_store() -> &'static Mutex<SeatInputs> {
    INPUTS.get_or_init(Mutex::default)
}

pub fn seat_inputs() -> MutexGuard<'static, SeatInputs> {
    input_store().lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str) -> SeatTab {
        SeatTab {
            tab_id: format!("tab-{id}"),
            session_id: id.into(),
            agent_kind: Some("claude".into()),
            agent_session_id: Some(format!("{id}-talk")),
            account_id: None,
            parent_tab_id: None,
            parent_agent_session_id: None,
            dormant: false,
            human_wrote: false,
        }
    }

    fn unknown(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn each_window_keeps_its_own_list_and_says_when_it_changed() {
        let mut inputs = SeatInputs::default();
        assert!(inputs.set_tabs("main", vec![tab("a")]));
        assert!(!inputs.set_tabs("main", vec![tab("a")]));
        assert!(inputs.set_tabs("window-2", vec![tab("b")]));
        assert_eq!(inputs.tabs().count(), 2);
        assert!(inputs.drop_window("window-2"));
        assert_eq!(inputs.tabs().count(), 1);
    }

    #[test]
    fn a_context_counts_running_children_and_reads_the_marks_of_the_conversation() {
        let mut inputs = SeatInputs::default();
        assert_eq!(inputs.context("a", "a-talk", |_| true, unknown), SeatContext::default());
        let child = |id: &str, human_wrote: bool| SeatTab {
            parent_tab_id: Some("tab-a".into()),
            human_wrote,
            ..tab(id)
        };
        inputs.set_tabs("main", vec![tab("a")]);
        inputs.set_tabs("window-2", vec![child("b", false), child("c", true)]);
        inputs.mark_opened("a-talk", 20);
        inputs.set_done("a-talk", Some(30));
        let parent = inputs.context("a", "a-talk", |id| id == "b", unknown);
        assert_eq!(
            parent,
            SeatContext {
                listed: true,
                readable: true,
                child_tabs: 1,
                opened_at: Some(20),
                done_at: Some(30),
                ..SeatContext::default()
            }
        );
        assert!(inputs.context("b", "b-talk", |_| false, unknown).child, "asked by a tab of another window");
        assert!(!inputs.context("c", "c-talk", |_| false, unknown).child, "the user wrote to it");
        inputs.drop_window("main");
        assert!(!inputs.context("b", "b-talk", |_| false, unknown).child, "nobody is left to take the result");
    }

    #[test]
    fn a_tab_asks_only_for_the_conversation_it_showed_then() {
        let mut inputs = SeatInputs::default();
        let child = SeatTab {
            parent_tab_id: Some("tab-a".into()),
            parent_agent_session_id: Some("a-talk".into()),
            ..tab("b")
        };
        inputs.set_tabs("main", vec![tab("a")]);
        inputs.set_tabs("window-2", vec![child]);
        let seen = |shown: Option<&str>| {
            let shows = |id: &str| shown.filter(|_| id == "a").map(str::to_string);
            (inputs.context("b", "b-talk", |_| false, shows).child, inputs.context("a", "x", |_| true, shows).child_tabs)
        };
        assert_eq!(seen(None), (true, 1), "the window names the conversation that asked");
        assert_eq!(seen(Some("a-talk")), (true, 1));
        assert_eq!(seen(Some("next")), (false, 0), "another conversation is in that tab now");
    }

    #[test]
    fn the_last_opening_counts_also_after_the_clock_was_set_back() {
        let mut inputs = SeatInputs::default();
        inputs.restore(5, UserMarks { opened_at: BTreeMap::from([("talk".into(), 20)]), ..UserMarks::default() });
        inputs.mark_opened("talk", 10);
        assert_eq!((inputs.opened_at("talk"), inputs.opened_at("other")), (Some(10), Some(5)));
        inputs.restore(5, UserMarks { opened_at: BTreeMap::from([("talk".into(), 20)]), ..UserMarks::default() });
        assert_eq!(inputs.opened_at("talk"), Some(10), "what a window said already stays");
    }

    #[test]
    fn a_mark_kept_by_a_window_does_not_undo_what_the_user_did_since() {
        let mut inputs = SeatInputs::default();
        inputs.bring_done("a", "talk", 50);
        assert_eq!(inputs.done_at("talk"), Some(50), "0.91.4 left it");
        inputs.mark_done("a", "talk", None, 60);
        inputs.bring_done("a", "talk", 50);
        assert_eq!(inputs.done_at("talk"), None, "the phone took it away");
        let mut later = SeatInputs::default();
        later.restore(1, inputs.marks());
        later.bring_done("a", "talk", 50);
        assert_eq!(later.done_at("talk"), None, "also after a restart");
        later.mark_done("a", "talk", Some(40), 40);
        assert_eq!(later.done_at("talk"), Some(40), "the user counts, whatever the clock says");
    }

    #[test]
    fn a_phone_undo_after_the_clock_went_back_survives_restarting_the_pc() {
        let noon = 12 * 3_600_000;
        let earlier = noon - 55 * 60_000;
        let mut first = SeatInputs::default();
        first.mark_done("tab", "talk", Some(noon), noon);
        first.mark_done("tab", "talk", None, earlier);
        let mut next = SeatInputs::default();
        next.restore(1, first.marks());
        next.bring_done("tab", "talk", noon);
        assert_eq!(next.done_at("talk"), None);
        next.bring_done("tab", "talk", earlier - 1);
        assert_eq!(next.done_at("talk"), Some(earlier - 1), "an unseen pair is independent of wall time");
        next.bring_done("tab", "talk", noon);
        assert_eq!(next.done_at("talk"), Some(earlier - 1), "all received pairs are remembered");
    }

    #[test]
    fn marks_made_before_the_conversation_is_known_go_to_it() {
        let mut inputs = SeatInputs::default();
        inputs.keep_for("pty");
        inputs.mark_opened("pty", 10);
        inputs.mark_done("a", "pty", Some(11), 11);
        inputs.adopt("pty", "talk");
        assert_eq!((inputs.opened_at("talk"), inputs.done_at("talk")), (Some(10), Some(11)));
        assert_eq!((inputs.opened_at("pty"), inputs.done_at("pty")), (None, None));
        inputs.mark_opened("pty", 20);
        inputs.adopt("pty", "next");
        assert_eq!(inputs.opened_at("next"), None, "once is enough");
        inputs.mark_done("a", "later", None, 30);
        inputs.keep_for("pty");
        inputs.bring_done("a", "pty", 25);
        inputs.adopt("pty", "later");
        assert_eq!(inputs.done_at("later"), None, "what the user did last counts");
    }

    #[test]
    fn a_conversation_is_named_by_the_hub_or_else_by_its_window() {
        let mut inputs = SeatInputs::default();
        inputs.set_tabs("main", vec![tab("a"), SeatTab { agent_session_id: None, ..tab("b") }]);
        assert_eq!(inputs.name_of("a", Some("next".into())).as_deref(), Some("next"));
        assert_eq!(inputs.name_of("a", None).as_deref(), Some("a-talk"));
        assert_eq!((inputs.name_of("b", None), inputs.name_of("gone", None)), (None, None));
    }

    #[test]
    fn a_done_mark_can_be_taken_away_and_a_dismissal_reports_only_real_changes() {
        let mut inputs = SeatInputs::default();
        inputs.set_done("talk", Some(5));
        assert_eq!(inputs.done_at("talk"), Some(5));
        inputs.set_done("talk", None);
        assert_eq!(inputs.done_at("talk"), None);
        assert!(inputs.dismiss(["talk".to_string()]));
        assert!(!inputs.dismiss(["talk".to_string()]));
        assert!(inputs.is_dismissed("talk"));
    }
}
