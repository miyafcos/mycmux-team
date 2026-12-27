use super::placement::{Place, RecoveryTab, Tab};
use super::protocol::Preferences;
use super::slots::{AgentKind, ChildSlot, SessionId};
use super::transcript;
use super::trial::{durable_replace, is_link, open_record};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// The ledger's own version (DESIGN-C3 §3.2). The folder keeps its name `v1`: that is where it
/// lives, not what it holds. Keep the original bytes of versions 1 and 2 before saving version 3.
const VERSION: u32 = 3;
/// A ledger that holds claude-codex rows. A version without that agent then says a newer mycmux wrote the
/// ledger, instead of failing to read it.
const CLAUDE_CODEX_VERSION: u32 = 4;
const PRE_V3_LEDGER: &str = "ledger.pre-v3.json";
const MAX_RECORD_BYTES: u64 = 8 * 1024 * 1024;
/// The closed tabs kept for reopening; past this the oldest leave the ledger with their
/// conversations and transcripts (DESIGN-C3 §3.3, R3-007). 0.91.3 kept them all, so this is only
/// a bound that keeps the ledger under `MAX_RECORD_BYTES`, not one that everyday use reaches.
pub(super) const CLOSED_TABS_KEPT: usize = 1000;
/// The most conversations open at once. Closed ones have their own bound and do not count, so
/// closing one always makes room.
const MAX_OPEN_CONVERSATIONS: usize = 512;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum CodexHome {
    Terminal,
    Dedicated,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Conversation {
    pub tab: Uuid,
    pub allocation: Uuid,
    pub place: Place,
    pub cwd: PathBuf,
    pub preferences: Preferences,
    pub agent: AgentKind,
    /// Only an explicit terminal home permits a Codex writer. Other agents omit this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_home: Option<CodexHome>,
    /// The port's id for the conversation; none while it is being started.
    pub session: Option<SessionId>,
    pub draft: String,
    /// Last bound login generation. Used for Codex's live writer, never to hide a saved tab.
    pub account: Uuid,
    pub archived: bool,
}

impl Conversation {
    pub(super) fn legacy_codex(&self) -> bool {
        self.agent == AgentKind::Codex && self.codex_home != Some(CodexHome::Terminal)
    }

    /// The Codex thread of a Codex conversation, once it has one. Another agent's conversation has
    /// none, whatever its record says (review F-03).
    pub(super) fn thread(&self) -> Option<Uuid> {
        if self.agent != AgentKind::Codex { return None; }
        self.session.as_ref().and_then(SessionId::codex)
    }
}

/// One agent's account as the ledger knows it (DESIGN-C3 §3.1).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountState {
    /// The generation: a new id whenever the agent's account may have changed.
    pub account: Uuid,
    /// Codex only: the current child confirmed a usable account or an anonymous provider.
    pub verified: bool,
    /// A switch of the agent's account is under way, or for Codex ended without knowing whether
    /// the account changed (cleared by Codex's account check). Another agent's mark left by a
    /// crash is resolved at the next start (DESIGN-C3 §3.1, R3-009).
    pub switch_uncertain: bool,
}

impl AccountState {
    fn fresh() -> Self {
        Self { account: Uuid::new_v4(), verified: false, switch_uncertain: false }
    }

    fn unswitched() -> Self {
        Self { account: Uuid::from_u128(0x636c_6175_6465_2d63_6f64_6578_0000_0001), verified: false, switch_uncertain: false }
    }

    fn is_unswitched(&self) -> bool {
        *self == Self::unswitched()
    }
}

/// Every agent always has an entry, so no lookup can miss.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Accounts {
    pub codex: AccountState,
    pub gemini: AccountState,
    pub grok: AccountState,
    pub claude: AccountState,
    /// claude-codex signs in through its own launcher, which mycmux never switches. It stays as it is and is
    /// then not written, so a version without the agent still reads the accounts.
    #[serde(rename = "claude-codex", default = "AccountState::unswitched", skip_serializing_if = "AccountState::is_unswitched")]
    pub claude_codex: AccountState,
}

impl Accounts {
    fn fresh() -> Self {
        Self {
            codex: AccountState::fresh(),
            gemini: AccountState::fresh(),
            grok: AccountState::fresh(),
            claude: AccountState::fresh(),
            claude_codex: AccountState::unswitched(),
        }
    }

    pub(super) fn get(&self, agent: AgentKind) -> &AccountState {
        match agent {
            AgentKind::Codex => &self.codex,
            AgentKind::Gemini => &self.gemini,
            AgentKind::Grok => &self.grok,
            AgentKind::Claude => &self.claude,
            AgentKind::ClaudeCodex => &self.claude_codex,
        }
    }

