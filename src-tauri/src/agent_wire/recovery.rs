//! Recovery records bind a native group proof to the exact writer tickets.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use uuid::Uuid;

use super::durable::Durable;
use super::ownership::{Denial, Reservations, Ticket};

const MAX_GROUPS: usize = 8;
const MAX_MEMBERS: usize = 256;
const MAX_GROUP_TARGETS: usize = 8;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ProcessKey {
    pub generation: Uuid,
    pub group: Uuid,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ProcessIdentity {
    pub pid: u32,
    pub birth: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) enum ProcessPhase {
    Prepared,
    Spawning,
    Identified,
    Gone,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ProcessRecord {
    pub key: ProcessKey,
    pub phase: ProcessPhase,
    pub members: Vec<ProcessIdentity>,
    pub targets: Vec<Ticket>,
}

#[derive(Clone, Debug)]
pub(crate) enum Observation {
    /// A complete membership observation from the matching managed group.
    Members(ProcessKey, Vec<ProcessIdentity>),
    /// The verified group is sealed to new entrants and contains no processes.
    EmptySealed(ProcessKey),
    Unverified,
}

pub(crate) struct Gone<'a>(&'a ProcessRecord);

impl Gone<'_> {
    pub(super) fn key(&self) -> ProcessKey { self.0.key }
    pub(super) fn targets(&self) -> &[Ticket] { &self.0.targets }
}

pub(crate) struct Recovery {
    store: Durable<BTreeMap<Uuid, ProcessRecord>>,
}

impl Recovery {
    pub(crate) fn open(path: &Path) -> Result<Self, Denial> {
        Ok(Self { store: Durable::open(path)? })
    }

    pub(crate) fn open_existing(path: &Path) -> Result<Self, Denial> {
        Ok(Self { store: Durable::open_existing(path)? })
    }

    pub(crate) fn reload(&mut self) -> Result<(), Denial> {
        self.store.reload()
    }

    pub(crate) fn prepare(&mut self, key: ProcessKey, mut targets: Vec<Ticket>) -> Result<(), Denial> {
        if key.generation.is_nil() || key.group.is_nil() || targets.is_empty() || targets.len() > MAX_GROUP_TARGETS {
            return Err(Denial::Stale);
        }
        targets.sort_unstable();
        if targets.windows(2).any(|pair| pair[0].tab == pair[1].tab) {
            return Err(Denial::Stale);
        }
        self.store.update(|rows| {
            if rows.contains_key(&key.group) || rows.values().any(|record| {
                record.targets.iter().any(|target| targets.iter().any(|new| target.tab == new.tab))
            }) {
                return Err(Denial::Stale);
            }
            if rows.len() >= MAX_GROUPS {
                return Err(Denial::Capacity);
            }
            rows.insert(key.group, ProcessRecord {
                key, targets, members: Vec::new(), phase: ProcessPhase::Prepared,
            });
            Ok(())
        })
    }

    /// Persist before invoking native process creation or assigning membership.
    pub(crate) fn spawning(&mut self, key: ProcessKey) -> Result<(), Denial> {
        self.store.update(|rows| {
            let record = current(rows, key)?;
            if record.phase != ProcessPhase::Prepared {
                return Err(Denial::Stale);
            }
            record.phase = ProcessPhase::Spawning;
            Ok(())
        })
    }

    pub(crate) fn record(&self, key: ProcessKey) -> Result<Option<&ProcessRecord>, Denial> {
        Ok(self.store.get()?.get(&key.group).filter(|record| record.key == key))
    }

    pub(crate) fn attach(&mut self, key: ProcessKey, ticket: Ticket) -> Result<(), Denial> {
        self.store.update(|rows| {
            if rows.values().any(|row| row.targets.iter().any(|target| target.tab == ticket.tab)) {
                return Err(Denial::Stale);
            }
            let record = current(rows, key)?;
            if record.phase != ProcessPhase::Identified {
                return Err(Denial::Unconfirmed);
            }
            if record.targets.len() >= MAX_GROUP_TARGETS {
                return Err(Denial::Capacity);
            }
            record.targets.push(ticket);
            record.targets.sort_unstable();
            Ok(())
        })
    }

    pub(crate) fn observe(&mut self, key: ProcessKey, observation: Observation) -> Result<(), Denial> {
        self.store.update(|rows| {
            let record = current(rows, key)?;
            match observation {
                Observation::Members(observed, mut members) => {
                    if observed != key || !matches!(record.phase, ProcessPhase::Spawning | ProcessPhase::Identified) {
                        return Err(Denial::Stale);
                    }
                    if members.is_empty() || members.len() > MAX_MEMBERS
                        || members.iter().any(|member| member.pid == 0 || member.birth == 0)
                    {
                        return Err(Denial::Unconfirmed);
                    }
                    members.sort_unstable_by_key(|member| member.pid);
                    if members.windows(2).any(|pair| pair[0].pid == pair[1].pid) {
                        return Err(Denial::Unconfirmed);
                    }
                    record.members = members;
                    record.phase = ProcessPhase::Identified;
                }
                Observation::EmptySealed(observed) => {
                    if observed != key {
                        return Err(Denial::Stale);
                    }
                    record.members.clear();
                    record.phase = ProcessPhase::Gone;
                }
                Observation::Unverified => return Err(Denial::Unconfirmed),
            }
            Ok(())
        })
    }

    fn proof(&self, key: ProcessKey, expected: &[Ticket]) -> Result<Gone<'_>, Denial> {
        let row = self.record(key)?.ok_or(Denial::Stale)?;
        let mut expected = expected.to_vec();
        expected.sort_unstable();
        if row.targets != expected {
            return Err(Denial::Stale);
        }
        if row.phase != ProcessPhase::Gone {
            return Err(Denial::Unconfirmed);
        }
        Ok(Gone(row))
    }

    pub(crate) fn complete(
        &mut self,
        key: ProcessKey,
        expected: &[Ticket],
        owners: &mut Reservations,
    ) -> Result<(), Denial> {
        let proof = self.proof(key, expected)?;
        owners.release_recovered(&proof)?;
        self.release(key, expected)
    }

    pub(crate) fn detach_unloaded(
        &mut self,
        key: ProcessKey,
        ticket: Ticket,
        owners: &Reservations,
    ) -> Result<(), Denial> {
        if owners.stopped(ticket.tab)?.is_none_or(|row| row.ticket != ticket || !row.belongs_to(key)) {
            return Err(Denial::Unconfirmed);
        }
        self.store.update(|rows| {
            let record = current(rows, key)?;
            let position = record.targets.binary_search(&ticket).map_err(|_| Denial::Stale)?;
            record.targets.remove(position);
            Ok(())
        })
    }

    fn release(&mut self, key: ProcessKey, expected: &[Ticket]) -> Result<(), Denial> {
        self.proof(key, expected)?;
        self.store.update(|rows| { rows.remove(&key.group); Ok(()) })
    }

    #[cfg(test)]
    pub(crate) fn retire_test_group(&mut self, key: ProcessKey, expected: &[Ticket]) -> Result<(), Denial> {
        self.release(key, expected)
    }
}

fn current(rows: &mut BTreeMap<Uuid, ProcessRecord>, key: ProcessKey) -> Result<&mut ProcessRecord, Denial> {
    rows.get_mut(&key.group).filter(|row| row.key == key).ok_or(Denial::Stale)
}
