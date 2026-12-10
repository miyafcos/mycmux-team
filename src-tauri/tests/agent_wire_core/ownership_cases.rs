use crate::core::{ownership::*, recovery::*};
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn id(n: u128) -> Uuid { Uuid::from_u128(n) }

pub(super) fn target(tab: u128, thread: Option<u128>) -> Target {
    Target {
        window: id(1), window_label: "fixture-window".into(), publication: 1,
        workspace: id(2), pane: id(3), tab: id(tab), pty: "fixture-pty".into(),
        pty_generation: 4, account: Account { home: PathBuf::from("fixture-home"), epoch: id(5) },
        cwd: PathBuf::from("fixture-cwd"), thread: thread.map(id),
    }
}

#[test]
fn c1r_001_c1fr_001_same_home_claims_survive_account_epoch_and_selecting_is_exclusive() {
    let root = tempfile::tempdir().unwrap();
    let mut owners = Reservations::open(&root.path().join("owners.json")).unwrap();
    let known = target(12, Some(101));
    let ticket = owners.reserve(known.clone(), Writer::Direct, id(22)).unwrap();
    let mut alias = target(13, Some(101));
    alias.account.epoch = id(41);
    assert_eq!(owners.reserve(alias, Writer::Terminal, id(23)), Err(Denial::Conflict(ticket)));
    assert_eq!(owners.reserve(target(14, None), Writer::Selecting, id(24)), Err(Denial::Conflict(ticket)));
    let independent = target(15, Some(102));
    assert!(owners.reserve(independent, Writer::Direct, id(25)).is_ok());
}

#[test]
fn c1b_r008_late_thread_is_durable_and_older_operations_cannot_release_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("owners.json");
    let mut owners = Reservations::open(&path).unwrap();
    let proposed = target(12, None);
    let ticket = owners.reserve(proposed.clone(), Writer::Direct, id(22)).unwrap();
    owners.mark_unknown(ticket).unwrap();
    let mut restarted = Reservations::open(&path).unwrap();
    assert_eq!(restarted.owner(id(12)).unwrap().unwrap().phase, Phase::Unknown);
    assert_eq!(restarted.bind(ticket, id(100), Path::new("other-cwd")), Err(Denial::Stale));
    restarted.bind(ticket, id(101), &proposed.cwd).unwrap();
    let persisted = Reservations::open(&path).unwrap();
    assert_eq!(persisted.owner(id(12)).unwrap().unwrap().target.thread, Some(id(101)));
    let stale = Ticket { operation: id(999), ..ticket };
    assert_eq!(restarted.reject(stale), Err(Denial::Stale));
    assert!(restarted.reserve(target(18, Some(101)), Writer::Terminal, id(24)).is_err());
}

#[test]
fn c1fr_009_rejected_open_releases_only_its_own_reservation() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = Reservations::open(&dir.path().join("owners.json")).unwrap();
    let selected = target(12, Some(101));
    let older = owners.reserve(selected.clone(), Writer::Direct, id(22)).unwrap();
    owners.reject(older).unwrap();
    let newer = owners.reserve(selected, Writer::Terminal, id(23)).unwrap();
    assert_eq!(owners.reject(older), Err(Denial::Stale));
    assert_eq!(owners.owner(id(12)).unwrap().unwrap().ticket, newer);
}

#[test]
fn c1r_002_c1fr_010_unsubscribe_ack_needs_all_loaded_pages_and_retry_survives_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = Reservations::open(&dir.path().join("owners.json")).unwrap();
    let selected = target(12, Some(101));
    let running = owners.reserve(selected.clone(), Writer::Direct, id(22)).unwrap();
    owners.bind(running, id(101), &selected.cwd).unwrap();
    let rejected = owners.unsubscribe(running).unwrap();
    owners.unsubscribe_reply(running, rejected, false).unwrap();
    assert!(owners.owner(id(12)).unwrap().is_some());
    let released = owners.unsubscribe(running).unwrap();
    assert_eq!(owners.unsubscribe_reply(running, rejected, true), Err(Denial::Stale));
    owners.unsubscribe_reply(running, released, true).unwrap();
    assert_eq!(owners.owner(id(12)).unwrap().unwrap().phase, Phase::AwaitingUnload);

    let mut partial = LoadedThreads::new(released);
    partial.page(released, None, vec![id(201)], Some("next".into())).unwrap();
    assert_eq!(owners.release_unloaded(running, partial), Err(Denial::Unconfirmed));
    let mut still_loaded = LoadedThreads::new(released);
    still_loaded.page(released, None, vec![id(101)], None).unwrap();
    assert_eq!(owners.release_unloaded(running, still_loaded), Err(Denial::Unconfirmed));
    let mut complete = LoadedThreads::new(released);
    complete.page(released, None, vec![id(201)], Some("next".into())).unwrap();
    complete.page(released, Some("next"), vec![id(202)], None).unwrap();
    owners.release_unloaded(running, complete).unwrap();
    assert!(owners.owner(id(12)).unwrap().is_none());
}

