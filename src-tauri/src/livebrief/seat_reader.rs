//! The rows added to one conversation's record since the last look. Claude Code,
//! claude-codex, Codex and Grok (`events.jsonl`) all write one JSON value a line.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

/// A conversation met for the first time is read from this far before its end.
pub const FIRST_READ_BYTES: u64 = 4 * 1024 * 1024;
const ANCHOR_BYTES: u64 = 64;
/// Longer base64 runs and data URLs are pictures and files; nothing reads them.
const BLOB_BYTES: usize = 4096;
/// Longer texts keep their two ends, where the tags of a notice are.
const TEXT_BYTES: usize = 256 * 1024;
const OMITTED: &str = "(omitted)";

#[derive(Debug, Clone, PartialEq)]
pub struct SeatLine {
    pub row: Value,
    /// When the line was read, on the caller's clock. Seconds are counted from
    /// it: a CLI writes several rows long after the time they carry.
    pub read_at: u64,
}

#[derive(Debug, Default)]
pub struct SeatRead {
    pub lines: Vec<SeatLine>,
    /// Everything from the first line of the file has been handed out.
    pub whole: bool,
    /// The file was cut or replaced: forget what the earlier lines said.
    pub restarted: bool,
}

#[derive(Debug)]
pub struct SeatReader {
    path: PathBuf,
    /// Just past the last complete line handed out.
    offset: u64,
    /// The bytes before `offset`, to tell a file that grew from another one.
    anchor: Vec<u8>,
    /// Length and time at the last read; unchanged means nothing is opened.
    seen: Option<(u64, SystemTime)>,
    whole: bool,
}

impl SeatReader {
    pub fn new(path: PathBuf) -> Self {
        Self { path, offset: 0, anchor: Vec::new(), seen: None, whole: false }
    }

