//! Resolve a ledger thread in its authorized Codex home. The date is only a hint:
//! the rollout name, opened file and session header still have to agree.
use super::{Discovery, Evidence};
use chrono::{Datelike, Local, NaiveDate, Utc};
use std::fs;
use std::path::Path;
use uuid::Uuid;

fn creation_day(thread: Uuid) -> Option<NaiveDate> {
    let bytes = thread.as_bytes();
    if bytes[6] >> 4 != 7 || bytes[8] >> 6 != 2 { return None; }
    let mut stamp = [0; 8];
    stamp[2..].copy_from_slice(&bytes[..6]);
    let created = chrono::DateTime::<Utc>::from_timestamp_millis(i64::from_be_bytes(stamp))?;
    if created.year() < 2025 || created > Utc::now() { return None; }
    Some(created.with_timezone(&Local).date_naive())
}

fn daily(root: &Path, thread: Uuid, day: NaiveDate, first_verified: bool) -> Option<Discovery> {
    super::super::store::directory(root).ok()?;
    let root = root.canonicalize().ok()?;
    let mut scan = Discovery::empty(root.clone(), thread);
    for date in [day, day.pred_opt()?, day.succ_opt()?] {
        let mut path = root.clone();
        for part in [date.year().to_string(), format!("{:02}", date.month()), format!("{:02}", date.day())] {
            path.push(part);
            match super::super::store::directory(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(_) => return None,
            }
        }
        if !path.is_dir() { continue; }
        let path = path.canonicalize().ok()?;
        if !path.starts_with(&root) { return None; }
        #[cfg(test)]
        super::search_tests::count_directory();
        for entry in fs::read_dir(path).ok()? {
            let entry = entry.ok()?;
            if !entry.file_type().ok()?.is_dir() { scan.inspect(entry).ok()?; }
            // One verified header suffices to rule out a new thread. The
            // history reader still checks all three dates for conflicts.
            if first_verified && scan.rollout.is_some() {
                scan.result = Evidence::One;
                return Some(scan);
            }
        }
    }
    // If only a compressed match exists, still look for a plain copy elsewhere.
    scan.rollout.as_ref()?;
    scan.result = Evidence::One;
    Some(scan)
}

pub(crate) fn find_rollout(home: &Path, thread: Uuid) -> Result<Discovery, &'static str> {
    locate(home, thread, false)
}

/// Only a complete, unambiguous absence permits a replacement thread.
/// Preserve the history reader's error codes and its preference for a plain copy.
pub(crate) fn find_for_resume(home: &Path, thread: Uuid) -> Result<Option<Discovery>, &'static str> {
    if thread.is_nil() { return Err("trial_history_unconfirmed"); }
    match locate(home, thread, true) {
        Ok(scan) => Ok(Some(scan)),
        Err("trial_history_unavailable") => Ok(None),
        Err(reason) => Err(reason),
    }
}

fn locate(home: &Path, thread: Uuid, require_complete: bool) -> Result<Discovery, &'static str> {
    let sessions = home.join("sessions");
    if let Some(scan) = creation_day(thread).and_then(|day| daily(&sessions, thread, day, require_complete)) {
        return Ok(scan);
    }
    let mut found = None;
    let mut compressed = false;
    for root in [sessions, home.join("archived_sessions")] {
        if require_complete {
            // A directory that disappears between inspection and opening
            // is an incomplete search, not an absent root.
            match fs::symlink_metadata(&root) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("trial_history_unconfirmed"),
            }
        }
        let mut scan = match Discovery::rollouts(&root, thread) {
            Ok(scan) => scan,
            Err(e) if !require_complete && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("trial_history_unconfirmed"),
        };
        scan.require_complete = require_complete;
        let result = loop {
            let step = scan.step(128);
            if step != Evidence::Pending { break step; }
        };
        compressed |= scan.compressed;
        match result {
            Evidence::Absent => {}
            Evidence::One if found.is_none() => found = Some(scan),
            _ => return Err("trial_history_unconfirmed"),
        }
    }
    found.ok_or(if compressed { "trial_history_compressed" } else { "trial_history_unavailable" })
}
