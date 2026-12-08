//! Writer tickets, durable release proof, and authorization for accepted layouts.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

use super::durable::Durable;
use super::recovery::{Gone, ProcessKey};

const MAX_WRITERS: usize = 8;
const MAX_STOPPED: usize = 512;
const MAX_LOADED_THREADS: usize = 4096;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Account {
    /// Canonical, verified Codex home from the application, never renderer input.
    pub home: PathBuf,
    pub epoch: Uuid,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Target {
    pub window: Uuid,
    pub window_label: String,
    pub publication: u64,
    pub workspace: Uuid,
    pub pane: Uuid,
    pub tab: Uuid,
    pub pty: String,
    pub pty_generation: u64,
    pub account: Account,
    pub cwd: PathBuf,
    pub thread: Option<Uuid>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) enum Writer {
    Direct,
    Terminal,
    Selecting,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    Reserved,
    Active,
    Unknown,
    Unsubscribing,
    AwaitingUnload,
    Stopped,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub(crate) struct Ticket {
    pub tab: Uuid,
    pub operation: Uuid,
    pub revision: Uuid,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Reservation {
    pub target: Target,
    pub ticket: Ticket,
    pub writer: Writer,
    pub phase: Phase,
    accepted: bool,
    release: Option<Uuid>,
    process: Option<ProcessKey>,
}

impl Reservation {
    pub(super) fn belongs_to(&self, key: ProcessKey) -> bool {
        self.process == Some(key)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Denial {
    Conflict(Ticket),
    Stale,
    Unconfirmed,
    Capacity,
    Storage,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Owners {
    active: BTreeMap<Uuid, Reservation>,
    stopped: BTreeMap<Uuid, Reservation>,
}

pub(crate) struct Reservations {
    store: Durable<Owners>,
}

impl Reservations {
    /// All callers for one runtime share this instance and serialize operations
    /// with the publication/launch coordinator.
    pub(crate) fn open(path: &Path) -> Result<Self, Denial> {
        Ok(Self { store: Durable::open(path)? })
    }

    pub(crate) fn open_existing(path: &Path) -> Result<Self, Denial> {
        Ok(Self { store: Durable::open_existing(path)? })
    }

    pub(crate) fn reload(&mut self) -> Result<(), Denial> {
        self.store.reload()
    }

    pub(crate) fn owner(&self, tab: Uuid) -> Result<Option<&Reservation>, Denial> {
        Ok(self.store.get()?.active.get(&tab))
    }

    pub(crate) fn stopped(&self, tab: Uuid) -> Result<Option<&Reservation>, Denial> {
        Ok(self.store.get()?.stopped.get(&tab))
    }

    pub(crate) fn requires_recovery(&self) -> Result<bool, Denial> {
        Ok(!self.store.get()?.active.is_empty())
    }

    pub(crate) fn blocks_inference(&self, home: &Path, thread: Option<Uuid>) -> Result<bool, Denial> {
        Ok(self.store.get()?.active.values().any(|row| {
            row.target.account.home == home
                && (row.target.thread.is_none() || thread.is_none() || row.target.thread == thread)
        }))
    }

    pub(crate) fn reserve(&mut self, target: Target, writer: Writer, operation: Uuid) -> Result<Ticket, Denial> {
        if operation.is_nil()
            || matches!((writer, target.thread), (Writer::Terminal, None) | (Writer::Selecting, Some(_)))
        {
            return Err(Denial::Stale);
        }
        self.store.update(|owners| {
            let current = owners.active.values().find(|row| {
                row.ticket.tab == target.tab
                    || row.ticket.operation == operation
                    || (row.target.account.home == target.account.home
                        && (writer == Writer::Selecting
                            || (row.writer == Writer::Selecting && row.target.thread.is_none())
                            || (target.thread.is_some() && row.target.thread == target.thread)))
            });
            if let Some(row) = current {
                return Err(Denial::Conflict(row.ticket));
            }
            if owners.active.len() >= MAX_WRITERS ||
                owners.stopped.len() + owners.active.len() >= MAX_STOPPED
            {
                return Err(Denial::Capacity);
            }
            if let Some(previous) = owners.stopped.get(&target.tab) {
                if previous.target.account != target.account || previous.target.cwd != target.cwd
                    || previous.target.thread != target.thread || previous.ticket.operation == operation
                {
                    return Err(Denial::Stale);
                }
            }
            let ticket = Ticket { tab: target.tab, operation, revision: Uuid::new_v4() };
            owners.active.insert(target.tab, Reservation {
                target, ticket, writer, phase: Phase::Reserved, accepted: false, release: None, process: None,
            });
            Ok(ticket)
        })
    }

    /// Called with the observed server or native selection receipt for this
    /// ticket. A late receipt can identify a thread while recovery is pending.
    pub(crate) fn bind(&mut self, ticket: Ticket, thread: Uuid, cwd: &Path) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            if thread.is_nil() || row.target.cwd != cwd
                || row.target.thread.is_some_and(|expected| expected != thread)
                || !matches!(row.phase, Phase::Reserved | Phase::Unknown)
            {
                return Err(Denial::Stale);
            }
            let home = row.target.account.home.clone();
            if let Some(conflict) = owners.active.values().find(|other| {
                other.ticket != ticket && other.target.account.home == home && other.target.thread == Some(thread)
            }) {
                return Err(Denial::Conflict(conflict.ticket));
            }
            let row = current(&mut owners.active, ticket)?;
            row.target.thread = Some(thread);
            row.accepted = true;
            if row.phase == Phase::Reserved {
                row.phase = Phase::Active;
            }
            owners.stopped.remove(&ticket.tab);
            Ok(())
        })
    }

    pub(crate) fn mark_unknown(&mut self, ticket: Ticket) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            row.phase = Phase::Unknown;
            row.release = None;
            Ok(())
        })
    }

    /// A rejection or verified absence of bytes can release a pending open.
    pub(crate) fn reject(&mut self, ticket: Ticket) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            if row.accepted || !matches!(row.phase, Phase::Reserved | Phase::Unknown) {
                return Err(Denial::Unconfirmed);
            }
            if row.process.is_some() {
                stop(owners, ticket);
            } else {
                owners.active.remove(&ticket.tab);
            }
            Ok(())
        })
    }

    pub(crate) fn unsubscribe(&mut self, ticket: Ticket) -> Result<Uuid, Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            if row.writer != Writer::Direct || !row.accepted
                || !matches!(row.phase, Phase::Active | Phase::Unknown)
            {
                return Err(Denial::Unconfirmed);
            }
            let revision = Uuid::new_v4();
            row.phase = Phase::Unsubscribing;
            row.release = Some(revision);
            Ok(revision)
        })
    }

    pub(crate) fn unsubscribe_reply(&mut self, ticket: Ticket, revision: Uuid, accepted: bool) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            if row.phase != Phase::Unsubscribing || row.release != Some(revision) {
                return Err(Denial::Stale);
            }
            row.phase = if accepted { Phase::AwaitingUnload } else { Phase::Unknown };
            if !accepted {
                row.release = None;
            }
            Ok(())
        })
    }

    pub(crate) fn release_unloaded(&mut self, ticket: Ticket, proof: LoadedThreads) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            let thread = row.target.thread.ok_or(Denial::Unconfirmed)?;
            if row.phase != Phase::AwaitingUnload || row.release != Some(proof.revision)
                || !proof.complete || proof.invalid || proof.threads.contains(&thread)
            {
                return Err(Denial::Unconfirmed);
            }
            stop(owners, ticket);
            Ok(())
        })
    }

    pub(crate) fn associate_process(&mut self, ticket: Ticket, key: ProcessKey) -> Result<(), Denial> {
        self.store.update(|owners| {
            let row = current(&mut owners.active, ticket)?;
            if row.phase != Phase::Reserved || row.process.is_some_and(|process| process != key) {
                return Err(Denial::Stale);
            }
            row.process = Some(key);
            Ok(())
        })
    }

    /// Store every stopped owner before retiring the durable process evidence.
    pub(crate) fn release_recovered(&mut self, proof: &Gone<'_>) -> Result<(), Denial> {
        self.store.update(|owners| {
            for ticket in proof.targets() {
                if let Some(row) = owners.active.get(&ticket.tab) {
                    if row.ticket != *ticket || row.process != Some(proof.key()) {
                        return Err(Denial::Stale);
                    }
                } else if owners.stopped.get(&ticket.tab).is_none_or(|row| row.ticket != *ticket || row.process != Some(proof.key())) {
                    return Err(Denial::Stale);
                }
            }
            for ticket in proof.targets() {
                stop(owners, *ticket);
            }
            Ok(())
        })
    }
}