    pub(super) fn get_mut(&mut self, agent: AgentKind) -> &mut AccountState {
        match agent {
            AgentKind::Codex => &mut self.codex,
            AgentKind::Gemini => &mut self.gemini,
            AgentKind::Grok => &mut self.grok,
            AgentKind::Claude => &mut self.claude,
            AgentKind::ClaudeCodex => &mut self.claude_codex,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct ChildIntent {
    pub operation: Uuid,
    pub generation: Uuid,
    pub phase: Phase,
    pub targets: Vec<Uuid>,
    pub boot_session: Option<Uuid>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) enum Phase {
    Prepared,
    Spawning,
    Observed { pid: u32, birth: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct CloseRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<ClosedDisplay>,
    pub window: String,
    pub targets: Vec<Tab>,
    pub trial_tabs: Vec<Uuid>,
    #[serde(default)]
    pub trial_results: Vec<super::close::TrialTarget>,
    #[serde(default)]
    pub recovery: Vec<RecoveryTab>,
    #[serde(default)]
    pub recovery_order: Option<u64>,
    pub stopped: Vec<String>,
    pub waiting: Option<String>,
    pub refused: Option<String>,
}

impl CloseRecord {
    pub(super) fn recoverable(&self) -> impl DoubleEndedIterator<Item = &RecoveryTab> {
        self.recovery.iter().filter(|row| row.reopen_id.is_some()
            && row.tab["tab_id"].as_str().is_some_and(|id| self.stopped.iter().any(|stopped| stopped == id)))
    }

    pub(super) fn awaiting_stop_of(&self, tabs: &[Tab]) -> bool {
        self.waiting.as_ref().and_then(|waiting| self.targets.iter().find(|tab| &tab.id == waiting))
            .is_some_and(|waiting| tabs.iter().any(|tab| tab.session_id == waiting.session_id))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct ClosedTab {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<ClosedDisplay>,
    pub window: String,
    pub tab: Uuid,
    pub order: u64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ClosedFrom {
    #[default]
    Button,
    Key,
    Sweep,
    Command,
    Window,
}

/// Optional so a ledger written before the closed-tab list is still readable.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClosedDisplay {
    closed_at: u64,
    from: ClosedFrom,
    workspace_name: String,
    ordinal: Option<usize>,
}

impl ClosedDisplay {
    pub(super) fn new(from: ClosedFrom, workspace_name: String, ordinal: Option<usize>) -> Self {
        let closed_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default().as_millis() as u64;
        Self { closed_at, from, workspace_name, ordinal }
    }
}

impl ClosedTab {
    fn projection(&self, row: &Conversation) -> serde_json::Value {
        serde_json::json!({
            "tabId": self.tab, "place": row.place, "order": self.order.to_string(), "sourceWindow": self.window,
            "agent": row.agent, "hasSession": row.session.is_some(), "display": self.display,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Data {
    version: u32,
    pub accounts: Accounts,
    /// The children mycmux started, by slot (DESIGN-C3 §3.2).
    pub children: BTreeMap<ChildSlot, ChildIntent>,
    pub conversations: BTreeMap<Uuid, Conversation>,
    pub closes: BTreeMap<Uuid, CloseRecord>,
    pub close_order: u64,
    pub closed_tabs: BTreeMap<Uuid, ClosedTab>,
}

impl super::Coordinator {
    pub(crate) fn closed_layout_tabs(&self) -> BTreeMap<String, crate::db::storage::LayoutTrialTab> {
        let state = self.lock();
        let Some(data) = state.store.as_ref().and_then(|store| store.view().ok()) else { return BTreeMap::new(); };
        data.closed_tabs.values().filter_map(|entry| {
            let row = data.conversations.get(&entry.tab).filter(|row| row.archived)?;
            Some((entry.tab.to_string(), crate::db::storage::LayoutTrialTab {
                tab_id: entry.tab.to_string(), order: entry.order.to_string(),
                workspace_id: row.place.workspace_id.clone(), pane_id: row.place.pane_id.clone(),
            }))
        }).collect()
    }
}

impl Data {
    /// A live writer can receive usage only for the current, confirmed generation.
    pub(super) fn active_account(&self, agent: AgentKind) -> Option<Uuid> {
        let state = self.accounts.get(agent);
        (!state.switch_uncertain).then_some(state.account)
    }

    pub(super) fn claude_port_agent(&self, tab: Uuid) -> AgentKind {
        self.conversations.get(&tab).map(|row| row.agent).filter(|agent| agent.claude_port())
            .unwrap_or(AgentKind::Claude)
    }

    /// Why a new conversation of `agent` may not start: its account generation is unknown, or
    /// for Codex the account check has not passed. Another agent's state never refuses it
    /// (DESIGN-C3 §3.1).
    pub(super) fn start_refusal(&self, agent: AgentKind) -> Option<&'static str> {
        let state = self.accounts.get(agent);
        (state.switch_uncertain || agent == AgentKind::Codex && !state.verified)
            .then_some("trial_account_switch_unconfirmed")
    }

    /// The shared child has confirmed it can use the current login.
    pub(super) fn confirm_account(&mut self) {
        let codex = &mut self.accounts.codex;
        if codex.switch_uncertain {
            codex.account = Uuid::new_v4();
            codex.switch_uncertain = false;
        }
        codex.verified = true;
    }

    /// The shared Codex app-server's record.
    pub(super) fn codex_child(&self) -> Option<&ChildIntent> {
        self.children.get(&ChildSlot::CODEX)
    }

    pub(super) fn codex_child_mut(&mut self) -> Option<&mut ChildIntent> {
        self.child_mut(ChildSlot::CODEX)
    }

    pub(super) fn set_codex_child(&mut self, child: Option<ChildIntent>) {
        self.set_child(ChildSlot::CODEX, child);
    }

    /// The record of the child in `slot` (C3a step 4: Gemini's and Grok's children are written by slot).
    pub(super) fn child_mut(&mut self, slot: ChildSlot) -> Option<&mut ChildIntent> {
        self.children.get_mut(&slot)
    }

    /// Records the child in `slot`, or drops its record.
    pub(super) fn set_child(&mut self, slot: ChildSlot, child: Option<ChildIntent>) {
        match child {
            Some(child) => { self.children.insert(slot, child); }
            None => { self.children.remove(&slot); }
        }
    }

    /// Removes the oldest closed tabs past `keep`, with their conversations, and returns them. A
    /// conversation a close record or a child still names is passed over (DESIGN-C3 §3.3, C3g step 7).
    pub(super) fn prune_closed(&mut self, keep: usize) -> Vec<Uuid> {
        let mut oldest: Vec<(u64, Uuid)> = self.closed_tabs.values().map(|row| (row.order, row.tab)).collect();
        oldest.sort_unstable();
        let mut excess = self.closed_tabs.len().saturating_sub(keep);
        let mut removed = Vec::new();
        for (_, tab) in oldest {
            if excess == 0 { break; }
            let named = self.closes.values().any(|close| close.trial_tabs.contains(&tab)
                || close.trial_results.iter().any(|row| row.tab_id == tab))
                || self.children.values().any(|child| child.targets.contains(&tab));
            if named { continue; }
            self.closed_tabs.remove(&tab);
            self.conversations.remove(&tab);
            removed.push(tab);
            excess -= 1;
        }
        removed
    }

    fn stamp_version(&mut self) {
        let claude_codex = self.conversations.values().any(|row| row.agent == AgentKind::ClaudeCodex)
            || self.children.keys().any(|slot| slot.agent == AgentKind::ClaudeCodex);
        self.version = if claude_codex { CLAUDE_CODEX_VERSION } else { VERSION };
    }

    /// Whether one more conversation can be started.
    pub(super) fn has_room(&self) -> bool {
        self.conversations.values().filter(|row| !row.archived).count() < MAX_OPEN_CONVERSATIONS
    }

    pub(super) fn next_close_order(&mut self) -> Result<u64, &'static str> {
        self.close_order = self.close_order.checked_add(1).ok_or("trial_close_capacity")?;
        Ok(self.close_order)
    }

    pub(super) fn closed_head(&self) -> Option<&ClosedTab> {
        self.closed_tabs.values().filter(|row|
            self.conversations.get(&row.tab).is_some_and(|conversation| conversation.archived))
            .max_by_key(|row| row.order)
    }

    /// A selected row may be older than the head. Its exact generation and source must still match.
    pub(super) fn restore_closed(&mut self, source: &str, tab: Uuid, order: u64, place: Place) -> Result<(), &'static str> {
        if !self.closed_tabs.get(&tab).is_some_and(|row| row.tab == tab && row.order == order && row.window == source) {
            return Err("trial_closed_tab_changed");
        }
        self.reopen_archived(tab, place)
    }

    pub(super) fn restore_layout_tab(
        &mut self, tab: Uuid, order: u64, source: &Place, place: Place,
    ) -> Result<(), &'static str> {
        if !self.closed_tabs.get(&tab).is_some_and(|entry| entry.order == order)
            || !self.conversations.get(&tab).is_some_and(|row| &row.place == source)
        {
            return Err("trial_closed_tab_changed");
        }
        if !self.has_room() { return Err("trial_close_capacity"); }
        if self.children.values().any(|child| child.targets.contains(&tab)) {
            return Err("trial_process_unconfirmed");
        }
        self.reopen_archived(tab, place)
    }

    fn reopen_archived(&mut self, tab: Uuid, place: Place) -> Result<(), &'static str> {
        if !self.conversations.get(&tab).is_some_and(|record| record.archived) {
            return Err("trial_closed_tab_changed");
        }
        if self.codex_child().is_some_and(|child| child.targets.contains(&tab)) {
            return Err("trial_process_unconfirmed");
        }
        let record = self.conversations.get_mut(&tab).ok_or("trial_closed_tab_changed")?;
        record.place = place;
        record.archived = false;
        self.closed_tabs.remove(&tab);
        Ok(())
    }

    pub(super) fn recovery_head(&self) -> Option<(Uuid, u64, &RecoveryTab)> {
        self.closes.iter().filter_map(|(operation, record)| {
            let order = record.recovery_order?;
            let target = record.recoverable().next_back()?;
            Some((*operation, order, target))
        }).max_by_key(|(_, order, _)| *order)
    }

    pub(super) fn recovery_insert_index(&self, operation: Uuid, snapshot: &RecoveryTab) -> usize {
        let missing_before = self.closes.get(&operation).map_or(0, |record| record.recoverable()
            .filter(|tab| tab.place == snapshot.place && tab.tab_index < snapshot.tab_index).count());
        snapshot.tab_index.saturating_sub(missing_before)
    }

    fn recovery_projection(&self, operation: Uuid, order: u64, snapshot: &RecoveryTab) -> serde_json::Value {
        let record = &self.closes[&operation];
        let mut value = serde_json::json!(snapshot);
        value["insertIndex"] = serde_json::json!(self.recovery_insert_index(operation, snapshot));
        serde_json::json!({
            "kind": "recovery", "operation": operation, "order": order.to_string(), "snapshot": value,
            "sourceWindow": record.window, "display": record.display,
        })
    }

    pub(super) fn latest_closed(&self) -> serde_json::Value {
        let head = self.closed_head();
        if let Some((operation, order, snapshot)) = self.recovery_head() {
            if head.is_none_or(|entry| order > entry.order) {
                return self.recovery_projection(operation, order, snapshot);
            }
        }
        head.map(|row| row.projection(&self.conversations[&row.tab])).unwrap_or(serde_json::Value::Null)
    }

    pub(super) fn closed_list(&self) -> Vec<serde_json::Value> {
        let mut entries = Vec::new();
        for row in self.closed_tabs.values() {
            if let Some(conversation) = self.conversations.get(&row.tab).filter(|row| row.archived) {
                entries.push((row.order, row.projection(conversation)));
            }
        }
        for (&operation, record) in &self.closes {
            let Some(order) = record.recovery_order else { continue; };
            for target in record.recoverable().rev() {
                entries.push((order, self.recovery_projection(operation, order, target)));
            }
        }
        entries.sort_by_key(|(order, _)| std::cmp::Reverse(*order));
        entries.into_iter().map(|(_, entry)| entry).collect()
    }

    pub(super) fn recovery_entry(
        &self, source: &str, operation: Uuid, order: u64, reopened: Uuid,
    ) -> Result<serde_json::Value, &'static str> {
        let snapshot = self.closes.get(&operation)
            .filter(|record| record.window == source && record.recovery_order == Some(order))
            .and_then(|record| record.recoverable().find(|target| target.reopen_id == Some(reopened)))
            .ok_or("trial_closed_tab_changed")?;
        Ok(self.recovery_projection(operation, order, snapshot))
    }

    pub(super) fn acknowledge_recovery(
        &mut self, source: &str, operation: Uuid, order: u64, reopened: Uuid,
    ) -> Result<(), &'static str> {
        self.recovery_entry(source, operation, order, reopened)?;
        let record = self.closes.get_mut(&operation).ok_or("trial_closed_tab_changed")?;
        record.recovery.retain(|target| target.reopen_id != Some(reopened));
        if record.waiting.is_none() && record.recoverable().next().is_none() {
            self.closes.remove(&operation);
        }
        Ok(())
    }

    fn fresh() -> Self {
        Self {
            version: VERSION,
            accounts: Accounts::fresh(),
            children: BTreeMap::new(),
            conversations: BTreeMap::new(),
            closes: BTreeMap::new(),
            close_order: 0,
            closed_tabs: BTreeMap::new(),
        }
    }
}

pub(super) struct Store {
    directory: PathBuf,
    data: Data,
    uncertain: bool,
    recheck: bool,
    // An observed stop or accepted message cannot be rolled back by a failed write.
    // Keep the exact prior ledger for comparison until the next successful save.
    before_pending: Option<Data>,
    #[cfg(test)]
    pub(crate) fail_next_draft_clear: bool,
    /// The stopped Codex generation whose record can still be cleared.
    retry_codex_stop: Option<Uuid>,
    /// The child recorded when this boot opened the store (a boot that ended without stopping it).
    inherited_child: Option<Uuid>,
    /// Writes the conversations' transcripts (`transcripts/` beside the ledger).
    transcripts: transcript::Writer,
    /// The children of Gemini, Grok and Claude an earlier boot left, by slot and operation
    /// (DESIGN-C3 §3.2, R3-003). They are stopped by their record (`Coordinator::settle_earlier_children`).
    earlier_children: BTreeMap<ChildSlot, Uuid>,
}

impl Store {
    pub(super) fn open(runtime: &Path) -> io::Result<Self> {
        Self::open_with(runtime, &super::tree_stop::Os)
    }

    /// `processes` tells whether an earlier boot's child of Gemini, Grok or Claude still runs.
    ///
    /// An error is a ledger that could not be read, or that a later version wrote (`is_newer`): the boot
    /// runs as OFF (review F-07). A ledger that was read, or placed by `initialize`, but whose save in
    /// the open is not shown to be done (a move to the current version, the records it settles, the
    /// folder's sync after the first one was placed) opens held: `view` refuses with
    /// `trial_store_unconfirmed` until the next start, so what relies on the ledger waits, and
    /// quitting still goes ahead (review SB2-07).
    pub(super) fn open_with(runtime: &Path, processes: &dyn super::tree_stop::Processes) -> io::Result<Self> {
        directory(runtime)?;
        let root = runtime.join("agent-wire");
        let mut unconfirmed = false;
        match fs::symlink_metadata(&root) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if let Err(error) = initialize(runtime, &root) {
                    // Placed, but not shown to be durable: read what was placed, and hold.
                    if !fs::symlink_metadata(&root).is_ok_and(|meta| meta.is_dir() && !is_link(&meta)) {
                        return Err(error);
                    }
                    unconfirmed = true;
                }
            }
            Ok(meta) if meta.is_dir() && !is_link(&meta) => {}
            Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
            Err(error) => return Err(error),
        }
        let directory_path = root.join("v1");
        directory(&directory_path)?;
        let (mut data, original) = load(&directory_path)?;
        // A PID alone is never proof that the earlier writer is still running.
        // Startup only observes Codex. An explicit action may stop a verified survivor.
        let previous = data.children.len();
        data.children.retain(|_, child| earlier_child_may_run(child, processes));
        let settled_children = data.children.len() != previous;
        // A crash may have interrupted the switch. Retire the old writer generation
        // without changing which conversations can be read. Codex still checks its login.
        let mut finished_switch = false;
        for agent in [AgentKind::Gemini, AgentKind::Grok, AgentKind::Claude] {
            let account = data.accounts.get_mut(agent);
            if account.switch_uncertain {
                *account = AccountState::fresh();
                finished_switch = true;
            }
        }
        let close_count = data.closes.len();
        data.closes.retain(|_, close| close.waiting.is_some() || close.recoverable().next().is_some());
        let interrupted: Vec<_> = data.closes.iter().filter_map(|(id, close)|
            (close.recovery_order.is_none() && close.recoverable().next().is_some()).then_some(*id)).collect();
        for id in &interrupted {
            let order = data.next_close_order().map_err(io::Error::other)?;
            data.closes.get_mut(id).unwrap().recovery_order = Some(order);
        }
        // A failed backup must also block any save caused by child or close recovery.
        if let Some(bytes) = original.as_deref() {
            unconfirmed |= preserve_original(&directory_path, bytes).is_err();
        }
        if !unconfirmed && (original.is_some() || settled_children || finished_switch
            || data.closes.len() != close_count || !interrupted.is_empty())
        {
            data.stamp_version();
            unconfirmed = save(&directory_path, &data).is_err();
        }
        let inherited_child = data.codex_child().map(|child| child.generation);
        let earlier_children = data.children.iter().filter(|(slot, _)| **slot != ChildSlot::CODEX)
            .map(|(slot, child)| (*slot, child.operation)).collect();
        // DESIGN-C3 §3.3 (C3g step 7): the transcripts of conversations the ledger no longer holds
        // (removed by a boot that could not delete them, or left by a crash) go. Only a ledger that
        // was read and saved decides; a failure here leaves the files for the next boot.
        let transcripts = directory_path.join("transcripts");
        if !unconfirmed {
            let _ = transcript::sweep(&transcripts, |conversation| data.conversations.contains_key(&conversation));
        }
        Ok(Self {
            directory: directory_path, data, uncertain: unconfirmed, recheck: false,
            before_pending: None, retry_codex_stop: None, inherited_child, earlier_children,
            #[cfg(test)]
            fail_next_draft_clear: false,
            transcripts: transcript::Writer::new(transcripts),
        })
    }

    /// Before any window shows a tab: a conversation whose pane is not in the layout that opens (it held only
    /// a document, or the boot ended before the save) could never be shown again. It goes to the closed tabs.
    /// One that a child may still write is left alone.
    pub(super) fn close_unplaced(&mut self, opens: impl Fn(&Place) -> bool) -> Result<(), &'static str> {
        let data = self.view()?;
        // Gemini's conversations share one child, so its record names none of them.
        let slot = |row: &Conversation| match super::acp_child::acp_agent(row.agent) {
            Some(agent) => super::acp_child::child_slot(agent, row.tab),
            None => super::claude_child::slot_of(row.agent, row.tab),
        };
        let lost: Vec<Uuid> = data.conversations.values().filter(|row| !row.archived && !opens(&row.place)
            && !data.children.contains_key(&slot(row))
            && !data.children.values().any(|child| child.targets.contains(&row.tab)))
            .map(|row| row.tab).collect();
        if lost.is_empty() { return Ok(()); }
        self.edit(|data| {
            for tab in lost {
                let order = data.next_close_order()?;
                data.conversations.get_mut(&tab).ok_or("trial_conversation_not_found")?.archived = true;
                data.closed_tabs.insert(tab, ClosedTab { display: None, window: "main".into(), tab, order });
            }
            Ok(())
        })
    }