#[test]
fn c1fr_002_c1b_r021_c1f2r_016_publication_revokes_old_windows_and_reused_tab_contents() {
    let mut published = Publications::default();
    let selected = target(12, Some(101));
    let mut other = target(13, Some(123));
    other.window = id(601);
    other.account.epoch = id(91);
    published.publish(1, vec![selected.clone(), other.clone()]).unwrap();
    assert!(published.audience(&selected.account).is_empty());
    published.subscribe(&selected, id(901)).unwrap();
    published.subscribe(&other, id(902)).unwrap();
    assert_eq!(published.audience(&selected.account), vec![selected.window]);
    let mut moved = selected.clone();
    moved.publication = 2;
    moved.window = id(31);
    moved.pty_generation = 5;
    moved.account.epoch = id(55);
    moved.thread = Some(id(102));
    other.publication = 2;
    published.publish(2, vec![other, moved.clone()]).unwrap();
    assert!(!published.authorizes(&selected));
    assert!(published.authorizes(&moved));
    assert!(!published.authorizes_delivery(&selected, id(901)));
    assert!(!published.authorizes_delivery(&moved, id(901)));
    assert!(published.audience(&moved.account).is_empty());
    assert_eq!(published.publish(1, vec![selected]), Err(Denial::Stale));
}

#[test]
fn c1r_004_c1fr_003_recovery_needs_group_proof_and_durably_records_new_descendants() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("processes.json");
    let mut recovery = Recovery::open(&path).unwrap();
    let key = ProcessKey { generation: id(10), group: id(11) };
    let ticket = Ticket { tab: id(12), operation: id(22), revision: id(23) };
    let sibling = Ticket { tab: id(13), operation: id(32), revision: id(33) };
    recovery.prepare(key, vec![ticket, sibling]).unwrap();
    recovery.spawning(key).unwrap();
    let mut recovery = Recovery::open(&path).unwrap();
    assert_eq!(recovery.record(key).unwrap().unwrap().phase, ProcessPhase::Spawning);
    let descendant = ProcessIdentity { pid: 41, birth: 502 };
    recovery.observe(key, Observation::Members(key, vec![descendant])).unwrap();
    let unrelated = ProcessKey { generation: id(20), group: key.group };
    assert_eq!(recovery.observe(key, Observation::EmptySealed(unrelated)), Err(Denial::Stale));
    assert_eq!(recovery.observe(key, Observation::Unverified), Err(Denial::Unconfirmed));
    let mut recovery = Recovery::open(&path).unwrap();
    assert_eq!(recovery.record(key).unwrap().unwrap().members, vec![descendant]);
    assert_eq!(recovery.retire_test_group(key, &[ticket, sibling]), Err(Denial::Unconfirmed));
    recovery.observe(key, Observation::EmptySealed(key)).unwrap();
    assert_eq!(recovery.retire_test_group(key, &[ticket]), Err(Denial::Stale));
    recovery.retire_test_group(key, &[sibling, ticket]).unwrap();
    assert!(Recovery::open(&path).unwrap().record(key).unwrap().is_none());
}

#[test]
fn c1f2r_015_spawn_intent_exists_before_native_pid_is_known() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("processes.json");
    let key = ProcessKey { generation: id(10), group: id(11) };
    let ticket = Ticket { tab: id(12), operation: id(22), revision: id(23) };
    let mut recovery = Recovery::open(&path).unwrap();
    recovery.prepare(key, vec![ticket]).unwrap();
    let mut restarted = Recovery::open(&path).unwrap();
    assert_eq!(restarted.record(key).unwrap().unwrap().phase, ProcessPhase::Prepared);
    restarted.spawning(key).unwrap();
    let mut restarted = Recovery::open(&path).unwrap();
    assert_eq!(restarted.record(key).unwrap().unwrap().phase, ProcessPhase::Spawning);
    assert!(restarted.record(key).unwrap().unwrap().members.is_empty());
    assert_eq!(restarted.retire_test_group(key, &[ticket]), Err(Denial::Unconfirmed));
    restarted.observe(key, Observation::EmptySealed(key)).unwrap();
    restarted.retire_test_group(key, &[ticket]).unwrap();
}