fn current(rows: &mut BTreeMap<Uuid, Reservation>, ticket: Ticket) -> Result<&mut Reservation, Denial> {
    rows.get_mut(&ticket.tab).filter(|row| row.ticket == ticket).ok_or(Denial::Stale)
}

fn stop(owners: &mut Owners, ticket: Ticket) {
    if let Some(mut row) = owners.active.remove(&ticket.tab) {
        row.release = None;
        row.phase = Phase::Stopped;
        owners.stopped.insert(ticket.tab, row);
    }
}

pub(crate) struct LoadedThreads {
    revision: Uuid,
    cursor: Option<String>,
    cursors: BTreeSet<String>,
    threads: BTreeSet<Uuid>,
    complete: bool,
    invalid: bool,
}

impl LoadedThreads {
    pub(crate) fn new(revision: Uuid) -> Self {
        Self {
            revision, cursor: None, cursors: BTreeSet::new(),
            threads: BTreeSet::new(), complete: false, invalid: false,
        }
    }

    pub(crate) fn page(
        &mut self,
        revision: Uuid,
        requested: Option<&str>,
        threads: Vec<Uuid>,
        next: Option<String>,
    ) -> Result<(), Denial> {
        if self.invalid || self.complete || revision != self.revision || requested != self.cursor.as_deref() {
            self.invalid = true;
            return Err(Denial::Stale);
        }
        if threads.len() > MAX_LOADED_THREADS - self.threads.len()
            || self.cursors.len() >= MAX_LOADED_THREADS
            || next.as_ref().is_some_and(|cursor| cursor.is_empty() || cursor.len() > 1024
                || !self.cursors.insert(cursor.clone()))
        {
            self.invalid = true;
            return Err(Denial::Capacity);
        }
        self.threads.extend(threads);
        self.complete = next.is_none();
        self.cursor = next;
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Publications {
    generation: u64,
    rows: BTreeMap<Uuid, Target>,
    subscriptions: BTreeMap<Uuid, Uuid>,
}

impl Publications {
    /// The caller passes the complete accepted layout, including removals.
    pub(crate) fn publish(&mut self, generation: u64, targets: Vec<Target>) -> Result<(), Denial> {
        if generation <= self.generation {
            return Err(Denial::Stale);
        }
        let mut rows = BTreeMap::new();
        for target in targets {
            if target.publication != generation || rows.insert(target.tab, target).is_some() {
                return Err(Denial::Stale);
            }
        }
        self.generation = generation;
        self.rows = rows;
        self.subscriptions.clear();
        Ok(())
    }

    pub(crate) fn authorizes(&self, target: &Target) -> bool {
        self.rows.get(&target.tab) == Some(target)
    }

    pub(crate) fn subscribe(&mut self, target: &Target, subscription: Uuid) -> Result<(), Denial> {
        if !self.authorizes(target) || subscription.is_nil() {
            return Err(Denial::Stale);
        }
        self.subscriptions.insert(target.tab, subscription);
        Ok(())
    }

    pub(crate) fn authorizes_delivery(&self, target: &Target, subscription: Uuid) -> bool {
        self.authorizes(target) && self.subscriptions.get(&target.tab) == Some(&subscription)
    }

    pub(crate) fn audience(&self, account: &Account) -> Vec<Uuid> {
        self.subscriptions.keys().filter_map(|tab| self.rows.get(tab))
            .filter(|row| &row.account == account).map(|row| row.window)
            .collect::<BTreeSet<_>>().into_iter().collect()
    }
}