    /// The slot's child is the one an earlier boot left (nothing in this boot started it).
    pub(super) fn slot_from_earlier_boot(&self, slot: ChildSlot) -> bool {
        if slot == ChildSlot::CODEX {
            return self.child_from_earlier_boot();
        }
        self.earlier_children.get(&slot).is_some_and(|operation|
            self.data.children.get(&slot).is_some_and(|child| child.operation == *operation))
    }

    /// There is a recorded child, and every one is an earlier boot's. Read from the record as last
    /// saved, even after a save failed in this boot: a child's record is saved before it starts, so
    /// no child of this boot started without one (review F-08).
    pub(super) fn only_earlier_children(&self) -> bool {
        !self.data.children.is_empty() && self.data.children.keys().all(|slot| self.slot_from_earlier_boot(*slot))
    }

    /// No child this boot recorded (none at all counts): read from the record as last kept, like
    /// `only_earlier_children`. A held ledger lets quitting through only then (review SB2-07).
    pub(super) fn no_child_of_this_boot(&self) -> bool {
        self.data.children.keys().all(|slot| self.slot_from_earlier_boot(*slot))
    }

    pub(super) fn has_current_non_codex_child(&self) -> bool {
        self.data.children.keys().any(|slot| *slot != ChildSlot::CODEX && !self.slot_from_earlier_boot(*slot))
    }

    /// The earlier boot's children of Gemini, Grok and Claude still recorded, to be stopped.
    pub(super) fn earlier_children(&self) -> Vec<(ChildSlot, ChildIntent)> {
        self.data.children.iter().filter(|(slot, _)| self.slot_from_earlier_boot(**slot) && **slot != ChildSlot::CODEX)
            .map(|(slot, child)| (*slot, child.clone())).collect()
    }

    /// A previous boot's child has no handle here. Only that generation may
    /// be rechecked by recorded PID and birth on an explicit user action.
    pub(super) fn child_from_earlier_boot(&self) -> bool {
        self.inherited_child.is_some() && self.data.codex_child().map(|child| child.generation) == self.inherited_child
    }

    pub(super) fn directory(&self) -> &Path {
        &self.directory
    }

    pub(super) fn transcripts(&self) -> &transcript::Writer {
        &self.transcripts
    }

    /// The folder of the transcripts (`transcripts/` beside the ledger), for a read that is not the writer's.
    pub(super) fn transcript_dir(&self) -> PathBuf {
        self.directory.join("transcripts")
    }

    /// A failed save still needs to end the progress indication in the
    /// previously notified panes. Never grant an operation from this lookup.
    pub(super) fn codex_notice_place(&self, tab: &Uuid) -> Option<&Place> {
        self.data.conversations.get(tab)
            .filter(|row| !row.archived && row.agent == AgentKind::Codex)
            .map(|row| &row.place)
    }

    /// Only for deciding which editors to hold and matching already owned child handles.
    pub(super) fn last_known(&self) -> &Data {
        &self.data
    }

    pub(super) fn pending_verification(&self) -> bool {
        self.recheck || self.before_pending.is_some()
    }

    fn disk_matches(&self) -> bool {
        ledger_matches(&self.directory, self.before_pending.as_ref().unwrap_or(&self.data))
    }

    fn record_observed(&mut self, update: impl FnOnce(&mut Data)) {
        let mut next = self.data.clone();
        update(&mut next);
        next.stamp_version();
        if self.view().is_ok() && save(&self.directory, &next).is_ok() {
            self.recheck = false;
            self.before_pending = None;
        } else if self.before_pending.is_none() {
            self.before_pending = Some(std::mem::replace(&mut self.data, next));
            return;
        }
        self.data = next;
    }

    /// A receipt is final even if its draft clear has to travel with a later save.
    pub(super) fn clear_accepted_draft(&mut self, tab: Uuid, text: &str) {
        if !self.data.conversations.get(&tab).is_some_and(|row| row.draft == text) { return; }
        let clear = |data: &mut Data| data.conversations.get_mut(&tab).unwrap().draft.clear();
        #[cfg(test)]
        if std::mem::take(&mut self.fail_next_draft_clear) {
            return fail_saves_for_test(|| self.record_observed(clear));
        }
        self.record_observed(clear);
    }

    pub(super) fn record_stopped(&mut self, slot: ChildSlot, operation: Uuid) -> Result<(), &'static str> {
        let Some(child) = self.data.children.get(&slot) else { return Ok(()); };
        if child.operation != operation { return Err(super::stop_unconfirmed(slot.agent)); }
        self.record_observed(|data| data.set_child(slot, None));
        Ok(())
    }

    pub(super) fn flush_pending(&mut self) -> Result<(), &'static str> {
        self.view()?;
        if self.before_pending.is_some() {
            save(&self.directory, &self.data).map_err(|_| "trial_store_save_failed")?;
            self.recheck = false;
            self.before_pending = None;
        }
        Ok(())
    }

    /// Only the stop path can recover the stopped child's record on an uncertain ledger.
    pub(super) fn codex_stop_record(&self) -> Result<Option<&ChildIntent>, &'static str> {
        let child = self.data.codex_child();
        if self.uncertain && !child.is_some_and(|intent| self.retry_codex_stop == Some(intent.generation)) {
            return Err("trial_store_unconfirmed");
        }
        Ok(child)
    }

    pub(super) fn clear_stopped_codex(&mut self, stopped: &ChildIntent) -> Result<(), &'static str> {
        if self.codex_stop_record()? != Some(stopped) { return Err(super::STOP_UNCONFIRMED); }
        let mut next = self.data.clone();
        next.set_codex_child(None);
        // A replacement may have failed before the rename or while syncing the directory.
        // Retry that exact write only, without overwriting a different or unreadable ledger.
        if (self.pending_verification() || self.retry_codex_stop.is_some())
            && !self.disk_matches() && !ledger_matches(&self.directory, &next)
        {
            self.uncertain = true;
            return Err("trial_store_unconfirmed");
        }
        if save(&self.directory, &next).is_err() {
            // The window rereads its tabs and may flush a draft before the next start.
            // Keep the prior record usable only if the failed write left it byte-for-byte intact.
            self.uncertain = !self.disk_matches();
            self.retry_codex_stop = Some(stopped.generation);
            return Err("trial_store_unconfirmed");
        }
        self.data = next;
        self.before_pending = None;
        self.retry_codex_stop = None;
        self.recheck = false;
        self.uncertain = false;
        Ok(())
    }

    pub(super) fn view(&self) -> Result<&Data, &'static str> {
        if self.uncertain { return Err("trial_store_unconfirmed"); }
        if self.pending_verification() || self.retry_codex_stop.is_some() {
            let path = self.directory.join("ledger.json");
            let bytes = ledger_bytes(&path).map_err(|error| {
                // An exclusive Windows handle denies even a read. A directory or link
                // in place of the ledger, on the other hand, is not a transient lock.
                if matches!(error.raw_os_error(), Some(32 | 33))
                    || error.kind() == io::ErrorKind::PermissionDenied
                        && fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && !is_link(&meta))
                {
                    "trial_store_save_failed"
                } else {
                    "trial_store_unconfirmed"
                }
            })?;
            let prior = self.before_pending.as_ref().unwrap_or(&self.data);
            if !encode_record(prior).is_ok_and(|expected| bytes == expected) {
                return Err("trial_store_unconfirmed");
            }
        }
        Ok(&self.data)
    }

    /// `edit` for a close's own records: a save that failed and left the ledger byte for byte as
    /// before refuses this write only. The reservation can then be cancelled and the next close go on.
    pub(super) fn edit_close<T>(
        &mut self,
        update: impl FnOnce(&mut Data) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        self.edit_with_save_error(update, "trial_close_save_failed")
    }

    pub(super) fn edit<T>(
        &mut self,
        update: impl FnOnce(&mut Data) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        self.edit_with_save_error(update, "trial_store_save_failed")
    }

    fn edit_with_save_error<T>(
        &mut self,
        update: impl FnOnce(&mut Data) -> Result<T, &'static str>,
        unchanged_save_error: &'static str,
    ) -> Result<T, &'static str> {
        let mut data = self.view()?.clone();
        let value = update(&mut data)?;
        data.stamp_version();
        if self.retry_codex_stop.is_some() && data.codex_child() != self.data.codex_child() {
            return Err("trial_store_unconfirmed");
        }
        if save(&self.directory, &data).is_err() {
            // Only a failed write with the previous bytes verified gets the caller's
            // save error. A blocked read or a changed ledger keeps its own error.
            self.recheck = true;
            self.view()?;
            return Err(unchanged_save_error);
        }
        self.data = data;
        self.recheck = false;
        self.before_pending = None;
        Ok(value)
    }
}

pub(super) fn directory(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn initialize(runtime: &Path, root: &Path) -> io::Result<()> {
    let stage = tempfile::Builder::new().prefix(".agent-wire-new-").tempdir_in(runtime)?;
    let directory = stage.path().join("v1");
    fs::create_dir(&directory)?;
    save(&directory, &Data::fresh())?;
    #[cfg(unix)]
    File::open(stage.path())?.sync_all()?;
    let staged = stage.keep();
    fs::rename(staged, root)?;
    #[cfg(unix)]
    File::open(runtime)?.sync_all()?;
    Ok(())
}

/// Whether an earlier boot's child of Gemini, Grok or Claude may still run, so its record stays
/// (DESIGN-C3 §3.2, R3-003). A child that was only prepared never started; after the OS restarted,
/// none of them runs; a recorded process that is gone, or whose pid now has another start time,
/// is not that child. A child being started has no pid to check and stays until the OS restarts,
/// like Codex's; so does one whose start time cannot be read (review SA-03). Codex keeps C2's rule
/// (`Store::open`).
fn earlier_child_may_run(child: &ChildIntent, processes: &dyn super::tree_stop::Processes) -> bool {
    let rebooted = child.boot_session.zip(super::connection::os_boot())
        .is_some_and(|(before, after)| super::connection::rebooted(before, after));
    match child.phase {
        Phase::Prepared => false,
        _ if rebooted => false,
        Phase::Spawning => true,
        Phase::Observed { pid, birth } => match processes.birth(pid) {
            super::tree_stop::Birth::At(now) => now == birth,
            super::tree_stop::Birth::Unreadable => true,
            super::tree_stop::Birth::Gone => false,
        },
    }
}

/// A later version of mycmux wrote the ledger (review F-07): the boot runs as an OFF boot and says so.
#[derive(Debug)]
struct NewerLedger;

impl std::fmt::Display for NewerLedger {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a later version of mycmux wrote the ledger")
    }
}

