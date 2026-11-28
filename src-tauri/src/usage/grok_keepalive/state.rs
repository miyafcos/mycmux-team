use std::{fs, io, path::Path};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::util::atomic_write::{move_durable_noclobber, AtomicWrite};

use super::auth::{read_regular_text, Generation};

pub(super) const ATTEMPT_FILE: &str = "grok-keepalive.json";
pub(super) const RECOVERY_FILE: &str = "grok-keepalive.recovery.json";
const ARCHIVE_PREFIX: &str = "grok-keepalive.json.unreadable-";
const HISTORY_VERSION: u32 = 1;
const MAX_ATTEMPTS: usize = 16;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attempt {
    pub(super) generation: Generation,
    pub(super) attempted_at: i64,
    pub(super) after_sleep: bool,
    pub(super) stage: Stage,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Stage {
    Pending,
    Rejected,
    Retry { after: i64, delay: i64 },
    Unsupported,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct History {
    version: u32,
    attempts: Vec<Attempt>,
}

impl History {
    pub(super) fn new() -> Self {
        Self { version: HISTORY_VERSION, attempts: Vec::new() }
    }

    pub(super) fn read(base: &Path) -> io::Result<Self> {
        #[cfg(test)]
        fixture_hooks::note_read(base);
        let path = base.join(ATTEMPT_FILE);
        let text = match read_regular_text(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::new()),
            Err(error) => return Err(error),
        };
        let history: Self = serde_json::from_str(&text)
            .map_err(|_| io::ErrorKind::InvalidData)?;
        if history.version != HISTORY_VERSION || history.attempts.len() > MAX_ATTEMPTS
            || history.attempts.iter().enumerate().any(|(index, entry)| {
                !entry.generation.has_recognized_identifiers()
                    || history.attempts[..index].iter().any(|prior| prior.generation == entry.generation)
            })
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(history)
    }

    pub(super) fn get(&self, generation: &Generation) -> Option<&Attempt> {
        self.attempts.iter().find(|attempt| &attempt.generation == generation)
    }

    pub(super) fn record(&mut self, attempt: Attempt) {
        self.attempts.retain(|prior| prior.generation != attempt.generation);
        if self.attempts.len() == MAX_ATTEMPTS {
            self.attempts.remove(0);
        }
        self.attempts.push(attempt);
    }

    pub(super) fn save(&self, base: &Path) -> io::Result<()> {
        #[cfg(test)]
        if self.attempts.iter().any(|entry| matches!(entry.stage, Stage::Unsupported))
            && fixture_hooks::fail_unsupported_save(base)
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        save_state(&base.join(ATTEMPT_FILE), self)
    }
}

fn save_state(path: &Path, state: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec(state).map_err(|_| io::ErrorKind::InvalidData)?;
    AtomicWrite::new("Grok keepalive state temporary file", "Grok keepalive state replacement failed")
        .create_parents().write_through().write_bytes(path, &bytes)
        .map_err(io::Error::other)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum RecoveryPhase {
    ArchivePending,
    Complete,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Recovery {
    archive: String,
    attempt: Attempt,
    phase: RecoveryPhase,
}

impl Recovery {
    pub(super) fn pending(base: &Path) -> io::Result<Option<Self>> {
        let text = match read_regular_text(&base.join(RECOVERY_FILE)) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let recovery: Self = serde_json::from_str(&text).map_err(|_| io::ErrorKind::InvalidData)?;
        let safe_archive = recovery.archive.strip_prefix(ARCHIVE_PREFIX).is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit() || b".TZ-".contains(&b))
        });
        if !safe_archive || !recovery.attempt.generation.has_recognized_identifiers()
            || !matches!(recovery.attempt.stage, Stage::Pending)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(matches!(recovery.phase, RecoveryPhase::ArchivePending).then_some(recovery))
    }

    pub(super) fn prepare(base: &Path, attempt: Attempt) -> io::Result<Self> {
        let name = format!("{ARCHIVE_PREFIX}{}", Utc::now().format("%Y%m%dT%H%M%S%.9fZ"));
        let mut archive = name.clone();
        for suffix in 1.. {
            match fs::symlink_metadata(base.join(&archive)) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => break,
                Err(error) => return Err(error),
                Ok(_) => archive = format!("{name}-{suffix}"),
            }
        }
        let recovery = Self { archive, attempt, phase: RecoveryPhase::ArchivePending };
        save_state(&base.join(RECOVERY_FILE), &recovery)?;
        Ok(recovery)
    }

    pub(super) fn archive(&self, base: &Path) -> io::Result<bool> {
        let archive = base.join(&self.archive);
        match fs::symlink_metadata(&archive) {
            Ok(metadata) if metadata.is_file() && !crate::cli_accounts::grok::is_link(&metadata) => return Ok(false),
            Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        // A valid history may have been restored by another writer while we
        // were stopped. Preserve that history and finish the planned stop.
        match History::read(base) {
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
            Err(error) => return Err(error),
        }
        let original = base.join(ATTEMPT_FILE);
        let metadata = fs::symlink_metadata(&original)?;
        if !metadata.is_file() || crate::cli_accounts::grok::is_link(&metadata) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        move_durable_noclobber(&original, &archive)?;
        Ok(true)
    }

    pub(super) fn finish(mut self, base: &Path) -> io::Result<()> {
        let mut history = History::read(base)?;
        if !history.get(&self.attempt.generation).is_some_and(|attempt| matches!(attempt.stage, Stage::Pending | Stage::Rejected)) {
            history.record(self.attempt.clone());
            history.save(base)?;
        }
        self.phase = RecoveryPhase::Complete;
        save_state(&base.join(RECOVERY_FILE), &self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rejected(issued: i64) -> Attempt {
        Attempt {
            generation: serde_json::from_value(serde_json::json!({
                "scope": "https://auth.x.ai::fixture",
                "user_id": "fixture-user",
                "iat": issued,
                "exp": issued + 21_600,
            })).unwrap(),
            attempted_at: issued + 19_800,
            after_sleep: false,
            stage: Stage::Rejected,
        }
    }

    #[test]
    fn lane_fb_history_keeps_the_latest_sixteen_distinct_issuances() {
        let directory = tempfile::tempdir().unwrap();
        let base = directory.path();
        let mut history = History::new();
        for issued in 1..=17 {
            history.record(rejected(issued));
        }
        history.record(rejected(4));
        history.save(base).unwrap();

        let stored = History::read(base).unwrap();
        assert_eq!(stored.attempts.len(), 16);
        assert!(stored.get(&rejected(1).generation).is_none());
        assert!(stored.get(&rejected(2).generation).is_some());
        assert!(stored.attempts.last().unwrap().generation == rejected(4).generation);
        let json = fs::read_to_string(base.join(ATTEMPT_FILE)).unwrap();
        assert!(!json.contains("file_id") && !json.contains("modified_ns") && !json.contains("refresh_token"));
    }
}

#[cfg(test)]
pub(crate) mod fixture_hooks {
    use std::{cell::RefCell, path::{Path, PathBuf}};

    thread_local! {
        static READS: RefCell<Option<(PathBuf, usize)>> = const { RefCell::new(None) };
        static FAIL_UNSUPPORTED: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    }

    pub(crate) fn count_history_reads(base: &Path) {
        READS.with(|reads| reads.replace(Some((base.to_path_buf(), 0))));
    }

    pub(crate) fn take_history_reads() -> usize {
        READS.with(|reads| reads.take().unwrap().1)
    }

    pub(super) fn note_read(base: &Path) {
        READS.with(|reads| {
            if let Some((observed, count)) = reads.borrow_mut().as_mut() {
                if observed == base {
                    *count += 1;
                }
            }
        });
    }

    pub(crate) fn fail_next_unsupported_save(base: &Path) {
        FAIL_UNSUPPORTED.with(|fail| fail.replace(Some(base.to_path_buf())));
    }

    pub(super) fn fail_unsupported_save(base: &Path) -> bool {
        FAIL_UNSUPPORTED.with(|fail| {
            if fail.borrow().as_deref() == Some(base) {
                fail.take();
                true
            } else {
                false
            }
        })
    }
}