    /// Grok keeps its turns beside the `updates.jsonl` that names a conversation.
    pub fn grok_events(updates: &Path) -> Self {
        Self::new(updates.with_file_name("events.jsonl"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Verify even an unchanged file after waking, without replaying its rows.
    pub(crate) fn look_again(&mut self) {
        self.seen = None;
    }

    pub(crate) fn relocate(&mut self, path: PathBuf) {
        self.path = path;
        self.look_again();
    }

    /// The complete lines added since the last call. A half-written line waits.
    pub fn read(&mut self, read_at: u64) -> io::Result<SeatRead> {
        self.read_matching(read_at, |_| true)
    }

    /// A resume picker only needs possible start rows, even on its first look.
    pub(crate) fn read_codex_starts(&mut self, read_at: u64) -> io::Result<SeatRead> {
        self.read_matching(read_at, |line| String::from_utf8_lossy(line).contains("\"task_started\""))
    }

    fn read_matching(&mut self, read_at: u64, keep: impl Fn(&[u8]) -> bool) -> io::Result<SeatRead> {
        let meta = std::fs::metadata(&self.path)?;
        let stamp = (meta.len(), meta.modified()?);
        if self.seen == Some(stamp) {
            return Ok(SeatRead { whole: self.whole, ..SeatRead::default() });
        }
        let mut file = BufReader::new(File::open(&self.path)?);
        let first = self.offset == 0 && !self.whole;
        let restarted = !first
            && (stamp.0 < self.offset || read_before(&mut file, self.offset)? != self.anchor);
        // A short read or a failed seek must not advance the saved cursor.
        let (mut offset, mut whole) = (self.offset, self.whole);
        let mut line = Vec::new();
        if first || restarted {
            offset = stamp.0.saturating_sub(FIRST_READ_BYTES);
            whole = offset == 0;
            if !whole {
                // The window starts inside a line; that one is left out.
                file.seek(SeekFrom::Start(offset - 1))?;
                offset = offset - 1 + file.read_until(b'\n', &mut line)? as u64;
            }
        }
        file.seek(SeekFrom::Start(offset))?;
        let mut lines = Vec::new();
        loop {
            line.clear();
            let n = file.read_until(b'\n', &mut line)?;
            if line.last() != Some(&b'\n') {
                break;
            }
            offset += n as u64;
            if !keep(&line) {
                continue;
            }
            if let Ok(mut row) = serde_json::from_slice::<Value>(&line) {
                strip(&mut row);
                lines.push(SeatLine { row, read_at });
            }
        }
        self.anchor = read_before(&mut file, offset)?;
        self.offset = offset;
        self.whole = whole;
        self.seen = Some(stamp);
        Ok(SeatRead { lines, whole: self.whole, restarted })
    }
}

fn read_before(file: &mut BufReader<File>, offset: u64) -> io::Result<Vec<u8>> {
    let length = offset.min(ANCHOR_BYTES);
    file.seek(SeekFrom::Start(offset - length))?;
    let mut bytes = vec![0; length as usize];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// Drops what is large and never read, so that a row stays cheap to keep.
pub(super) fn strip(value: &mut Value) {
    match value {
        Value::String(text) if is_blob(text) => *text = OMITTED.to_string(),
        Value::String(text) if text.len() > TEXT_BYTES => {
            let (mut head, mut tail) = (TEXT_BYTES / 4, text.len() - TEXT_BYTES / 4);
            while !text.is_char_boundary(head) {
                head -= 1;
            }
            while !text.is_char_boundary(tail) {
                tail += 1;
            }
            *text = format!("{}{OMITTED}{}", &text[..head], &text[tail..]);
        }
        Value::Array(items) => items.iter_mut().for_each(strip),
        Value::Object(fields) => fields.values_mut().for_each(strip),
        _ => {}
    }
}

pub(super) fn is_blob(text: &str) -> bool {
    text.len() > BLOB_BYTES
        && (text.starts_with("data:")
            || text.bytes().take(BLOB_BYTES).all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')))
}

/// Whether a Codex subagent has finished the reply its own record shows last.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexChild {
    pub id: String,
    pub ended: bool,
    /// When the last tool result or end in these new lines was written (Unix ms).
    /// A previous answer must not be converted again after a clock change.
    pub answered_at: Option<i64>,
}

#[derive(Debug)]
pub struct CodexChildReader {
    child: CodexChild,
    reader: SeatReader,
}

impl CodexChildReader {
    /// `id` is the `agent_thread_id` of the parent's row, `path` the child's record.
    pub fn new(id: String, path: PathBuf) -> Self {
        Self { child: CodexChild { id, ended: false, answered_at: None }, reader: SeatReader::new(path) }
    }

    pub(crate) fn look_again(&mut self) {
        self.reader.look_again();
    }

    /// `None` while nothing was added.
    pub fn read(&mut self, read_at: u64) -> io::Result<Option<CodexChild>> {
        let read = self.reader.read(read_at)?;
        self.child.answered_at = None;
        if read.restarted {
            self.child.ended = false;
        }
        for line in &read.lines {
            let answers = match (line.row["type"].as_str(), line.row["payload"]["type"].as_str()) {
                (Some("event_msg"), Some("task_started")) => {
                    self.child.ended = false;
                    false
                }
                (Some("event_msg"), Some("task_complete" | "turn_aborted")) => {
                    self.child.ended = true;
                    true
                }
                (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => true,
                _ => false,
            };
            if answers {
                let written = line.row["timestamp"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
                if let Some(at) = written {
                    self.child.answered_at = Some(at.timestamp_millis());
                }
            }
        }
        Ok((!read.lines.is_empty()).then(|| self.child.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn append(path: &Path, text: &str) {
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    fn numbers(read: &SeatRead) -> Vec<u64> {
        read.lines.iter().map(|line| line.row["n"].as_u64().unwrap()).collect()
    }

    #[test]
    fn only_added_complete_lines_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        append(&path, "{\"n\":1}\nnot json\n{\"n\":2}\n{\"n\":");
        let mut reader = SeatReader::new(path.clone());
        let first = reader.read(10).unwrap();
        assert_eq!(numbers(&first), [1, 2]);
        assert_eq!(first.lines[0].read_at, 10);
        assert!(first.whole && !first.restarted);
        let nothing = reader.read(11).unwrap();
        assert!(nothing.lines.is_empty() && nothing.whole);
        append(&path, "3}\n{\"n\":4}\n");
        let next = reader.read(12).unwrap();
        assert_eq!(numbers(&next), [3, 4]);
        assert!(!next.restarted);
    }

    #[test]
    fn an_unchanged_length_and_time_are_not_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        append(&path, "{\"n\":1}\n");
        let mut reader = SeatReader::new(path.clone());
        reader.read(0).unwrap();
        let time = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::write(&path, "{\"n\":9}\n").unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
        assert!(reader.read(1).unwrap().lines.is_empty());
    }

    #[test]
    fn a_shorter_or_another_file_is_read_from_the_start_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        append(&path, "{\"n\":1}\n{\"n\":2}\n");
        let mut reader = SeatReader::new(path.clone());
        reader.read(0).unwrap();
        std::fs::write(&path, "{\"n\":3}\n").unwrap();
        let shorter = reader.read(1).unwrap();
        assert_eq!(numbers(&shorter), [3]);
        assert!(shorter.restarted);
        std::fs::write(&path, "{\"n\":4}\n{\"n\":5}\n{\"n\":6}\n").unwrap();
        let other = reader.read(2).unwrap();
        assert_eq!(numbers(&other), [4, 5, 6]);
        assert!(other.restarted);
    }

    #[test]
    fn a_long_record_starts_four_megabytes_before_its_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let filler = "あ".repeat(400_000);
        for n in 0..6 {
            append(&path, &format!("{}\n", json!({"n": n, "text": filler})));
        }
        let read = SeatReader::new(path).read(0).unwrap();
        assert!(!read.whole);
        assert_eq!(numbers(&read), [3, 4, 5]);
    }

    #[test]
    fn pictures_are_dropped_and_a_long_text_keeps_both_ends() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let japanese = "返事".repeat(2_000);
        let long = format!("<task-id>a</task-id>{}<note>end</note>", "本文 ".repeat(100_000));
        let row = json!({
            "image": {"type": "base64", "data": "QUJD".repeat(2_000)},
            "url": format!("data:image/png;base64,{}", "QUJD".repeat(2_000)),
            "reply": japanese, "notice": long,
        });
        append(&path, &format!("{row}\n"));
        let row = SeatReader::new(path).read(0).unwrap().lines.remove(0).row;
        assert_eq!(row["image"]["data"], OMITTED);
        assert_eq!(row["url"], OMITTED);
        assert_eq!(row["reply"], japanese.as_str());
        let notice = row["notice"].as_str().unwrap();
        assert!(notice.len() <= TEXT_BYTES);
        assert!(notice.starts_with("<task-id>a</task-id>") && notice.ends_with("<note>end</note>"));
    }

    #[test]
    fn grok_turns_are_read_from_the_file_beside_the_updates() {
        let reader = SeatReader::grok_events(Path::new("sessions/group/talk/updates.jsonl"));
        assert_eq!(reader.path(), Path::new("sessions/group/talk/events.jsonl"));
    }

    #[test]
    fn a_codex_child_says_whether_its_last_reply_ended() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("child.jsonl");
        let row = |kind: &str| format!("{}\n", json!({"type": "event_msg", "payload": {"type": kind}}));
        append(&path, &row("task_started"));
        let mut child = CodexChildReader::new("child-1".into(), path.clone());
        let at = |ended| Some(CodexChild { id: "child-1".into(), ended, answered_at: None });
        assert_eq!(child.read(0).unwrap(), at(false));
        assert_eq!(child.read(1).unwrap(), None);
        append(&path, &row("task_complete"));
        append(&path, &row("token_count"));
        assert_eq!(child.read(2).unwrap(), at(true));
        append(&path, &row("task_started"));
        assert_eq!(child.read(3).unwrap(), at(false));
    }

    #[test]
    fn setting_the_clock_back_does_not_repeat_a_childs_previous_answer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("child.jsonl");
        let row = |time: &str, kind: &str| {
            let timestamp = format!("2026-01-01T{time}:00Z");
            format!("{}\n", json!({"timestamp": timestamp, "type": "response_item", "payload": {"type": kind}}))
        };
        let mut child = CodexChildReader::new("helper".into(), path.clone());
        append(&path, &row("12:00", "function_call_output"));
        let noon = child.read(0).unwrap().unwrap().answered_at.unwrap();
        // The next approval was requested at 11:01 after the clock was set back.
        append(&path, &row("11:01", "function_call"));
        assert_eq!(child.read(60_000).unwrap().unwrap().answered_at, None);
        append(&path, &row("11:02", "function_call_output"));
        assert_eq!(child.read(120_000).unwrap().unwrap().answered_at, Some(noon - 58 * 60_000));
    }

    #[test]
    fn a_declined_approval_shows_as_a_result_in_the_childs_own_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("child.jsonl");
        let row = |second: u32, outer: &str, kind: &str| {
            let timestamp = format!("2026-01-01T00:00:{second:02}.000Z");
            format!("{}\n", json!({"timestamp": timestamp, "type": outer, "payload": {"type": kind}}))
        };
        let second = |second: i64| Some(1_767_225_600_000 + second * 1000);
        append(&path, &(row(1, "event_msg", "task_started") + &row(2, "response_item", "function_call")));
        let mut child = CodexChildReader::new("child-1".into(), path.clone());
        assert_eq!(child.read(0).unwrap().unwrap().answered_at, None);
        append(&path, &(row(5, "response_item", "function_call_output") + &row(6, "event_msg", "token_count")));
        let declined = child.read(1).unwrap().unwrap();
        assert_eq!(declined.answered_at, second(5));
        assert!(!declined.ended);
        append(&path, &row(9, "event_msg", "turn_aborted"));
        assert_eq!(child.read(2).unwrap().unwrap().answered_at, second(9));
    }
}
