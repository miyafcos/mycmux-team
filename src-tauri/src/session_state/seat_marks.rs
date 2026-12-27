//! What must outlast a restart: which conversations were opened, marked as done or
//! not to be shown again, when a CLI last ran and whether the user closed it.

use super::seat_event::CliProcess;
use super::seat_inputs::{SeatInputs, UserMarks};
use crate::util::atomic_write::AtomicWrite;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Far more than anyone keeps open. Beyond it the oldest go first.
const LIMIT: usize = 5_000;
/// Another program can hold the file for a moment while the app starts.
const READ_TRIES: u32 = 10;
const READ_EVERY: Duration = Duration::from_millis(100);

/// Times are those of the PC's clock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeenProcess {
    pub id: String,
    pub started_at: i64,
    pub last_seen: i64,
    /// A prompt exit can leave no row in the conversation.
    #[serde(default)]
    pub leaving: bool,
    /// `false` while nobody has said anything in the conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_record: Option<bool>,
}

impl SeenProcess {
    pub fn process(&self) -> CliProcess {
        CliProcess { id: self.id.clone(), started_at: self.started_at }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Marks {
    /// When the record began. Replies that ended before it count as opened.
    since: u64,
    #[serde(flatten)]
    user: UserMarks,
    processes: BTreeMap<String, SeenProcess>,
}

#[derive(Debug)]
pub struct SeatMarks {
    saved: Marks,
    path: Option<PathBuf>,
    /// The file is there but could not be read, so nothing is written over it.
    unread: bool,
    failures: u32,
}

impl SeatMarks {
    /// A missing or broken file starts a new record, with nothing left unread.
    pub fn open(path: Option<PathBuf>, now: u64) -> Self {
        let new = Marks { since: now, ..Marks::default() };
        let mut marks = Self { saved: new, path, unread: true, failures: 0 };
        for _ in 0..READ_TRIES {
            if marks.read_again() {
                break;
            }
            std::thread::sleep(READ_EVERY);
        }
        marks
    }

    /// Reads the file if that has not worked yet. `true` when it did now, so that
    /// its marks can be given to the values.
    pub fn read_again(&mut self) -> bool {
        let Some(path) = self.path.as_deref().filter(|_| self.unread) else {
            return std::mem::take(&mut self.unread);
        };
        let read = match std::fs::read(path) {
            Ok(bytes) => match read_marks(path, &bytes) {
                Ok(read) => read,
                Err(_) => return false,
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return false,
        };
        self.unread = false;
        if let Some(read) = read {
            let seen = std::mem::replace(&mut self.saved, read).processes;
            self.saved.processes.extend(seen);
        }
        true
    }

    pub(super) fn unread(&self) -> bool {
        self.unread
    }

    /// Gives the marks to the values the windows change from now on.
    pub fn restore(&self, inputs: &mut SeatInputs) {
        inputs.restore(self.saved.since, self.saved.user.clone());
    }

    pub fn process(&self, conversation: &str) -> Option<&SeenProcess> {
        self.saved.processes.get(conversation)
    }

    pub fn saw(&mut self, conversation: &str, process: SeenProcess) {
        self.saved.processes.insert(conversation.to_string(), process);
    }

    /// Writes the file if the user did anything, or if `processes` were noted.
    /// `false` when it has to be tried again.
    pub fn save(&mut self, user: UserMarks, processes: bool) -> bool {
        self.write(user, processes, true)
    }

    /// At exit the caller reports both a failed write and a timeout in one place.
    pub(super) fn flush(&mut self, user: UserMarks) -> bool {
        self.path.is_some() && self.write(user, true, false)
    }

    fn write(&mut self, mut user: UserMarks, processes: bool, report: bool) -> bool {
        if self.unread {
            return false;
        }
        for times in [&mut user.opened_at, &mut user.done_at] {
            keep_newest(times, |at| *at);
        }
        user.brought_by.retain(|id, _| user.done_at.contains_key(id));
        if user == self.saved.user && !processes {
            return true;
        }
        let before = std::mem::replace(&mut self.saved.user, user);
        keep_newest(&mut self.saved.processes, |process| process.last_seen);
        let Some(path) = &self.path else { return true };
        let written = serde_json::to_vec(&self.saved).map_err(|error| error.to_string()).and_then(|bytes| {
            AtomicWrite::new("seat marks", "Failed to install the seat marks").create_parents().write_bytes(path, &bytes)
        });
        let Err(error) = written else { return true };
        self.saved.user = before;
        self.failures += 1;
        if report && self.failures.is_power_of_two() {
            crate::diag_warn!("seat", "saving the marks failed x{}: {error}", self.failures);
        }
        false
    }
}

/// A file that makes no sense is put aside, not lost.
fn read_marks(path: &Path, bytes: &[u8]) -> std::io::Result<Option<Marks>> {
    let marks = serde_json::from_slice::<Marks>(bytes).ok().filter(|marks| marks.since > 0);
    if marks.is_none() {
        // Reserve a unique name even when the clock repeats a millisecond.
        let prefix = path.with_extension(format!("broken-{}-", super::unix_epoch_millis()));
        let mut backup = tempfile::Builder::new()
            .prefix(prefix.file_name().unwrap_or_default())
            .suffix(".json")
            .tempfile_in(path.parent().unwrap_or(Path::new(".")))?
            .into_temp_path();
        std::fs::rename(path, &backup)?;
        backup.disable_cleanup(true);
        crate::diag_warn!("seat", "the saved marks could not be understood and were put aside");
    }
    Ok(marks)
}

fn keep_newest<V, T: Ord>(entries: &mut BTreeMap<String, V>, time: impl Fn(&V) -> T) {
    while entries.len() > LIMIT {
        let oldest = entries.iter().min_by_key(|(_, value)| time(value)).map(|(id, _)| id.clone());
        let Some(oldest) = oldest else { return };
        entries.remove(&oldest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_and_processes_come_back_after_a_restart() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("seat-marks.json");
        let mut inputs = SeatInputs::default();
        let mut marks = SeatMarks::open(Some(path.clone()), 100);
        marks.restore(&mut inputs);
        inputs.mark_opened("talk", 150);
        inputs.set_done("talk", Some(155));
        inputs.dismiss(["cut".to_string()]);
        let seen = SeenProcess { id: "7@1".into(), started_at: 1, last_seen: 160, leaving: true, has_record: Some(true) };
        marks.saw("talk", seen.clone());
        marks.save(inputs.marks(), false);

        let mut later = SeatInputs::default();
        let marks = SeatMarks::open(Some(path.clone()), 900);
        marks.restore(&mut later);
        assert_eq!(later.opened_at("talk"), Some(150));
        assert_eq!(later.opened_at("never opened"), Some(100), "what ended before the record began is not news");
        assert!(later.done_at("talk") == Some(155) && later.is_dismissed("cut"));
        assert_eq!(marks.process("talk"), Some(&seen));

        for bytes in [b"{", b"["] {
            std::fs::write(&path, bytes).unwrap();
            let mut broken = SeatInputs::default();
            SeatMarks::open(Some(path.clone()), 900).restore(&mut broken);
            assert_eq!(broken.opened_at("talk"), Some(900));
            assert!(!path.exists());
        }
        let mut backups = Vec::new();
        for entry in std::fs::read_dir(folder.path()).unwrap() {
            let entry = entry.unwrap();
            assert!(entry.file_name().to_string_lossy().starts_with("seat-marks.broken-"));
            backups.push(std::fs::read(entry.path()).unwrap());
        }
        backups.sort();
        assert_eq!(backups, [b"[".to_vec(), b"{".to_vec()]);
    }

    #[test]
    fn a_failed_backup_blocks_saving_over_the_unread_marks() {
        let folder = tempfile::tempdir().unwrap();
        // The original fits in one file name, but adding the backup suffix exceeds 255.
        let path = folder.path().join(format!("{}.json", "x".repeat(245)));
        std::fs::write(&path, b"{").unwrap();
        let mut marks = SeatMarks::open(Some(path.clone()), 100);
        let mut inputs = SeatInputs::default();
        inputs.mark_opened("talk", 150);
        assert!(marks.unread && !marks.read_again());
        assert!(!marks.save(inputs.marks(), true));
        assert!(!marks.flush(inputs.marks()));
        assert_eq!(std::fs::read(path).unwrap(), b"{");
    }

    #[test]
    fn a_file_that_cannot_be_read_is_neither_replaced_nor_forgotten() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("seat-marks.json");
        // Reading a folder fails, like reading a file another program holds.
        std::fs::create_dir(&path).unwrap();
        let mut marks = SeatMarks::open(Some(path.clone()), 900);
        let mut inputs = SeatInputs::default();
        marks.restore(&mut inputs);
        assert_eq!(inputs.opened_at("old"), Some(900), "nothing shows up as new meanwhile");
        inputs.mark_opened("talk", 950);
        assert!(!marks.save(inputs.marks(), true));
        assert!(path.is_dir() && !marks.read_again());
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, br#"{"since": 100, "opened_at": {"talk": 150}, "done_at": {"old": 200}}"#).unwrap();
        assert!(marks.read_again());
        marks.restore(&mut inputs);
        assert_eq!((inputs.opened_at("talk"), inputs.opened_at("old"), inputs.done_at("old")), (Some(950), Some(100), Some(200)));
        assert!(marks.save(inputs.marks(), false));
        assert!(std::fs::read_to_string(&path).unwrap().contains("950"));
    }

    #[test]
    fn a_window_that_arrives_before_the_file_cannot_undo_the_phones_clear() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("marks.json");
        std::fs::create_dir(&path).unwrap();
        let mut file = SeatMarks::open(Some(path.clone()), 900);
        let mut inputs = SeatInputs::default();
        file.restore(&mut inputs);
        inputs.bring_done("tab", "talk", 500);
        inputs.mark_done("other-tab", "other", Some(120), 120);
        assert!(!file.save(inputs.marks(), false));

        std::fs::remove_dir(&path).unwrap();
        let mut previous = SeatInputs::default();
        previous.bring_done("tab", "talk", 500);
        previous.mark_done("tab", "talk", None, 600);
        previous.mark_done("other-tab", "other", Some(700), 700);
        assert!(SeatMarks::open(Some(path.clone()), 100).save(previous.marks(), false));
        assert!(file.read_again());
        file.restore(&mut inputs);
        assert_eq!(inputs.done_at("talk"), None);
        assert_eq!(inputs.done_at("other"), Some(120), "a new action survives recovery");
        assert!(file.save(inputs.marks(), false));

        let mut restarted = SeatInputs::default();
        SeatMarks::open(Some(path), 1_000).restore(&mut restarted);
        restarted.bring_done("tab", "talk", 500);
        assert_eq!(restarted.done_at("talk"), None);
    }

    #[test]
    fn an_unnamed_tabs_open_and_done_survive_a_restart_before_its_first_record() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("marks.json");
        let mut first = SeatInputs::default();
        first.keep_for("pty");
        first.mark_opened("pty", 200);
        first.mark_done("tab", "pty", Some(300), 300);
        assert!(SeatMarks::open(Some(path.clone()), 100).save(first.marks(), false));

        let mut next = SeatInputs::default();
        let mut marks = SeatMarks::open(Some(path.clone()), 500);
        marks.restore(&mut next);
        next.adopt("pty", "talk");
        assert_eq!((next.opened_at("talk"), next.done_at("talk")), (Some(200), Some(300)));
        assert!(marks.save(next.marks(), false));
        let mut later = SeatInputs::default();
        SeatMarks::open(Some(path), 600).restore(&mut later);
        later.adopt("pty", "another");
        assert_eq!((later.opened_at("another"), later.done_at("another")), (Some(100), None));
        assert_eq!(later.done_at("talk"), Some(300));
    }

    #[test]
    fn what_could_not_be_written_is_written_later() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("seat-marks.json");
        let mut marks = SeatMarks::open(Some(path.clone()), 100);
        std::fs::create_dir(&path).unwrap();
        let mut inputs = SeatInputs::default();
        inputs.mark_opened("talk", 150);
        assert!(!marks.save(inputs.marks(), false));
        std::fs::remove_dir(&path).unwrap();
        assert!(marks.save(inputs.marks(), false));
        assert!(path.is_file());
    }

    #[test]
    fn an_older_process_mark_does_not_imply_the_user_closed_the_cli() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("seat-marks.json");
        let old = br#"{"since":100,"processes":{"talk":{"id":"7@1","started_at":1,"last_seen":160}}}"#;
        std::fs::write(&path, old).unwrap();
        let marks = SeatMarks::open(Some(path), 900);
        let seen = marks.process("talk").unwrap();
        assert_eq!((seen.id.as_str(), seen.last_seen, seen.leaving), ("7@1", 160, false));
    }

    #[test]
    fn an_unchanged_record_is_not_written_again() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("seat-marks.json");
        let mut marks = SeatMarks::open(Some(path.clone()), 100);
        let mut inputs = SeatInputs::default();
        marks.restore(&mut inputs);
        marks.save(inputs.marks(), false);
        assert!(!path.exists());
        inputs.mark_opened("talk", 150);
        marks.save(inputs.marks(), false);
        assert!(path.exists());
    }
}