impl std::error::Error for NewerLedger {}

/// The ledger could not be opened because a later version wrote it.
pub(super) fn is_newer(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<NewerLedger>())
}

fn ledger_bytes(path: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_record(path)?.take(MAX_RECORD_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn ledger_matches(directory: &Path, data: &Data) -> bool {
    let Ok(bytes) = ledger_bytes(&directory.join("ledger.json")) else { return false; };
    encode_record(data).is_ok_and(|expected| bytes == expected)
}

/// Publish a complete copy without replacing anything. A retry after an interrupted upgrade
/// can reuse the copy only if it and the current ledger still match the bytes we validated.
fn preserve_original(directory: &Path, original: &[u8]) -> io::Result<()> {
    // A rollback may have been followed by new conversations in the older version.
    // Keep every previous copy and take the first free name after any occupied ones.
    let mut number = 1u64;
    let backup = loop {
        let path = if number == 1 { directory.join(PRE_V3_LEDGER) }
            else { directory.join(format!("ledger.pre-v3-{number}.json")) };
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.is_file() && !is_link(&meta) && meta.len() == original.len() as u64
                    && ledger_bytes(&path).is_ok_and(|bytes| bytes == original)
                {
                    break path;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let mut temp = tempfile::Builder::new().prefix(".ledger-backup-").tempfile_in(directory)?;
                temp.write_all(original)?;
                temp.as_file().sync_all()?;
                match temp.persist_noclobber(&path) {
                    Ok(file) => {
                        file.sync_all()?;
                        break path;
                    }
                    // Another writer claimed this name. Check the winning copy as on a retry.
                    Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(error.error),
                }
            }
            Err(error) => return Err(error),
        }
        number = number.checked_add(1).ok_or(io::ErrorKind::AlreadyExists)?;
    };
    #[cfg(unix)]
    File::open(directory)?.sync_all()?;
    if ledger_bytes(&backup)? != original || ledger_bytes(&directory.join("ledger.json"))? != original {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

/// Only a valid old ledger returns bytes for a rollback copy.
fn load(directory: &Path) -> io::Result<(Data, Option<Vec<u8>>)> {
    let bytes = ledger_bytes(&directory.join("ledger.json"))?;
    let mut value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| io::ErrorKind::InvalidData)?;
    let (data, original) = match value.get("version").and_then(serde_json::Value::as_u64) {
        Some(1) => (serde_json::from_value::<DataV1>(value).map_err(|_| io::ErrorKind::InvalidData)?.migrate(), Some(bytes)),
        Some(2) => {
            // The version 2 reader ignored this key. No old ledger could select the terminal home.
            if let Some(rows) = value.get_mut("conversations").and_then(serde_json::Value::as_object_mut) {
                for row in rows.values_mut().filter_map(serde_json::Value::as_object_mut) {
                    row.remove("codexHome");
                }
            }
            let mut data: Data = serde_json::from_value(value).map_err(|_| io::ErrorKind::InvalidData)?;
            data.version = VERSION;
            for row in data.conversations.values_mut().filter(|row| row.agent == AgentKind::Codex) {
                row.codex_home = Some(CodexHome::Dedicated);
            }
            (data, Some(bytes))
        }
        Some(3 | 4) => (serde_json::from_value::<Data>(value).map_err(|_| io::ErrorKind::InvalidData)?, None),
        Some(later) if later > u64::from(CLAUDE_CODEX_VERSION) => return Err(io::Error::new(io::ErrorKind::InvalidData, NewerLedger)),
        _ => return Err(io::ErrorKind::InvalidData.into()),
    };
    if !matches!(data.version, VERSION | CLAUDE_CODEX_VERSION) || AgentKind::ALL.iter().any(|agent| data.accounts.get(*agent).account.is_nil()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // A conversation whose port id is not its agent's (or is nil, empty or too long) refuses the
    // whole ledger for now; marking only that conversation broken comes with §3.5 (review F-03).
    if data.conversations.values().any(|row| row.session.as_ref().is_some_and(|id| !id.fits(row.agent))) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok((data, original))
}

/// The ledger before C3: one Codex account and one child.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DataV1 {
    #[allow(dead_code)]
    version: u32,
    account: Uuid,
    verified_account: bool,
    #[serde(default)]
    account_switch_uncertain: bool,
    child: Option<ChildIntent>,
    conversations: BTreeMap<Uuid, ConversationV1>,
    closes: BTreeMap<Uuid, CloseRecord>,
    #[serde(default)]
    close_order: u64,
    #[serde(default)]
    closed_tabs: BTreeMap<Uuid, ClosedTab>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationV1 {
    tab: Uuid,
    allocation: Uuid,
    place: Place,
    cwd: PathBuf,
    preferences: Preferences,
    thread: Option<Uuid>,
    draft: String,
    account: Uuid,
    archived: bool,
}

impl DataV1 {
    /// Every version 1 record is Codex's. The other agents start with fresh generations.
    fn migrate(self) -> Data {
        let mut accounts = Accounts::fresh();
        accounts.codex = AccountState {
            account: self.account,
            verified: self.verified_account,
            switch_uncertain: self.account_switch_uncertain,
        };
        let conversations = self.conversations.into_iter().map(|(id, row)| (id, Conversation {
            tab: row.tab,
            allocation: row.allocation,
            place: row.place,
            cwd: row.cwd,
            preferences: row.preferences,
            agent: AgentKind::Codex,
            codex_home: Some(CodexHome::Dedicated),
            session: row.thread.map(SessionId::Codex),
            draft: row.draft,
            account: row.account,
            archived: row.archived,
        })).collect();
        Data {
            version: VERSION,
            accounts,
            children: self.child.into_iter().map(|child| (ChildSlot::CODEX, child)).collect(),
            conversations,
            closes: self.closes,
            close_order: self.close_order,
            closed_tabs: self.closed_tabs,
        }
    }
}

#[cfg(test)]
thread_local! {
    static FAILING_SAVES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Every save on this thread fails while `run` runs (review SB2-07: a save at the boot that is not shown
/// to be done).
#[cfg(test)]
pub(super) fn fail_saves_for_test<T>(run: impl FnOnce() -> T) -> T {
    FAILING_SAVES.with(|failing| failing.set(true));
    let value = run();
    FAILING_SAVES.with(|failing| failing.set(false));
    value
}

fn encode_record(data: &Data) -> io::Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec(data).map_err(|_| io::ErrorKind::InvalidData)?;
    if bytes.len() as u64 >= MAX_RECORD_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    bytes.push(b'\n');
    Ok(bytes)
}

fn save(directory: &Path, data: &Data) -> io::Result<()> {
    #[cfg(test)]
    if FAILING_SAVES.with(std::cell::Cell::get) {
        return Err(io::Error::other("fixture: the save fails"));
    }
    let bytes = encode_record(data)?;
    let mut temp = tempfile::Builder::new().prefix(".ledger-").tempfile_in(directory)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    durable_replace(temp, &directory.join("ledger.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c3g_conversation(tab: Uuid, account: Uuid) -> Conversation {
        Conversation {
            tab, allocation: Uuid::new_v4(), place: Place { workspace_id: "workspace".into(), pane_id: "place".into() },
            cwd: PathBuf::from("fixture"), preferences: Preferences::default(), agent: AgentKind::Codex, codex_home: Some(CodexHome::Terminal), session: None,
            draft: String::new(), account, archived: true,
        }
    }

    #[cfg(windows)]
    #[test]
    fn trial_save_ledger_holder() {
        use std::os::windows::fs::OpenOptionsExt;
        let Some(path) = std::env::var_os("MYCMUX_TEST_LEDGER_HOLD") else { return; };
        let mut input = io::stdin().lock();
        let mut mode = [0];
        while input.read_exact(&mut mode).is_ok() {
            let held = fs::OpenOptions::new().read(true).share_mode(u32::from(mode[0])).open(&path).unwrap();
            println!("held");
            io::stdout().flush().unwrap();
            if input.read_exact(&mut mode).is_err() { break; }
            drop(held);
            println!("released");
            io::stdout().flush().unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn trial_save_a_hundred_failed_replacements_leave_the_previous_bytes() {
        use std::io::BufRead;
        use std::process::{Command, Stdio};
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let path = store.directory().join("ledger.json");
        let bytes = fs::read(&path).unwrap();
        let mut candidate = store.view().unwrap().clone();
        candidate.next_close_order().unwrap();
        let mut holder = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::store::tests::trial_save_ledger_holder", "--nocapture"])
            .env_clear().env("MYCMUX_TEST_LEDGER_HOLD", &path)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let mut output = io::BufReader::new(holder.stdout.take().unwrap()).lines();
        let mut input = holder.stdin.take().unwrap();
        for i in 0..100 {
            input.write_all(&[i % 2]).unwrap();
            assert!(output.any(|line| line.unwrap().ends_with("held")));
            assert!(save(store.directory(), &candidate).is_err());
            input.write_all(&[0]).unwrap();
            assert!(output.any(|line| line.unwrap().ends_with("released")));
            assert_eq!(fs::read(&path).unwrap(), bytes, "replacement {i}");
            assert_eq!(store.view().unwrap().close_order, 0);
        }
        drop(input);
        assert!(holder.wait().unwrap().success());
        assert_eq!(store.edit(|data| data.next_close_order()).unwrap(), 1);
    }

    #[test]
    fn trial_save_rechecks_the_previous_bytes_and_never_replays_a_failed_edit() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let path = store.directory().join("ledger.json");
        let before = fs::read(&path).unwrap();
        for _ in 0..2 {
            let failed = fail_saves_for_test(|| store.edit(|data| data.next_close_order()));
            assert_eq!(failed, Err("trial_store_save_failed"));
            assert_eq!(fs::read(&path).unwrap(), before);
            assert_eq!(store.view().unwrap().close_order, 0);
        }
        let held = path.with_extension("held");
        fs::rename(&path, &held).unwrap();
        assert!(store.view().is_err());
        assert!(store.edit::<()>(|_| panic!("cannot read the previous file")).is_err());
        fs::rename(&held, &path).unwrap();
        assert_eq!(store.edit(|data| data.next_close_order()), Ok(1));
        assert_eq!(load(store.directory()).unwrap().0.close_order, 1);
    }

    #[test]
    fn a_close_does_not_turn_an_unconfirmed_update_into_a_retryable_write() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let refused = store.edit_close::<()>(|_| Err("trial_store_unconfirmed"));
        assert_eq!(refused, Err("trial_store_unconfirmed"));
        assert!(!store.pending_verification());
    }

    #[test]
    fn a_failed_close_rechecks_the_saved_bytes_and_preserves_a_pending_draft_clear() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let tab = Uuid::new_v4();
        store.edit(|data| {
            let mut row = c3g_conversation(tab, data.accounts.codex.account);
            row.archived = false;
            row.draft = "sent".into();
            data.conversations.insert(tab, row);
            Ok(())
        }).unwrap();
        let path = store.directory().join("ledger.json");
        let before = fs::read(&path).unwrap();
        let failed = fail_saves_for_test(|| {
            store.clear_accepted_draft(tab, "sent");
            store.edit_close(|data| data.next_close_order())
        });
        assert_eq!(failed, Err("trial_close_save_failed"));
        assert!(store.pending_verification());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(store.view().unwrap().conversations[&tab].draft.is_empty());

        // A later change must block the next close, even after the first recheck passed.
        let mut changed = before.clone();
        changed.push(b' ');
        fs::write(&path, &changed).unwrap();
        assert_eq!(store.edit_close(|data| data.next_close_order()), Err("trial_store_unconfirmed"));
        assert_eq!(fs::read(&path).unwrap(), changed);
        fs::write(&path, before).unwrap();
        assert_eq!(store.edit_close(|data| data.next_close_order()), Ok(1));
        let saved = load(store.directory()).unwrap().0;
        assert_eq!(saved.close_order, 1);
        assert!(saved.conversations[&tab].draft.is_empty());
        assert!(!store.pending_verification());
    }

    #[test]
    fn trial_save_rejects_a_different_ledger_after_a_failed_edit() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let path = store.directory().join("ledger.json");
        assert!(fail_saves_for_test(|| store.edit(|data| data.next_close_order())).is_err());
        let mut changed = fs::read(&path).unwrap();
        changed.push(b' ');
        fs::write(&path, &changed).unwrap();
        assert_eq!(store.view().err(), Some("trial_store_unconfirmed"));
        assert!(store.edit::<()>(|_| panic!("changed on disk")).is_err());
        assert_eq!(fs::read(path).unwrap(), changed);
    }

    #[test]
    fn trial_save_only_clears_the_accepted_text_and_quit_flushes_both_pending_clears() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let tabs = [Uuid::new_v4(), Uuid::new_v4()];
        store.edit(|data| {
            for tab in tabs {
                let mut row = c3g_conversation(tab, data.accounts.codex.account);
                row.archived = false;
                row.draft = "sent".into();
                data.conversations.insert(tab, row);
            }
            Ok(())
        }).unwrap();
        store.clear_accepted_draft(tabs[0], "earlier");
        assert_eq!(store.view().unwrap().conversations[&tabs[0]].draft, "sent");
        fail_saves_for_test(|| {
            for tab in tabs { store.clear_accepted_draft(tab, "sent"); }
            assert!(store.view().unwrap().conversations.values().all(|row| row.draft.is_empty()));
            assert!(store.flush_pending().is_err());
        });
        assert!(load(store.directory()).unwrap().0.conversations.values().all(|row| row.draft == "sent"));
        store.flush_pending().unwrap();
        assert!(load(store.directory()).unwrap().0.conversations.values().all(|row| row.draft.is_empty()));
    }

    #[test]
    fn a_proven_stop_can_be_flushed_after_returning_from_quit() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let child = ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase: Phase::Observed { pid: 42, birth: 43 }, targets: vec![], boot_session: None };
        store.edit(|data| { data.set_codex_child(Some(child.clone())); Ok(()) }).unwrap();
        let path = store.directory().join("ledger.json");
        let before = fs::read(&path).unwrap();
        fail_saves_for_test(|| {
            store.record_stopped(ChildSlot::CODEX, child.operation).unwrap();
            assert!(store.last_known().codex_child().is_none());
            assert!(store.flush_pending().is_err());
            assert_eq!(fs::read(&path).unwrap(), before);
        });
        store.flush_pending().unwrap();
        assert!(load(store.directory()).unwrap().0.codex_child().is_none());
    }

    #[test]
    fn claude_codex_rows_are_their_own_kind_and_mark_the_ledger_for_versions_without_them() {
        let root = tempfile::tempdir().unwrap();
        let tab = Uuid::new_v4();
        let mut store = Store::open(root.path()).unwrap();
        let ledger = store.directory().join("ledger.json");
        let read = || serde_json::from_slice::<serde_json::Value>(&fs::read(&ledger).unwrap()).unwrap();
        // A ledger without the agent is what the version before it wrote, and reads as before.
        assert_eq!(read()["version"], 3);
        assert!(read()["accounts"].get("claude-codex").is_none());
        store.edit(|data| {
            let mut row = c3g_conversation(tab, data.accounts.claude_codex.account);
            row.agent = AgentKind::ClaudeCodex;
            row.codex_home = None;
            row.session = Some(SessionId::Claude(Uuid::new_v4().to_string()));
            data.conversations.insert(tab, row);
            Ok(())
        }).unwrap();
        assert_eq!((read()["version"].clone(), read()["conversations"][tab.to_string()]["agent"].clone()),
            (serde_json::json!(4), serde_json::json!("claude-codex")));
        assert!(read()["accounts"].get("claude-codex").is_none(), "its sign-in never changes, so it is not written");
        let account = store.view().unwrap().accounts.claude_codex.account;
        drop(store);
        let mut store = Store::open(root.path()).unwrap();
        let data = store.view().unwrap();
        assert_eq!((data.conversations[&tab].agent, data.accounts.claude_codex.account), (AgentKind::ClaudeCodex, account));
        assert!(data.start_refusal(AgentKind::ClaudeCodex).is_none());
        store.edit(|data| { data.conversations.remove(&tab); Ok(()) }).unwrap();
        assert_eq!(read()["version"], 3);
    }

    #[test]
    fn layout_restore_moves_only_the_attached_closed_conversation_once() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let (target, newer) = (Uuid::new_v4(), Uuid::new_v4());
        store.edit(|data| {
            for tab in [target, newer] {
                let order = data.next_close_order()?;
                let mut row = c3g_conversation(tab, data.accounts.codex.account);
                row.draft = "draft".into();
                data.conversations.insert(tab, row);
                data.closed_tabs.insert(tab, ClosedTab { display: None, window: "peer".into(), tab, order });
            }
            Ok(())
        }).unwrap();
        let original = store.view().unwrap().conversations[&target].place.clone();
        let next = Place { workspace_id: "restored".into(), pane_id: "new".into() };
        let order = store.view().unwrap().closed_tabs[&target].order;
        assert!(store.edit(|data| data.restore_layout_tab(target, order + 1, &original, next.clone())).is_err());
        assert!(store.edit(|data| data.restore_layout_tab(target, order, &next, next.clone())).is_err());
        store.edit(|data| data.restore_layout_tab(target, order, &original, next.clone())).unwrap();
        assert!(store.edit(|data| data.restore_layout_tab(target, order, &original, next.clone())).is_err());
        drop(store);
        let store = Store::open(root.path()).unwrap();
        let data = store.view().unwrap();
        assert_eq!(data.conversations[&target].place, next);
        assert_eq!(data.conversations[&target].draft, "draft");
        assert!(!data.conversations[&target].archived);
        assert_eq!(data.closed_head().unwrap().tab, newer);
        assert_eq!(data.conversations.values().filter(|row| !row.archived).count(), 1);
    }

    #[test]
    fn quit_layout_keeps_a_trial_conversation_in_its_saved_pane() {
        use crate::db::storage;
        let _serial = storage::persistence_test_lock();
        storage::reset_quarantined_schema_for_test();
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let tab = Uuid::new_v4();
        store.edit(|data| {
            let mut row = c3g_conversation(tab, data.accounts.codex.account);
            row.archived = false;
            data.conversations.insert(tab, row);
            Ok(())
        }).unwrap();
        let primary = root.path().join("data.json");
        fs::write(&primary, serde_json::to_vec(&storage::PersistentData::default()).unwrap()).unwrap();
        // Prevent the ordinary pre-replace backup while leaving the exit copy writable.
        fs::write(root.path().join("data-backups"), b"blocked").unwrap();
        storage::update_reporting_layout(primary.as_path(), true, |data| {
            data.workspaces.push(serde_json::from_value(serde_json::json!({
                "id": "workspace", "name": "Workspace", "grid_template_id": "1x1", "created_at": 0,
                "panes": [{"pane_id": "place", "agent_id": "shell"}]
            })).unwrap());
        }, |_| {}).unwrap();
        drop(store);
        let layout = storage::load(primary.as_path()).unwrap();
        let mut store = Store::open(root.path()).unwrap();
        store.close_unplaced(|place| layout.workspaces.iter().any(|workspace|
            workspace.id == place.workspace_id && workspace.panes.iter()
                .any(|pane| pane.pane_id.as_ref() == Some(&place.pane_id))
        )).unwrap();
        assert!(!store.view().unwrap().conversations[&tab].archived);
        assert!(!store.view().unwrap().closed_tabs.contains_key(&tab));
    }

    #[test]
    fn a_conversation_whose_pane_does_not_open_again_can_be_reopened_from_the_closed_tabs() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let [kept, lost, written, closed, gemini] = std::array::from_fn(|_| Uuid::new_v4());
        store.edit(|data| {
            for (tab, pane) in [(kept, "saved"), (lost, "document"), (written, "document"), (closed, "document"), (gemini, "document")] {
                let agent = if tab == gemini { AgentKind::Gemini } else { AgentKind::Codex };
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(), agent, account: data.accounts.codex.account,
                    place: Place { workspace_id: "sample".into(), pane_id: pane.into() }, cwd: "/fixture".into(),
                    preferences: Default::default(), codex_home: None, session: None, draft: "draft".into(), archived: tab == closed,
                });
            }
            data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: Phase::Observed { pid: 7, birth: 9 }, targets: vec![written], boot_session: None }));
            let shared = super::super::acp_child::child_slot(super::super::acp_port::Agent::Gemini, Uuid::new_v4());
            data.set_child(shared, Some(ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: Phase::Observed { pid: 8, birth: 9 }, targets: Vec::new(), boot_session: None }));
            Ok(())
        }).unwrap();
        for _ in 0..2 { store.close_unplaced(|place| place.pane_id == "saved").unwrap(); }
        let data = store.view().unwrap();
        let archived = |tab: Uuid| (data.conversations[&tab].archived, data.closed_tabs.contains_key(&tab));
        assert_eq!([archived(kept), archived(lost), archived(written), archived(closed), archived(gemini)],
            [(false, false), (true, true), (false, false), (true, false), (false, false)]);
        let head = data.closed_head().unwrap();
        assert_eq!(head.tab, lost);
        let (order, place) = (head.order, Place { workspace_id: "sample".into(), pane_id: "saved".into() });
        store.edit(|data| data.restore_closed("main", lost, order, place)).unwrap();
        let data = store.view().unwrap();
        assert!(!data.conversations[&lost].archived);
        assert_eq!(data.conversations[&lost].draft, "draft");
    }

    #[test]
    fn closed_conversations_take_no_room_from_new_ones() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        store.edit(|data| {
            let account = data.accounts.codex.account;
            let add = |data: &mut Data, archived: bool| {
                let tab = Uuid::new_v4();
                let mut row = c3g_conversation(tab, account);
                row.archived = archived;
                data.conversations.insert(tab, row);
                tab
            };
            for _ in 0..MAX_OPEN_CONVERSATIONS + 1 { add(data, true); }
            assert!(data.has_room());
            let mut last = Uuid::nil();
            for _ in 0..MAX_OPEN_CONVERSATIONS { last = add(data, false); }
            assert!(!data.has_room());
            data.conversations.get_mut(&last).unwrap().archived = true;
            assert!(data.has_room(), "closing one makes room");
            Ok(())
        }).unwrap();
    }

    #[test]
    fn c3g_past_the_kept_closed_tabs_the_oldest_leave_with_their_conversations_unless_still_named() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let tabs: Vec<Uuid> = (0..CLOSED_TABS_KEPT + 3).map(|_| Uuid::new_v4()).collect();
        let open = Uuid::new_v4();
        let pruned = store.edit(|data| {
            let account = data.accounts.codex.account;
            for tab in &tabs {
                data.conversations.insert(*tab, c3g_conversation(*tab, account));
                let order = data.next_close_order()?;
                data.closed_tabs.insert(*tab, ClosedTab { display: None, window: "main".into(), tab: *tab, order });
            }
            let mut live = c3g_conversation(open, account);
            live.archived = false;
            data.conversations.insert(open, live);
            // The oldest is still named by a close record, the second by a child: both are passed over.
            data.closes.insert(Uuid::new_v4(), CloseRecord {
                display: None, window: "main".into(), targets: vec![], trial_tabs: vec![tabs[0]], trial_results: vec![],
                recovery: vec![], recovery_order: None, stopped: vec![], waiting: Some("fixture".into()), refused: None,
            });
            data.children.insert(
                ChildSlot { agent: AgentKind::Gemini, key: super::super::slots::SlotKey::Conversation(Uuid::new_v4()) },
                ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase: Phase::Prepared,
                    targets: vec![tabs[1]], boot_session: None },
            );
            Ok(data.prune_closed(CLOSED_TABS_KEPT))
        }).unwrap();
        assert_eq!(pruned, tabs[2..5]);
        let data = store.view().unwrap();
        assert_eq!(data.closed_tabs.len(), CLOSED_TABS_KEPT);
        for tab in &tabs[2..5] {
            assert!(!data.conversations.contains_key(tab) && !data.closed_tabs.contains_key(tab));
        }
        for tab in [tabs[0], tabs[1], tabs[5], open] {
            assert!(data.conversations.contains_key(&tab));
        }
        // At the limit, nothing more goes.
        assert!(store.edit(|data| Ok(data.prune_closed(CLOSED_TABS_KEPT))).unwrap().is_empty());
        assert_eq!(Store::open(root.path()).unwrap().view().unwrap().closed_tabs.len(), CLOSED_TABS_KEPT);
    }

    #[test]
    fn c3g_opening_the_ledger_removes_the_transcripts_of_conversations_it_does_not_hold() {
        use super::super::transcript::{self, Entry};
        let root = tempfile::tempdir().unwrap();
        let (held, dropped) = (Uuid::new_v4(), Uuid::new_v4());
        let dir = {
            let mut store = Store::open(root.path()).unwrap();
            store.edit(|data| {
                let account = data.accounts.codex.account;
                data.conversations.insert(held, c3g_conversation(held, account));
                Ok(())
            }).unwrap();
            let writer = store.transcripts().clone();
            let end = || vec![Entry::TurnEnd { status: "completed".into() }];
            writer.append(held, 0, end());
            writer.append(dropped, 0, end());
            writer.append(dropped, 1, end());
            writer.flush();
            std::fs::write(writer.directory().join(format!("{dropped}.handoff.txt")), "x").unwrap();
            std::fs::write(writer.directory().join("notes.txt"), "x").unwrap();
            assert_eq!(std::fs::read_dir(writer.directory()).unwrap().count(), 5);
            writer.directory().to_owned()
        };
        assert_eq!(dir, root.path().join("agent-wire").join("v1").join("transcripts"));
        let store = Store::open(root.path()).unwrap();
        let mut left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|row| row.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let mut expected = vec![transcript::file_name(held, 0), "notes.txt".to_owned()];
        expected.sort();
        assert_eq!(left, expected);
        assert_eq!(transcript::read(&dir, held, 0).unwrap().len(), 1);
        drop(store);
    }

    #[test]
    fn restores_a_selected_older_row_from_the_shared_list_and_keeps_its_draft() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let older = Uuid::new_v4();
        let newer = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let origin = Place { workspace_id: "workspace".into(), pane_id: "source".into() };
        let target = Place { workspace_id: "workspace".into(), pane_id: "target".into() };
        store.edit(|data| {
            data.close_order = 9_007_199_254_740_992;
            for (tab, window) in [(older, "main"), (newer, "main"), (peer, "peer")] {
                let order = data.next_close_order()?;
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(), place: origin.clone(), cwd: PathBuf::from("fixture"),
                    preferences: Preferences::default(), agent: AgentKind::Codex, codex_home: Some(CodexHome::Terminal), session: None,
                    draft: "sample draft".into(), account: data.accounts.codex.account, archived: true,
                });
                data.closed_tabs.insert(tab, ClosedTab { display: None, window: window.into(), tab, order });
            }
            Ok(())
        }).unwrap();
        let data = store.view().unwrap();
        let before = data.closed_tabs[&newer].order;
        assert_eq!(before, 9_007_199_254_740_994);
        let entries = data.closed_list();
        assert_eq!(entries[0], data.latest_closed());
        assert_eq!(entries[0]["tabId"], peer.to_string());
        assert_eq!(entries[0]["sourceWindow"], "peer");
        assert_eq!(entries[1]["tabId"], newer.to_string());
        assert_eq!(entries[1]["order"], before.to_string());
        assert!(!entries[1].to_string().contains("sample draft"));
        assert!(store.edit(|data| data.restore_closed("main", older, before, target.clone())).is_err());
        assert!(store.edit(|data| data.restore_closed("peer", newer, before, target.clone())).is_err());
        store.edit(|data| data.restore_closed("main", newer, before, target.clone())).unwrap();
        assert!(store.edit(|data| data.restore_closed("main", newer, before, target.clone())).is_err());
        let mut store = Store::open(root.path()).unwrap();
        let peer_order = store.view().unwrap().closed_head().unwrap().order;
        store.edit(|data| data.restore_closed("peer", peer, peer_order, target.clone())).unwrap();
        let data = store.view().unwrap();
        assert_eq!(data.closed_head().unwrap().tab, older);
        assert_eq!(data.conversations[&peer].place, target);
        assert!(!data.conversations[&newer].archived);
        assert_eq!(data.conversations[&newer].draft, "sample draft");
        assert_eq!(data.conversations[&newer].place, target);
        assert!(data.codex_child().is_none());
    }

    #[test]
    fn missing_established_ledger_is_not_treated_as_first_run() {
        let runtime = tempfile::tempdir().unwrap();
        let first = Store::open(runtime.path()).unwrap();
        let path = first.directory().join("ledger.json");
        fs::rename(&path, path.with_extension("saved")).unwrap();
        assert!(Store::open(runtime.path()).is_err());
    }

    // Startup must only check the recorded identity. A matching process is left alone until
    // a user operation. Both opens use the same fake, including when the pid is absent.
    fn check_codex_at_boot(phase: Phase, running: &[(u32, u64)], keep: bool) {
        use crate::agent_wire::tree_stop::fake::{Ends, FakeProcesses};
        let runtime = tempfile::tempdir().unwrap();
        let processes = FakeProcesses::with(&running.iter()
            .map(|&(pid, start)| (pid, start, Ends::PanicsWhenAsked)).collect::<Vec<_>>());
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let child = ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase, targets: vec![tab], boot_session: None,
        };
        let mut first = Store::open_with(runtime.path(), &processes).unwrap();
        first.edit(|data| {
            let mut row = c3g_conversation(tab, data.accounts.codex.account);
            row.archived = false;
            row.session = Some(SessionId::Codex(thread));
            row.draft = "pending text".into();
            data.conversations.insert(tab, row);
            data.set_codex_child(Some(child.clone()));
            Ok(())
        }).unwrap();
        drop(first);

        let reopened = Store::open_with(runtime.path(), &processes).unwrap();
        let saved: Data = serde_json::from_slice(&fs::read(reopened.directory().join("ledger.json")).unwrap()).unwrap();
        for data in [reopened.view().unwrap(), &saved] {
            assert_eq!(data.codex_child(), keep.then_some(&child));
            let row = &data.conversations[&tab];
            assert_eq!(row.thread(), Some(thread));
            assert_eq!(row.draft, "pending text");
            assert!(!row.archived && !row.legacy_codex());
        }
        assert_eq!(reopened.child_from_earlier_boot(), keep);
        assert_eq!(reopened.slot_from_earlier_boot(ChildSlot::CODEX), keep);
        assert_eq!(reopened.only_earlier_children(), keep);
        assert!(reopened.no_child_of_this_boot());
        assert!(processes.calls().is_empty());
        assert!(processes.rests.lock().unwrap().is_empty());
    }

    #[test]
    fn recovery5_boot_releases_a_missing_codex_and_keeps_the_conversation() {
        check_codex_at_boot(Phase::Observed { pid: 4242, birth: 7 }, &[], false);
    }

    #[test]
    fn recovery5_boot_releases_a_reused_codex_pid_without_touching_its_new_owner() {
        check_codex_at_boot(Phase::Observed { pid: 4242, birth: 7 }, &[(4242, 8)], false);
    }

    #[test]
    fn recovery5_boot_keeps_the_matching_codex_without_stopping_it() {
        check_codex_at_boot(Phase::Observed { pid: 4242, birth: 7 }, &[(4242, 7)], true);
    }

    #[test]
    fn recovery5_boot_keeps_codex_when_the_start_time_cannot_be_read() {
        // FakeProcesses reports an unreadable start time for zero.
        check_codex_at_boot(Phase::Observed { pid: 4242, birth: 7 }, &[(4242, 0)], true);
    }

    #[test]
    fn recovery5_boot_keeps_the_codex_spawn_with_no_pid() {
        check_codex_at_boot(Phase::Spawning, &[], true);
    }

    #[test]
    fn unidentified_spawn_remains_in_the_durable_record() {
        let runtime = tempfile::tempdir().unwrap();
        let mut store = Store::open(runtime.path()).unwrap();
        let op = Uuid::new_v4();
        store.edit(|data| {
            data.set_codex_child(Some(ChildIntent {
                operation: op, generation: Uuid::new_v4(), phase: Phase::Spawning,
                targets: vec![Uuid::new_v4()], boot_session: None,
            }));
            Ok(())
        }).unwrap();
        let reload = Store::open(runtime.path()).unwrap();
        let intent = reload.view().unwrap().codex_child().unwrap();
        assert_eq!(intent.operation, op);
        assert!(matches!(intent.phase, Phase::Spawning));
    }

    /// A version 1 ledger as the development builds of the C2 integration branch wrote it (the test
    /// machine's c2i and c2ik profiles; v0.90.17 has no agent_wire). Fictional values. Review F-14.
    fn first_version_ledger(account: Uuid, tab: Uuid, opening: Uuid, thread: Uuid, child: Uuid) -> serde_json::Value {
        let conversation = |id: Uuid, thread: Option<Uuid>, archived: bool| serde_json::json!({
            "tab": id, "allocation": Uuid::new_v4(),
            "place": {"workspaceId": "workspace", "paneId": "pane"},
            "cwd": "C:\\fixture\\サンプル企画",
            "preferences": {"model": null, "effort": null, "mode": null},
            "thread": thread, "draft": "sample draft", "account": account, "archived": archived,
        });
        serde_json::json!({
            "version": 1, "account": account, "verified_account": true, "account_switch_uncertain": false,
            "child": {
                "operation": Uuid::new_v4(), "generation": child,
                "phase": {"Observed": {"pid": 4242, "birth": 7}}, "targets": [tab], "boot_session": null,
            },
            "conversations": {
                tab.to_string(): conversation(tab, Some(thread), true),
                opening.to_string(): conversation(opening, None, false),
            },
            "closes": {Uuid::nil().to_string(): first_version_close(tab)}, "close_order": 3,
            "closed_tabs": {tab.to_string(): {"window": "main", "tab": tab, "order": 3}},
        })
    }

    /// A close left waiting, with a tab to recover (review F-13 (4)): R0's trials often leave one.
    fn first_version_close(tab: Uuid) -> serde_json::Value {
        let place = Place { workspace_id: "workspace".into(), pane_id: "pane".into() };
        let target = |id: &str| Tab { id: id.into(), session_id: format!("{id}-session"), place: place.clone(),
            kind: Some("terminal".into()), declared: true };
        serde_json::to_value(CloseRecord {
            display: None, window: "main".into(),
            targets: vec![target("tab-1"), target("tab-2")],
            trial_tabs: vec![tab],
            trial_results: vec![super::super::close::TrialTarget { tab_id: tab, allocation: Uuid::nil(), place: place.clone(),
                result: super::super::native_close::StopResult::Stopped, error: None }],
            recovery: vec![RecoveryTab { place: place.clone(), workspace_name: "サンプル企画".into(), pane_index: 0,
                tab_index: 1, reopen_id: Some(Uuid::nil()), tab: serde_json::json!({"tab_id": "tab-1", "title": "sample"}) }],
            recovery_order: Some(2),
            stopped: vec!["tab-1".into()],
            waiting: Some("tab-2".into()),
            refused: None,
        }).unwrap()
    }

    const OLD_LEDGER_COPY: &str = "ledger.pre-v3.json";

    fn old_ledger_case(version: u32, tab: Uuid, thread: Uuid) -> serde_json::Value {
        let accounts = Accounts::fresh();
        let account = accounts.codex.account;
        if version == 1 {
            return first_version_ledger(account, tab, Uuid::new_v4(), thread, Uuid::new_v4());
        }
        assert_eq!(version, 2);
        serde_json::json!({
            "version": 2, "accounts": accounts, "children": {}, "closes": {}, "close_order": 0, "closed_tabs": {},
            "conversations": {tab.to_string(): {
                "tab": tab, "allocation": Uuid::new_v4(), "agent": "codex",
                "place": {"workspaceId":"workspace", "paneId":"pane"}, "cwd": "fixture",
                "preferences": {"model":null,"effort":null,"mode":null},
                "session": {"port":"codex", "id":thread}, "draft":"sample draft", "account":account, "archived":false
            }}
        })
    }

    fn install_old_ledger(runtime: &Path, value: &serde_json::Value) -> (PathBuf, Vec<u8>) {
        let directory = runtime.join("agent-wire").join("v1");
        fs::create_dir_all(&directory).unwrap();
        // Whitespace is intentional: serializing the decoded ledger is not an exact rollback copy.
        let bytes = format!(" \r\n{}\r\n", serde_json::to_string_pretty(value).unwrap()).into_bytes();
        fs::write(directory.join("ledger.json"), &bytes).unwrap();
        (directory, bytes)
    }

    // The version 1 fixture records a specific live child. Its retention must not depend
    // on which process the OS happens to assign this pid to on the test machine.
    fn open_migration_fixture(runtime: &Path) -> Store {
        use crate::agent_wire::tree_stop::fake::{Ends, FakeProcesses};
        let processes = FakeProcesses::with(&[(4242, 7, Ends::PanicsWhenAsked)]);
        Store::open_with(runtime, &processes).unwrap()
    }

    fn check_ledger_upgrade(version: u32) {
        let runtime = tempfile::tempdir().unwrap();
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let original = old_ledger_case(version, tab, thread);
        let (directory, bytes) = install_old_ledger(runtime.path(), &original);
        let ledger = directory.join("ledger.json");
        let backup = directory.join(OLD_LEDGER_COPY);
        let other = directory.join("codex-home");
        for _ in 0..2 {
            let store = open_migration_fixture(runtime.path());
            let row = &store.view().unwrap().conversations[&tab];
            assert_eq!(row.thread(), Some(thread));
            assert!(row.legacy_codex());
            assert_eq!(row.draft, "sample draft");
            let current: serde_json::Value = serde_json::from_slice(&fs::read(&ledger).unwrap()).unwrap();
            assert_eq!(current["version"], 3);
            assert_ne!(current["conversations"][tab.to_string()]["codexHome"], "terminal");
            assert_eq!(fs::read(&backup).unwrap(), bytes);
            let files = fs::read_dir(&directory).unwrap().map(|item| item.unwrap())
                .filter(|entry| entry.file_type().unwrap().is_file()).count();
            assert_eq!(files, 2);
            assert!(!other.exists());
        }
        // Put back just the old bytes. The previous reader can still open the original record.
        fs::copy(&backup, &ledger).unwrap();
        let restored = fs::read(&ledger).unwrap();
        assert_eq!(restored, bytes);
        let restored: serde_json::Value = serde_json::from_slice(&restored).unwrap();
        assert_eq!(restored, original);
        if version == 1 {
            assert_eq!(serde_json::from_value::<DataV1>(restored).unwrap().conversations[&tab].thread, Some(thread));
        } else {
            assert_eq!(serde_json::from_value::<Data>(restored).unwrap().conversations[&tab].thread(), Some(thread));
        }
    }

    #[test]
    fn samehome_v1_keeps_an_exact_rollback_copy_and_the_original_thread_and_draft() {
        check_ledger_upgrade(1);
    }

    #[test]
    fn samehome_v2_keeps_an_exact_rollback_copy_and_the_original_thread_and_draft() {
        check_ledger_upgrade(2);
    }

    #[test]
    fn samehome_v2_cannot_opt_a_dedicated_conversation_into_the_terminal_home() {
        let runtime = tempfile::tempdir().unwrap();
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let mut original = old_ledger_case(2, tab, thread);
        original["conversations"][tab.to_string()]["codexHome"] = serde_json::json!("terminal");
        let (directory, bytes) = install_old_ledger(runtime.path(), &original);
        let store = Store::open(runtime.path()).unwrap();
        let row = &store.view().unwrap().conversations[&tab];
        assert_eq!(row.thread(), Some(thread));
        let current: serde_json::Value = serde_json::from_slice(&fs::read(directory.join("ledger.json")).unwrap()).unwrap();
        assert_ne!(current["conversations"][tab.to_string()]["codexHome"], "terminal");
        assert_eq!(fs::read(directory.join(OLD_LEDGER_COPY)).unwrap(), bytes);
    }

    #[test]
    fn samehome_missing_home_means_dedicated_only_for_codex() {
        let tab = Uuid::new_v4();
        let row = old_ledger_case(2, tab, Uuid::new_v4())["conversations"][tab.to_string()].clone();
        let mut row: Conversation = serde_json::from_value(row).unwrap();
        assert_eq!(row.codex_home, None);
        assert!(row.legacy_codex());
        row.session = None;
        for agent in [AgentKind::Claude, AgentKind::Gemini, AgentKind::Grok] {
            row.agent = agent;
            assert!(!row.legacy_codex());
        }
    }

    #[test]
    fn samehome_a_fresh_v3_ledger_records_the_terminal_home_without_making_a_backup() {
        let runtime = tempfile::tempdir().unwrap();
        let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
        let mut store = Store::open(runtime.path()).unwrap();
        assert_eq!(store.view().unwrap().version, 3);
        let mut row = old_ledger_case(2, tab, thread)["conversations"][tab.to_string()].clone();
        row["codexHome"] = serde_json::json!("terminal");
        store.edit(|data| {
            data.conversations.insert(tab, serde_json::from_value(row).unwrap());
            Ok(())
        }).unwrap();
        drop(store);
        let reopened = Store::open(runtime.path()).unwrap();
        let row = &reopened.view().unwrap().conversations[&tab];
        assert!(!row.legacy_codex());
        let saved = serde_json::to_value(row).unwrap();
        assert_eq!(saved["codexHome"], "terminal");
        assert!(!reopened.directory().join(OLD_LEDGER_COPY).exists());
    }

    #[test]
    fn samehome_a_failed_migration_preserves_both_files_and_retries_the_identical_copy() {
        let runtime = tempfile::tempdir().unwrap();
        let original = old_ledger_case(2, Uuid::new_v4(), Uuid::new_v4());
        let (directory, bytes) = install_old_ledger(runtime.path(), &original);
        let held = fail_saves_for_test(|| Store::open(runtime.path())).unwrap();
        assert_eq!(held.view().err(), Some("trial_store_unconfirmed"));
        assert_eq!(fs::read(directory.join("ledger.json")).unwrap(), bytes);
        assert_eq!(fs::read(directory.join(OLD_LEDGER_COPY)).unwrap(), bytes);
        drop(held);
        let resumed = Store::open(runtime.path()).unwrap();
        assert_eq!(resumed.view().unwrap().version, 3);
        assert_eq!(fs::read(directory.join(OLD_LEDGER_COPY)).unwrap(), bytes);
    }

    #[test]
    fn recovery5_backup_after_a_rollback_and_an_added_conversation_keeps_both_versions() {
        use crate::agent_wire::tree_stop::fake::FakeProcesses;
        let runtime = tempfile::tempdir().unwrap();
        let processes = FakeProcesses::default();
        let (first, first_thread) = (Uuid::new_v4(), Uuid::new_v4());
        let original = old_ledger_case(2, first, first_thread);
        let (directory, first_bytes) = install_old_ledger(runtime.path(), &original);
        let ledger = directory.join("ledger.json");
        let backup = directory.join(OLD_LEDGER_COPY);
        let second = directory.join("ledger.pre-v3-2.json");
        let upgraded = Store::open_with(runtime.path(), &processes).unwrap();
        assert_eq!(upgraded.view().unwrap().version, 3);
        drop(upgraded);

        // Restore the original, add another conversation in the old format and upgrade again.
        fs::copy(&backup, &ledger).unwrap();
        let mut restored: serde_json::Value = serde_json::from_slice(&fs::read(&ledger).unwrap()).unwrap();
        assert_eq!(restored, original);
        let (added, added_thread) = (Uuid::new_v4(), Uuid::new_v4());
        let mut row = restored["conversations"][first.to_string()].clone();
        row["tab"] = serde_json::json!(added);
        row["allocation"] = serde_json::json!(Uuid::new_v4());
        row["session"]["id"] = serde_json::json!(added_thread);
        row["draft"] = serde_json::json!("added after rollback");
        restored["conversations"][added.to_string()] = row;
        let second_bytes = format!("{}\r\n", serde_json::to_string_pretty(&restored).unwrap()).into_bytes();
        fs::write(&ledger, &second_bytes).unwrap();

        let mut reopened = Store::open_with(runtime.path(), &processes).unwrap();
        let data = reopened.view().unwrap();
        assert_eq!(data.version, 3);
        assert_eq!(data.conversations.len(), 2);
        assert_eq!(data.conversations[&first].thread(), Some(first_thread));
        assert_eq!(data.conversations[&added].thread(), Some(added_thread));
        assert_eq!(data.conversations[&added].draft, "added after rollback");
        reopened.edit(|data| {
            data.conversations.get_mut(&added).unwrap().draft = "kept".into();
            Ok(())
        }).unwrap();
        drop(reopened);
        let again = Store::open_with(runtime.path(), &processes).unwrap();
        assert_eq!(again.view().unwrap().conversations[&added].draft, "kept");
        assert_eq!(fs::read(&backup).unwrap(), first_bytes);
        assert_eq!(fs::read(&second).unwrap(), second_bytes);
        assert!(!directory.join("ledger.pre-v3-3.json").exists());
    }

    #[test]
    fn recovery5_backup_skips_busy_names_and_reuses_the_numbered_copy_after_a_failed_save() {
        use crate::agent_wire::tree_stop::fake::FakeProcesses;
        let runtime = tempfile::tempdir().unwrap();
        let processes = FakeProcesses::default();
        let original = old_ledger_case(2, Uuid::new_v4(), Uuid::new_v4());
        let (directory, bytes) = install_old_ledger(runtime.path(), &original);
        let occupied = directory.join(OLD_LEDGER_COPY);
        let second = directory.join("ledger.pre-v3-2.json");
        let third = directory.join("ledger.pre-v3-3.json");
        let fourth = directory.join("ledger.pre-v3-4.json");
        fs::create_dir(&occupied).unwrap();
        fs::write(occupied.join("keep"), b"previous directory").unwrap();
        fs::write(&second, b"previous file").unwrap();
        fs::write(&fourth, b"another file").unwrap();
        let held = fail_saves_for_test(|| Store::open_with(runtime.path(), &processes)).unwrap();
        assert_eq!(held.view().err(), Some("trial_store_unconfirmed"));
        assert_eq!(fs::read(directory.join("ledger.json")).unwrap(), bytes);
        assert_eq!(fs::read(&third).unwrap(), bytes);
        drop(held);

        let reopened = Store::open_with(runtime.path(), &processes).unwrap();
        assert_eq!(reopened.view().unwrap().version, 3);
        assert_eq!(fs::read(occupied.join("keep")).unwrap(), b"previous directory");
        assert_eq!(fs::read(&second).unwrap(), b"previous file");
        assert_eq!(fs::read(&third).unwrap(), bytes);
        assert_eq!(fs::read(&fourth).unwrap(), b"another file");
        assert!(!directory.join("ledger.pre-v3-5.json").exists());
    }

    #[test]
    fn samehome_an_occupied_backup_name_is_preserved_and_the_next_name_is_used() {
        for is_directory in [false, true] {
            let runtime = tempfile::tempdir().unwrap();
            let original = old_ledger_case(2, Uuid::new_v4(), Uuid::new_v4());
            let (directory, bytes) = install_old_ledger(runtime.path(), &original);
            let backup = directory.join(OLD_LEDGER_COPY);
            let mut earlier = bytes.clone();
            earlier[0] = b'\t'; // Even equal-length JSON with different whitespace is a different copy.
            if is_directory {
                fs::create_dir(&backup).unwrap();
            } else {
                fs::write(&backup, &earlier).unwrap();
            }
            let store = Store::open(runtime.path()).unwrap();
            assert_eq!(store.view().unwrap().version, 3);
            assert_eq!(fs::read(directory.join("ledger.pre-v3-2.json")).unwrap(), bytes);
            if is_directory {
                assert!(backup.is_dir());
            } else {
                assert_eq!(fs::read(&backup).unwrap(), earlier);
            }
        }
    }

    #[test]
    fn samehome_invalid_old_data_never_claims_the_one_backup_slot() {
        let runtime = tempfile::tempdir().unwrap();
        let original = old_ledger_case(2, Uuid::new_v4(), Uuid::nil());
        let (directory, bytes) = install_old_ledger(runtime.path(), &original);
        assert!(Store::open(runtime.path()).is_err());
        assert_eq!(fs::read(directory.join("ledger.json")).unwrap(), bytes);
        assert!(!directory.join(OLD_LEDGER_COPY).exists());
    }

    #[test]
    fn c3g_a_first_version_ledger_moves_to_the_third_and_keeps_every_codex_record() {
        let runtime = tempfile::tempdir().unwrap();
        let directory = open_migration_fixture(runtime.path()).directory().to_path_buf();
        let (account, tab, opening, thread, child) =
            (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        fs::write(directory.join("ledger.json"),
            serde_json::to_vec(&first_version_ledger(account, tab, opening, thread, child)).unwrap()).unwrap();

        let store = open_migration_fixture(runtime.path());
        let data = store.view().unwrap();
        assert_eq!(data.accounts.codex, AccountState { account, verified: true, switch_uncertain: false });
        for agent in [AgentKind::Gemini, AgentKind::Grok, AgentKind::Claude] {
            let state = data.accounts.get(agent);
            assert!(!state.account.is_nil() && state.account != account && !state.verified && !state.switch_uncertain);
        }
        assert_eq!(data.children.len(), 1);
        let recorded = data.codex_child().unwrap();
        assert_eq!((recorded.generation, &recorded.phase, &recorded.targets), (child, &Phase::Observed { pid: 4242, birth: 7 }, &vec![tab]));
        assert!(store.child_from_earlier_boot());
        let closed = &data.conversations[&tab];
        assert_eq!((closed.agent, closed.session.clone(), closed.thread()), (AgentKind::Codex, Some(SessionId::Codex(thread)), Some(thread)));
        assert_eq!((closed.account, closed.archived, closed.draft.as_str()), (account, true, "sample draft"));
        assert_eq!(closed.cwd, PathBuf::from("C:\\fixture\\サンプル企画"));
        assert_eq!((data.conversations[&opening].agent, data.conversations[&opening].session.clone()), (AgentKind::Codex, None));
        assert_eq!(data.closed_head().unwrap().tab, tab);
        assert_eq!(data.close_order, 3);
        assert_eq!(serde_json::to_value(&data.closes[&Uuid::nil()]).unwrap(), first_version_close(tab));
        assert_eq!(data.closes[&Uuid::nil()].recoverable().count(), 1);

        // It was written back as version 3, and reading it again changes nothing.
        let bytes = fs::read(directory.join("ledger.json")).unwrap();
        let written: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(written["version"], 3);
        assert_eq!(written["children"]["codex"]["generation"], serde_json::json!(child));
        assert_eq!(written["conversations"][tab.to_string()]["session"], serde_json::json!({"port": "codex", "id": thread}));
        assert!(written.get("account").is_none() && written.get("child").is_none());
        let again = open_migration_fixture(runtime.path());
        assert_eq!(again.view().unwrap().accounts, data.accounts);
        assert_eq!(fs::read(directory.join("ledger.json")).unwrap(), bytes);
    }

    #[test]
    fn c3g_a_ledger_of_an_unknown_version_or_with_a_missing_or_nil_account_is_refused() {
        let runtime = tempfile::tempdir().unwrap();
        let directory = Store::open(runtime.path()).unwrap().directory().to_path_buf();
        let good: serde_json::Value = serde_json::from_slice(&fs::read(directory.join("ledger.json")).unwrap()).unwrap();
        assert_eq!(good["version"], 3);
        let mut wrong = Vec::new();
        for version in [serde_json::json!(0), serde_json::json!(5), serde_json::json!("2"), serde_json::Value::Null] {
            let mut ledger = good.clone();
            ledger["version"] = version;
            wrong.push(ledger);
        }
        let mut missing = good.clone();
        missing["accounts"].as_object_mut().unwrap().remove("grok");
        wrong.push(missing);
        let mut nil = good.clone();
        nil["accounts"]["claude"]["account"] = serde_json::json!(Uuid::nil());
        wrong.push(nil);
        let mut unknown = good.clone();
        unknown["accounts"]["cursor"] = good["accounts"]["codex"].clone();
        wrong.push(unknown);
        let mut slot = good.clone();
        slot["children"] = serde_json::json!({"cursor": {
            "operation": Uuid::new_v4(), "generation": Uuid::new_v4(), "phase": "Prepared", "targets": [], "boot_session": null,
        }});
        wrong.push(slot);
        let mut first = good.clone();
        first["version"] = serde_json::json!(1);
        wrong.push(first);
        for ledger in wrong {
            fs::write(directory.join("ledger.json"), serde_json::to_vec(&ledger).unwrap()).unwrap();
            let error = Store::open(runtime.path()).err().unwrap_or_else(|| panic!("{ledger}"));
            // Review F-07: a later version's ledger is told apart, so that boot can say so.
            assert_eq!(is_newer(&error), ledger["version"] == 5, "{ledger}");
        }
        fs::write(directory.join("ledger.json"), serde_json::to_vec(&good).unwrap()).unwrap();
        assert!(Store::open(runtime.path()).is_ok());
    }

    /// Review F-03: a conversation's port id must be its agent's kind and well formed.
    #[test]
    fn c3g_a_ledger_whose_conversation_has_another_agent_s_port_id_is_refused() {
        let runtime = tempfile::tempdir().unwrap();
        let tab = Uuid::new_v4();
        let directory = {
            let mut store = Store::open(runtime.path()).unwrap();
            store.edit(|data| {
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(),
                    place: Place { workspace_id: "workspace".into(), pane_id: "pane".into() },
                    cwd: PathBuf::from("fixture"), preferences: Preferences::default(), agent: AgentKind::Codex,
                    codex_home: Some(CodexHome::Terminal), session: Some(SessionId::Codex(Uuid::new_v4())), draft: String::new(),
                    account: data.accounts.codex.account, archived: false,
                });
                Ok(())
            }).unwrap();
            store.directory().to_path_buf()
        };
        let good: serde_json::Value = serde_json::from_slice(&fs::read(directory.join("ledger.json")).unwrap()).unwrap();
        let with = |agent: &str, session: serde_json::Value| {
            let mut ledger = good.clone();
            let row = &mut ledger["conversations"][tab.to_string()];
            row["agent"] = serde_json::json!(agent);
            row["session"] = session;
            ledger
        };
        let open = |ledger: &serde_json::Value| {
            fs::write(directory.join("ledger.json"), serde_json::to_vec(ledger).unwrap()).unwrap();
            Store::open(runtime.path()).is_ok()
        };
        let acp = |id: &str| serde_json::json!({"port": "acp", "id": id});
        let claude = |id: &str| serde_json::json!({"port": "claude", "id": id});
        for ledger in [
            with("codex", acp("session-1")),
            with("codex", claude("session-1")),
            with("gemini", serde_json::json!({"port": "codex", "id": Uuid::new_v4()})),
            with("claude", acp("session-1")),
            with("codex", serde_json::json!({"port": "codex", "id": Uuid::nil()})),
            with("grok", acp("")),
            with("claude", claude("session\u{7}bell")),
            with("gemini", acp(&"s".repeat(257))),
        ] {
            assert!(!open(&ledger), "{ledger}");
        }
        for ledger in [
            good.clone(),
            with("gemini", acp("session-1")),
            with("grok", acp("session-1")),
            with("claude", claude("session-1")),
            with("claude", serde_json::Value::Null),
        ] {
            assert!(open(&ledger), "{ledger}");
        }
        // An agent other than Codex has no Codex thread, whatever the record says.
        let store = Store::open(runtime.path()).unwrap();
        let mut row = store.view().unwrap().conversations[&tab].clone();
        row.agent = AgentKind::Gemini;
        row.session = Some(SessionId::Codex(Uuid::new_v4()));
        assert_eq!(row.thread(), None);
        row.agent = AgentKind::Codex;
        assert!(row.thread().is_some());
    }
}
