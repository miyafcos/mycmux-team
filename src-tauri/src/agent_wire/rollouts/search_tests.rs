use super::*;
use chrono::{DateTime, Duration, FixedOffset, Utc};
use std::cell::Cell;

thread_local! {
    static DIRECTORY_READS: Cell<usize> = const { Cell::new(0) };
}

pub(super) fn count_directory() {
    DIRECTORY_READS.with(|n| n.set(n.get() + 1));
}

fn search(home: &Path, thread: Uuid) -> (Result<Discovery, &'static str>, usize) {
    DIRECTORY_READS.with(|n| n.set(0));
    let result = find_rollout(home, thread);
    (result, DIRECTORY_READS.with(Cell::get))
}

fn found(home: &Path, thread: Uuid, expected: &Path) -> usize {
    let (result, reads) = search(home, thread);
    let scan = result.expect("expected one verified rollout");
    let expected = expected.canonicalize().unwrap();
    assert_eq!(scan.rollout(), Some(expected.as_path()));
    reads
}

fn refused(home: &Path, thread: Uuid, reason: &'static str) -> usize {
    let (result, reads) = search(home, thread);
    assert_eq!(result.err(), Some(reason));
    reads
}

type Stamp = DateTime<FixedOffset>;

fn stamp(text: &str) -> Stamp {
    DateTime::parse_from_rfc3339(text).unwrap()
}

// Use fixed synthetic IDs without requiring uuid's optional v7 generator.
fn v7(at: Stamp, serial: u32) -> Uuid {
    let mut bytes = [0u8; 16];
    bytes[..6].copy_from_slice(&at.timestamp_millis().to_be_bytes()[2..]);
    bytes[6] = 0x70;
    bytes[8] = 0x80;
    bytes[12..].copy_from_slice(&serial.to_be_bytes());
    Uuid::from_bytes(bytes)
}

fn day(home: &Path, at: Stamp) -> PathBuf {
    home.join("sessions").join(at.format("%Y/%m/%d").to_string())
}

fn name(at: Stamp, thread: Uuid) -> String {
    format!("rollout-{}-{thread}.jsonl", at.format("%Y-%m-%dT%H-%M-%S"))
}

fn plain(path: &Path, header_id: Uuid) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let header = serde_json::json!({"type":"session_meta","payload":{"id":header_id.to_string()}});
    fs::write(path, format!("{header}\n")).unwrap();
}

fn compressed(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path.with_extension("jsonl.zst"), b"").unwrap();
}

#[test]
fn twenty_thousand_rollouts_need_at_most_three_daily_directories() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let first = stamp("2025-03-01T12:00:00+09:00");
    let at = first + Duration::days(50);
    let thread = v7(at, 200);
    let expected = day(home, at).join(name(at, thread));
    // 100 dates x 200 files, including the target. Only its header is needed.
    for offset in 0..100 {
        let date = first + Duration::days(offset);
        let dir = day(home, date);
        fs::create_dir_all(&dir).unwrap();
        for serial in 1..=200 {
            let id = v7(date, serial);
            let path = dir.join(name(date, id));
            if id == thread {
                plain(&path, id);
            } else if serial % 4 == 0 {
                File::create(path).unwrap();
            } else {
                File::create(path.with_extension("jsonl.zst")).unwrap();
            }
        }
    }
    let reads = found(home, thread, &expected);
    assert!((1..=3).contains(&reads), "read {reads} directories for 20,000 files");
}

#[test]
fn midnight_on_either_side_of_utc_keeps_the_search_in_the_three_days() {
    for local in ["2025-03-01T00:00:00.001+09:00", "2025-02-28T23:59:59.999-08:00"] {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let at = stamp(local);
        assert_ne!(at.date_naive(), at.with_timezone(&Utc).date_naive());
        let thread = v7(at, 1);
        let path = day(home, at).join(name(at, thread));
        plain(&path, thread);
        let reads = found(home, thread, &path);
        assert!((1..=3).contains(&reads), "{local} read {reads} directories");
    }
}

#[test]
fn a_miss_on_the_expected_days_searches_other_dates_and_the_archive() {
    let at = stamp("2025-06-01T10:00:00Z");
    let thread = v7(at, 1);
    for archived in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("codex-home");
        fs::create_dir_all(day(&home, at)).unwrap();
        let elsewhere = if archived {
            home.join("archived_sessions")
        } else {
            day(&home, at + Duration::days(40))
        };
        let path = elsewhere.join(name(at, thread));
        plain(&path, thread);
        assert!(found(&home, thread, &path) > 3);
    }
}

#[test]
fn an_ineligible_timestamp_or_version_cannot_shortcut_the_full_scan() {
    let at = stamp("2025-06-01T10:00:00Z");
    let mut v4 = *v7(at, 1).as_bytes();
    v4[6] = 0x40; // Keep the timestamp plausible, change only the version.
    let early = stamp("2024-12-30T12:00:00Z");
    let future = Utc::now().fixed_offset() + Duration::hours(1);
    for (date, thread) in [(at, Uuid::from_bytes(v4)), (early, v7(early, 2)), (future, v7(future, 3))] {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let path = day(home, date).join(name(date, thread));
        plain(&path, thread);
        let reads = found(home, thread, &path);
        assert!(reads > 3, "{thread} searched only {reads} directories");
    }
}

#[test]
fn two_verified_candidates_in_adjacent_days_require_a_full_scan_and_conflict() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let east = stamp("2025-06-01T00:01:00+09:00");
    let west = stamp("2025-05-31T07:01:00-08:00");
    assert_eq!(east.timestamp_millis(), west.timestamp_millis());
    let thread = v7(east, 1);
    for date in [east, west] {
        plain(&day(home, date).join(name(date, thread)), thread);
    }
    assert!(refused(home, thread, "trial_history_unconfirmed") > 3);
}

#[test]
fn the_right_name_and_a_previous_match_cannot_override_a_changed_header() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let at = stamp("2025-04-07T11:00:00Z");
    let thread = v7(at, 1);
    let path = day(home, at).join(name(at, thread));
    plain(&path, thread);
    found(home, thread, &path);
    plain(&path, v7(at, 2));
    refused(home, thread, "trial_history_unconfirmed");
}

#[test]
fn compressed_only_is_distinct_from_missing_in_both_locations() {
    let at = stamp("2025-03-15T12:00:00Z");
    let thread = v7(at, 1);
    for archived in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let dir = if archived { home.join("archived_sessions") } else { day(home, at) };
        compressed(&dir.join(name(at, v7(at, 2))));
        refused(home, thread, "trial_history_unavailable");
        compressed(&dir.join(name(at, thread)));
        refused(home, thread, "trial_history_compressed");
    }
}

#[test]
fn a_verified_plain_rollout_wins_even_if_only_the_compressed_copy_is_in_the_daily_folder() {
    let at = stamp("2025-03-15T12:00:00Z");
    let thread = v7(at, 1);
    for archived in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let daily = day(home, at).join(name(at, thread));
        compressed(&daily);
        let path = if archived { home.join("archived_sessions").join(name(at, thread)) } else { daily };
        plain(&path, thread);
        found(home, thread, &path);
    }
}