#[test]
fn durable_group_completion_is_exact_and_stops_the_same_conversation() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = Reservations::open(&dir.path().join("owners.json")).unwrap();
    let mut recovery = Recovery::open(&dir.path().join("processes.json")).unwrap();
    let key = ProcessKey { generation: id(410), group: id(411) };
    let first = target(12, Some(101));
    let second = target(13, Some(102));
    let first_ticket = owners.reserve(first.clone(), Writer::Direct, id(422)).unwrap();
    let second_ticket = owners.reserve(second.clone(), Writer::Direct, id(423)).unwrap();
    recovery.prepare(key, vec![first_ticket, second_ticket]).unwrap();
    owners.associate_process(first_ticket, key).unwrap();
    owners.associate_process(second_ticket, key).unwrap();
    recovery.spawning(key).unwrap();
    owners.bind(first_ticket, id(101), &first.cwd).unwrap();
    owners.bind(second_ticket, id(102), &second.cwd).unwrap();
    assert!(owners.requires_recovery().unwrap());
    recovery.observe(key, Observation::EmptySealed(key)).unwrap();
    assert_eq!(recovery.complete(key, &[first_ticket], &mut owners), Err(Denial::Stale));
    assert!(owners.owner(id(12)).unwrap().is_some());
    recovery.complete(key, &[second_ticket, first_ticket], &mut owners).unwrap();
    assert_eq!(owners.stopped(id(12)).unwrap().unwrap().target, first);
    assert_eq!(owners.stopped(id(13)).unwrap().unwrap().target, second);
    assert!(recovery.record(key).unwrap().is_none());
    assert!(!owners.requires_recovery().unwrap());
}

#[test]
fn corrupt_journal_is_unavailable_and_can_be_reloaded() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("owners.json");
    let mut owners = Reservations::open(&path).unwrap();
    let ticket = owners.reserve(target(12, Some(101)), Writer::Direct, id(22)).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&path, b"fixture-corruption").unwrap();
    assert!(matches!(Reservations::open(&path), Err(Denial::Storage)));
    assert_eq!(owners.reload(), Err(Denial::Storage));
    assert_eq!(owners.requires_recovery(), Err(Denial::Storage));
    std::fs::write(&path, bytes).unwrap();
    owners.reload().unwrap();
    assert_eq!(owners.owner(id(12)).unwrap().unwrap().ticket, ticket);
}

#[test]
fn c1fr_022_disappeared_owner_ledger_is_not_a_proven_empty_ledger() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("owners.json");
    let mut owners = Reservations::open(&path).unwrap();
    owners.reserve(target(12, Some(101)), Writer::Direct, id(22)).unwrap();
    let saved = dir.path().join("fixture-retired.json");
    std::fs::rename(&path, &saved).unwrap();
    assert_eq!(owners.reload(), Err(Denial::Storage));
    assert_eq!(owners.requires_recovery(), Err(Denial::Storage));
    std::fs::rename(&saved, &path).unwrap();
    owners.reload().unwrap();
    assert!(owners.requires_recovery().unwrap());
}

#[test]
fn admission_limit_keeps_unconfirmed_owners_and_allows_verified_retry() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = Reservations::open(&dir.path().join("owners.json")).unwrap();
    let mut first = None;
    for number in 1..=8 {
        let ticket = owners.reserve(target(100 + number, Some(200 + number)), Writer::Direct, id(300 + number)).unwrap();
        if first.is_none() {
            owners.mark_unknown(ticket).unwrap();
            first = Some(ticket);
        }
    }
    let next = target(120, Some(221));
    assert_eq!(owners.reserve(next.clone(), Writer::Direct, id(320)), Err(Denial::Capacity));
    assert_eq!(owners.owner(first.unwrap().tab).unwrap().unwrap().phase, Phase::Unknown);
    owners.reject(first.unwrap()).unwrap();
    assert!(owners.reserve(next, Writer::Direct, id(321)).is_ok());
}
