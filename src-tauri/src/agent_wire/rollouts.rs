//! Read-only, resumable dedicated rollout discovery and fixed-end pages.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, DirEntry, File, ReadDir};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

use super::protocol::decimal;

mod older;
mod search;
pub(crate) use search::{find_for_resume, find_rollout};
#[cfg(test)]
mod search_tests;
pub(crate) use older::OlderPage;

const MAX_STEP: usize = 256;
const MAX_DEPTH: usize = 32;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_PAGE_BYTES: usize = 64 * 1024;
const MAX_INCOMPLETE_TAIL: u64 = 16 * 1024 * 1024;
const MAX_VERIFIED_PREFIX: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Evidence {
    Pending,
    Absent,
    One,
    Conflict,
    Unavailable,
}

pub(crate) struct Discovery {
    thread: Uuid,
    suffix: String,
    compressed_suffix: String,
    require_complete: bool,
    root: PathBuf,
    pending: Vec<ReadDir>,
    rollout: Option<(PathBuf, Arc<Mutex<File>>)>,
    compressed: bool,
    result: Evidence,
}

impl Discovery {
    fn empty(root: PathBuf, thread: Uuid) -> Self {
        Self {
            thread, root, pending: Vec::new(), rollout: None, compressed: false, result: Evidence::Pending,
            suffix: format!("-{thread}.jsonl"), compressed_suffix: format!("{thread}.jsonl.zst"), require_complete: false,
        }
    }

    pub(crate) fn rollouts(root: &Path, thread: Uuid) -> io::Result<Self> {
        if thread.is_nil() { return Err(invalid("invalid evidence root")); }
        super::store::directory(root)?;
        let mut scan = Self::empty(root.canonicalize()?, thread);
        #[cfg(test)]
        search_tests::count_directory();
        scan.pending.push(fs::read_dir(&scan.root)?);
        Ok(scan)
    }

    pub(crate) fn step(&mut self, work: usize) -> Evidence {
        if self.result != Evidence::Pending {
            return self.result;
        }
        for _ in 0..work.min(MAX_STEP) {
            let Some(dir) = self.pending.last_mut() else {
                self.result = if self.rollout.is_some() {
                    Evidence::One
                } else {
                    Evidence::Absent
                };
                break;
            };
            match dir.next() {
                Some(Ok(entry)) => {
                    if let Err(evidence) = self.inspect(entry) {
                        self.result = evidence;
                        self.pending.clear();
                        break;
                    }
                }
                Some(Err(_)) => {
                    self.result = Evidence::Unavailable;
                    self.pending.clear();
                    break;
                }
                None => { self.pending.pop(); }
            }
        }
        self.result
    }

    fn inspect(&mut self, entry: DirEntry) -> Result<(), Evidence> {
        let name = entry.file_name();
        let thread = self.thread;
        let kind = entry.file_type().map_err(|_| Evidence::Unavailable)?;
        if self.require_complete {
            // An opaque directory might hide a matching file. A compressed or
            // nonstandard match can be handled by Codex, never by a fresh start.
            if kind.is_symlink() { return Err(Evidence::Unavailable); }
            let name = name.to_str().ok_or(Evidence::Unavailable)?;
            let matches = |suffix: &str| name.get(name.len().saturating_sub(suffix.len())..)
                .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix));
            if matches(&self.compressed_suffix) || (matches(self.suffix.trim_start_matches('-'))
                && (!kind.is_file() || !name.starts_with("rollout-") || !name.ends_with(self.suffix.as_str())))
            {
                return Err(Evidence::Unavailable);
            }
        }
        if kind.is_dir() {
            if self.pending.len() >= MAX_DEPTH {
                return Err(Evidence::Unavailable);
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(|_| Evidence::Unavailable)?;
            if self.require_complete && super::trial::is_link(&meta) { return Err(Evidence::Unavailable); }
            let path = entry.path().canonicalize().map_err(|_| Evidence::Unavailable)?;
            if !path.starts_with(&self.root) || kind != meta.file_type() {
                return Err(Evidence::Unavailable);
            }
            #[cfg(test)]
            search_tests::count_directory();
            self.pending.push(fs::read_dir(path).map_err(|_| Evidence::Unavailable)?);
        } else if let Some(name) = name.to_str().filter(|name| name.starts_with("rollout-")) {
            let base = name.strip_suffix(".zst").unwrap_or(name);
            if base.ends_with(self.suffix.as_str()) {
                match open_rollout(&self.root, &entry, thread, name != base)? {
                    None => self.compressed = true,
                    Some(_) if self.rollout.is_some() => return Err(Evidence::Conflict),
                    Some((path, file)) => self.rollout = Some((path, Arc::new(Mutex::new(file)))),
                }
            }
        }
        Ok(())
    }

    pub(crate) fn rollout(&self) -> Option<&Path> {
        if self.result != Evidence::One { return None; }
        self.rollout.as_ref().map(|(path, _)| path.as_path())
    }

    pub(crate) fn history(&self, subscription: Uuid, live_after: u64) -> io::Result<History> {
        let (_, file) = self.rollout.as_ref().filter(|_| self.result == Evidence::One)
            .ok_or_else(|| invalid("rollout identity not confirmed"))?;
        History::from_file(file.clone(), subscription, live_after)
    }
}

// Only decoded bytes can be given to the fixed-end reader. A compressed
// candidate is never interpreted as JSONL or used to compute an offset.
fn open_rollout(
    root: &Path, entry: &DirEntry, thread: Uuid, compressed: bool,
) -> Result<Option<(PathBuf, File)>, Evidence> {
    let (path, file) = open_entry(root, entry)?;
    if compressed { return Ok(None); }
    check_header(&file, thread)?;
    Ok(Some((path, file)))
}

fn open_entry(root: &Path, entry: &DirEntry) -> Result<(PathBuf, File), Evidence> {
    let path = entry.path();
    if !fs::symlink_metadata(&path).map_err(|_| Evidence::Unavailable)?.is_file() {
        return Err(Evidence::Unavailable);
    }
    let path = path.canonicalize().map_err(|_| Evidence::Unavailable)?;
    if !path.starts_with(root) {
        return Err(Evidence::Unavailable);
    }
    let file = super::trial::open_record(&path).map_err(|_| Evidence::Unavailable)?;
    if !file.metadata().map_err(|_| Evidence::Unavailable)?.is_file() {
        return Err(Evidence::Unavailable);
    }
    Ok((path, file))
}

fn check_header(file: &File, thread: Uuid) -> Result<(), Evidence> {
    let mut line = Vec::new();
    BufReader::new(file.take(MAX_HEADER_BYTES as u64 + 1)).read_until(b'\n', &mut line)
        .map_err(|_| Evidence::Unavailable)?;
    if line.len() > MAX_HEADER_BYTES || line.last() != Some(&b'\n') {
        return Err(Evidence::Unavailable);
    }
    let row: serde_json::Value = serde_json::from_slice(&line).map_err(|_| Evidence::Unavailable)?;
    if row["type"] != "session_meta" || row["payload"]["id"] != thread.to_string() {
        return Err(Evidence::Unavailable);
    }
    Ok(())
}

pub(crate) struct History {
    file: Arc<Mutex<File>>,
    boundary: Boundary,
    anchor: Vec<u8>,
    modified: std::time::SystemTime,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Boundary {
    pub subscription_id: Uuid,
    #[serde(serialize_with = "decimal")]
    pub fixed_end: u64,
    #[serde(serialize_with = "decimal")]
    pub live_after: u64,
    anchor_sha256: [u8; 32],
    #[serde(skip_serializing_if = "Vec::is_empty")]
    archive_matches: Vec<ArchiveMatch>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveMatch {
    #[serde(serialize_with = "decimal")]
    start: u64,
    #[serde(serialize_with = "decimal")]
    end: u64,
    #[serde(serialize_with = "decimal")]
    sequence: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    pub boundary: Boundary,
    #[serde(serialize_with = "decimal")]
    pub start: u64,
    #[serde(serialize_with = "decimal")]
    pub next: u64,
    pub text: String,
}

impl History {
    #[cfg(test)]
    pub(crate) fn open(path: &Path, subscription_id: Uuid, live_after: u64) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_file() {
            return Err(invalid("invalid rollout path"));
        }
        Self::from_file(Arc::new(Mutex::new(File::open(path)?)), subscription_id, live_after)
    }

    fn from_file(file: Arc<Mutex<File>>, subscription_id: Uuid, live_after: u64) -> io::Result<Self> {
        let (fixed_end, anchor, anchor_sha256, modified) = {
            let mut shared = file.lock().map_err(|_| invalid("rollout reader unavailable"))?;
            let modified = shared.metadata()?.modified()?;
            let fixed_end = complete_end(&mut shared)?;
            // Long rollouts use the bytes just before the fixed end on this same
            // open file. A short suffix can recur across many similar JSON lines.
            let anchor_size = if fixed_end > MAX_VERIFIED_PREFIX { 4096 } else { fixed_end.min(64) as usize };
            let mut anchor = vec![0; anchor_size];
            read_at(&mut shared, fixed_end - anchor.len() as u64, &mut anchor)?;
            let fingerprint = if fixed_end <= MAX_VERIFIED_PREFIX {
                prefix_sha256(&mut shared, fixed_end)?
            } else {
                // A large archive remains pageable under this lease. A new
                // lease cannot reuse its old pages without a verified prefix.
                Sha256::digest(Uuid::new_v4().as_bytes()).into()
            };
            pause("boundary");
            if shared.metadata()?.len() < fixed_end {
                return Err(invalid("rollout changed while taking its boundary"));
            }
            if fixed_end > MAX_VERIFIED_PREFIX {
                check_anchor(&mut shared, fixed_end, &anchor)?;
            }
            (fixed_end, anchor, fingerprint, modified)
        };
        Ok(Self { file, boundary: Boundary { subscription_id, fixed_end, live_after, anchor_sha256, archive_matches: Vec::new() }, anchor, modified })
    }

    pub(crate) fn match_live_messages(
        &mut self, start: u64, messages: &[super::protocol::SnapshotText],
    ) -> io::Result<()> {
        use crate::livebrief::archive_scan::{Budget, Next, Scan, Scanner};
        use super::protocol::Role;
        let end = self.boundary.fixed_end;
        if start >= end || messages.is_empty() { return Ok(()); }
        let mut file = self.file.lock().map_err(|_| invalid("rollout reader unavailable"))?;
        let mut source = file.try_clone()?;
        let mut budget = Budget::new();
        let mut scan = Scan::newer(start);
        let mut scanner = Scanner::new(&mut source, end);
        let mut live = messages.iter();
        let mut matches = Vec::new();
        // The floor was measured before resuming. On a large rollout never reuse
        // another lease's pages, and compare only the new, bounded row stream.
        let large = end > MAX_VERIFIED_PREFIX;
        if large {
            self.check_boundary(&mut file)?;
            if start > 0 {
                let mut lf = [0];
                read_at(&mut file, start - 1, &mut lf)?;
                if lf[0] != b'\n' { return Ok(()); }
            }
        }
        loop {
            let span = match scanner.next(&mut scan, &mut budget).map_err(|_| invalid("rollout scan failed"))? {
                Next::End => break,
                Next::Pending => { budget = Budget::new(); continue; }
                Next::Record(span) => span,
            };
            let Ok(record) = older::read_row(&mut file, span, &mut budget) else { return Ok(()); };
            let payload = &record["payload"];
            if record["type"] != "response_item" || payload["type"] != "message" {
                continue;
            }
            let role = match payload["role"].as_str() {
                Some("assistant") => Role::Assistant,
                Some("user") => Role::User,
                _ => continue,
            };
            let body = &payload["content"];
            let text = body.as_str().map(str::to_owned).unwrap_or_else(|| body.as_array().map(|parts|
                parts.iter().filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n")
            ).unwrap_or_default());
            if text.is_empty() { continue; }
            let Some(message) = live.next() else { return Ok(()); };
            let native_id = payload["item_id"].as_str().or_else(|| payload["id"].as_str());
            if !message.completed || message.truncated || message.role != role || message.text != text
                || native_id.is_some_and(|id| id != message.item_id) || message.sequence > self.boundary.live_after
            {
                return Ok(());
            }
            if native_id.is_none() {
                matches.push(ArchiveMatch { start: span.start, end: span.end, sequence: message.sequence });
            }
        }
        pause("match");
        if scan.boundary != end || !large && !self.prefix_unchanged(&mut file)? {
            return Err(invalid("rollout changed while matching its messages"));
        }
        if large { self.check_boundary(&mut file)?; }
        self.boundary.archive_matches = matches;
        Ok(())
    }

    pub(crate) fn fixed_end(&self) -> u64 { self.boundary.fixed_end }

    /// Only a full prefix hash can verify the bytes outside the anchor.
    /// Larger rollouts use a lease-specific fingerprint, never a prefix hash.
    fn prefix_unchanged(&self, file: &mut File) -> io::Result<bool> {
        let fixed_end = self.boundary.fixed_end;
        Ok(fixed_end <= MAX_VERIFIED_PREFIX && file.metadata()?.len() >= fixed_end
            && prefix_sha256(file, fixed_end)? == self.boundary.anchor_sha256)
    }

    fn check_boundary(&self, file: &mut File) -> io::Result<std::time::SystemTime> {
        let fixed_end = self.boundary.fixed_end;
        let metadata = file.metadata()?;
        if metadata.len() < fixed_end {
            return Err(invalid("rollout was truncated"));
        }
        let modified = metadata.modified()?;
        if fixed_end <= MAX_VERIFIED_PREFIX && modified != self.modified && !self.prefix_unchanged(file)? {
            return Err(invalid("rollout boundary changed"));
        }
        check_anchor(file, fixed_end, &self.anchor)?;
        Ok(modified)
    }

    fn read_page<T>(&mut self, read: impl FnOnce(&mut File) -> io::Result<T>) -> io::Result<T> {
        let mut file = self.file.lock().map_err(|_| invalid("rollout reader unavailable"))?;
        let modified = self.check_boundary(&mut file)?;
        let result = read(&mut file)?;
        pause("page");
        if self.boundary.fixed_end > MAX_VERIFIED_PREFIX {
            // A concurrent append changes the timestamp but not the original end.
            // Verify even when the filesystem did not advance the timestamp.
            self.check_boundary(&mut file)?;
            return Ok(result);
        }
        let after = file.metadata()?;
        if after.len() < self.boundary.fixed_end
            || after.modified()? != modified && !self.prefix_unchanged(&mut file)?
        {
            return Err(invalid("rollout changed while reading a page"));
        }
        self.modified = after.modified()?;
        Ok(result)
    }

    pub(crate) fn page(&mut self, position: u64, limit: usize) -> io::Result<Page> {
        let fixed_end = self.boundary.fixed_end;
        if position > fixed_end || limit < 4 {
            return Err(invalid("invalid history position or page size"));
        }
        let size = (fixed_end - position).min(limit.min(MAX_PAGE_BYTES) as u64) as usize;
        let bytes = self.read_page(|file| {
            let mut bytes = vec![0; size];
            read_at(file, position, &mut bytes)?;
            Ok(bytes)
        })?;
        let text = match String::from_utf8(bytes) {
            Ok(text) => text,
            Err(error) if error.utf8_error().error_len().is_none()
                && error.utf8_error().valid_up_to() != 0 && position + (size as u64) < fixed_end =>
            {
                let valid = error.utf8_error().valid_up_to();
                let mut bytes = error.into_bytes();
                bytes.truncate(valid);
                String::from_utf8(bytes).map_err(|_| invalid("invalid rollout text"))?
            }
            Err(_) => return Err(invalid("invalid rollout text")),
        };
        Ok(Page { boundary: self.boundary.clone(), start: position, next: position + text.len() as u64, text })
    }

}

impl Boundary {
    pub(crate) fn includes_live(&self, subscription: Uuid, sequence: u64, archive_end: Option<u64>) -> bool {
        self.subscription_id == subscription && sequence > self.live_after
            && archive_end.is_none_or(|end| end > self.fixed_end)
    }
}

fn complete_end(file: &mut File) -> io::Result<u64> {
    let length = file.metadata()?.len();
    let lower_limit = length.saturating_sub(MAX_INCOMPLETE_TAIL);
    let mut end = length;
    let mut bytes = [0; 4096];
    while end > lower_limit {
        let size = (end - lower_limit).min(bytes.len() as u64) as usize;
        let start = end - size as u64;
        read_at(file, start, &mut bytes[..size])?;
        if let Some(last) = bytes[..size].iter().rposition(|byte| *byte == b'\n') {
            return Ok(start + last as u64 + 1);
        }
        end = start;
    }
    if lower_limit != 0 {
        return Err(invalid("incomplete rollout row exceeds the scan limit"));
    }
    Ok(0)
}

fn check_anchor(file: &mut File, end: u64, expected: &[u8]) -> io::Result<()> {
    let mut actual = vec![0; expected.len()];
    read_at(file, end - expected.len() as u64, &mut actual)?;
    if actual != expected { return Err(invalid("rollout boundary changed")); }
    Ok(())
}

fn prefix_sha256(file: &mut File, end: u64) -> io::Result<[u8; 32]> {
    file.seek(SeekFrom::Start(0))?;
    let mut remaining = end;
    let mut digest = Sha256::new();
    let mut chunk = [0; 16 * 1024];
    while remaining != 0 {
        let len = remaining.min(chunk.len() as u64) as usize;
        file.read_exact(&mut chunk[..len])?;
        digest.update(&chunk[..len]);
        remaining -= len as u64;
    }
    Ok(digest.finalize().into())
}

fn read_at(file: &mut File, position: u64, bytes: &mut [u8]) -> io::Result<()> {
    file.seek(SeekFrom::Start(position))?;
    file.read_exact(bytes)
}

fn invalid(reason: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, reason) }

#[cfg(test)]
thread_local! {
    static PAUSE: std::cell::RefCell<Option<Box<dyn FnMut(&'static str)>>> = const { std::cell::RefCell::new(None) };
}

/// Lets a test append to the rollout between two steps of one read.
fn pause(_point: &'static str) {
    #[cfg(test)]
    PAUSE.with(|hook| if let Some(hook) = hook.borrow_mut().as_mut() { hook(_point) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c2ff_005_records_the_byte_range_and_sequence_of_the_anonymous_message() {
        use super::super::protocol::{Role, SnapshotText};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fixture.jsonl");
        let earlier = b"{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":\"same-event\"}}\n";
        let new = earlier;
        let mut content = earlier.to_vec();
        content.extend(new);
        fs::write(&path, &content).unwrap();
        let sample = SnapshotText {
            item_id: "example-message".into(), turn_id: Some("example-turn".into()), position: 1, sequence: 2,
            role: Role::Assistant, text: "same-event".into(), completed: true, truncated: false, cancelled: false,
        };
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        history.match_live_messages(earlier.len() as u64, &[sample]).unwrap();
        let page = history.page(0, 64 * 1024).unwrap();
        let matches = &page.boundary.archive_matches;
        assert_eq!(matches.len(), 1);
        assert_eq!((matches[0].start, matches[0].end, matches[0].sequence),
            (earlier.len() as u64, content.len() as u64, 2));
    }

    const ROW: &[u8] = b"{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":\"same-event\"}}
";

    /// Codex appends to a running conversation. On macOS each append moves
    /// the modification time, so append one row and move the time on.
    fn append_row(path: &Path, seconds: u64) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        std::io::Write::write_all(&mut file, ROW).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(seconds)).unwrap();
    }

    fn appending_at(point: &'static str, path: PathBuf) {
        let mut done = false;
        PAUSE.with(|hook| *hook.borrow_mut() = Some(Box::new(move |at| {
            if at == point && !done { done = true; append_row(&path, 30); }
        })));
    }

    fn clear_pause() { PAUSE.with(|hook| *hook.borrow_mut() = None); }

    #[test]
    fn c2i_r3_002_append_while_taking_the_boundary_keeps_the_history() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fixture.jsonl");
        fs::write(&path, ROW).unwrap();
        appending_at("boundary", path.clone());
        let opened = History::open(&path, Uuid::new_v4(), 0);
        clear_pause();
        let mut history = opened.expect("an append after the fixed end is not a changed history");
        assert_eq!(history.fixed_end(), ROW.len() as u64);
        assert_eq!(history.page(0, 64 * 1024).unwrap().text.as_bytes(), ROW);
    }

    #[test]
    fn c2i_r3_002_append_while_matching_live_messages_keeps_the_match() {
        use super::super::protocol::{Role, SnapshotText};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fixture.jsonl");
        fs::write(&path, [ROW, ROW].concat()).unwrap();
        let sample = SnapshotText {
            item_id: "example-message".into(), turn_id: Some("example-turn".into()), position: 1, sequence: 2,
            role: Role::Assistant, text: "same-event".into(), completed: true, truncated: false, cancelled: false,
        };
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        appending_at("match", path.clone());
        let matched = history.match_live_messages(ROW.len() as u64, &[sample]);
        clear_pause();
        matched.expect("an append after the fixed end is not a changed history");
        let page = history.page(0, 64 * 1024).unwrap();
        assert_eq!(page.boundary.archive_matches.len(), 1);
        assert_eq!(page.next, 2 * ROW.len() as u64);
    }

    #[test]
    fn c2i_r3_002_append_while_reading_a_page_returns_the_page() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fixture.jsonl");
        fs::write(&path, [ROW, ROW].concat()).unwrap();
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        append_row(&path, 10);
        // Before this read the time already moved: the verified prefix still matches.
        assert_eq!(history.page(0, ROW.len()).unwrap().text.as_bytes(), ROW);
        appending_at("page", path.clone());
        let page = history.page(ROW.len() as u64, 64 * 1024);
        clear_pause();
        let page = page.expect("an append after the fixed end is not a changed history");
        assert_eq!((page.start, page.next), (ROW.len() as u64, 2 * ROW.len() as u64));
    }

    #[test]
    fn c2i_r3_002_a_rewrite_of_the_same_length_is_still_refused() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fixture.jsonl");
        let other = String::from_utf8(ROW.to_vec()).unwrap().replace("same-event", "next-event");
        let mut content = [ROW, ROW].concat();
        fs::write(&path, &content).unwrap();
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        content[..ROW.len()].copy_from_slice(other.as_bytes());
        fs::write(&path, &content).unwrap();
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(60)).unwrap();
        assert!(history.page(0, 64 * 1024).is_err());
        // A rewrite during a page read is refused as well.
        fs::write(&path, [ROW, ROW].concat()).unwrap();
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let target = path.clone();
        let changed = other.clone();
        PAUSE.with(|hook| *hook.borrow_mut() = Some(Box::new(move |at| {
            if at == "page" {
                let mut bytes = fs::read(&target).unwrap();
                bytes[..changed.len()].copy_from_slice(changed.as_bytes());
                fs::write(&target, &bytes).unwrap();
                let file = fs::OpenOptions::new().write(true).open(&target).unwrap();
                file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(90)).unwrap();
            }
        })));
        let page = history.page(ROW.len() as u64, 64 * 1024);
        clear_pause();
        assert!(page.is_err());
    }

    const LARGE_END: u64 = 17 * 1024 * 1024;

    fn padded_history(path: &Path, size: u64) {
        use std::io::Write;
        // A single ignored row and enough complete messages for two reverse pages.
        let mut file = File::create(path).unwrap();
        let head = b"{\"type\":\"padding\",\"content\":\"";
        let tail = b"\"}\n";
        let padding = size - (head.len() + tail.len() + 64 * ROW.len()) as u64;
        file.write_all(head).unwrap();
        io::copy(&mut io::repeat(b'x').take(padding), &mut file).unwrap();
        file.write_all(tail).unwrap();
        file.write_all(&ROW.repeat(64)).unwrap();
        assert_eq!(file.metadata().unwrap().len(), size);
    }

    fn match_last(history: &mut History) -> io::Result<()> {
        use super::super::protocol::{Role, SnapshotText};
        let sample = SnapshotText {
            item_id: "last".into(), turn_id: Some("turn".into()), position: 1, sequence: 2,
            role: Role::Assistant, text: "same-event".into(), completed: true, truncated: false, cancelled: false,
        };
        history.match_live_messages(LARGE_END - ROW.len() as u64, &[sample])
    }

    #[test]
    fn large_history_append_between_pages_keeps_the_previous_thirty_messages() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, LARGE_END);
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        let latest = history.older(None).unwrap();
        assert_eq!((latest.next, latest.records.len()), (LARGE_END, 30));
        append_row(&path, 10);
        let older = history.older(Some(latest.start)).expect("read earlier messages after an append");
        assert_eq!(older.boundary, latest.boundary);
        assert_eq!((older.next, older.records.len()), (latest.start, 30));
        assert_eq!(older.start, LARGE_END - 60 * ROW.len() as u64);
    }

    #[test]
    fn large_history_append_while_opening_stops_at_the_original_end() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, LARGE_END);
        appending_at("boundary", path.clone());
        let opened = History::open(&path, Uuid::new_v4(), 2);
        clear_pause();
        let mut history = opened.expect("an append during open must preserve the original end");
        assert_eq!(fs::metadata(path).unwrap().len(), LARGE_END + ROW.len() as u64);
        assert_eq!(history.fixed_end(), LARGE_END);
        assert_eq!(history.older(None).unwrap().records.last().unwrap().end, LARGE_END);
    }

    #[test]
    fn large_history_append_during_matching_keeps_the_exact_live_match() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, LARGE_END);
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        appending_at("match", path.clone());
        let matched = match_last(&mut history);
        clear_pause();
        matched.expect("an append during matching must keep the match");
        assert_eq!(fs::metadata(path).unwrap().len(), LARGE_END + ROW.len() as u64);
        let page = history.older(None).unwrap();
        assert_eq!(page.boundary.archive_matches, vec![ArchiveMatch {
            start: LARGE_END - ROW.len() as u64, end: LARGE_END, sequence: 2,
        }]);
    }

    #[test]
    fn large_history_append_during_a_page_read_keeps_the_original_end() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, LARGE_END);
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        appending_at("page", path.clone());
        let page = history.older(None);
        clear_pause();
        let page = page.expect("an append during a page read is safe");
        assert_eq!(fs::metadata(path).unwrap().len(), LARGE_END + ROW.len() as u64);
        assert_eq!(page.next, LARGE_END);
        assert_eq!(page.boundary.fixed_end, LARGE_END);
    }

    // Keep both the last 64 bytes and the original modification time intact.
    // A timestamp check alone must not hide a change inside the larger anchor.
    fn damage_during_read(point: &'static str, truncate: bool) {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, LARGE_END);
        let target = path.clone();
        PAUSE.with(|hook| *hook.borrow_mut() = Some(Box::new(move |at| {
            if at != point { return; }
            let mut file = fs::OpenOptions::new().read(true).write(true).open(&target).unwrap();
            let modified = file.metadata().unwrap().modified().unwrap();
            if truncate {
                file.set_len(LARGE_END - 1).unwrap();
            } else {
                let mut byte = [0];
                read_at(&mut file, LARGE_END - 4096, &mut byte).unwrap();
                file.seek(SeekFrom::Current(-1)).unwrap();
                file.write_all(&[byte[0] ^ 1]).unwrap();
            }
            file.set_modified(modified).unwrap();
        })));
        let result = History::open(&path, Uuid::new_v4(), 2).and_then(|mut history| match point {
            "match" => match_last(&mut history),
            "page" => history.older(None).map(|_| ()),
            "boundary" => Ok(()),
            _ => unreachable!(),
        });
        clear_pause();
        assert!(result.is_err(), "{point} accepted a changed record");
    }

    #[test]
    fn large_history_refuses_truncation_during_each_read_step() {
        for point in ["boundary", "page", "match"] { damage_during_read(point, true); }
    }

    #[test]
    fn large_history_checks_the_entire_four_kibibytes_even_with_the_same_timestamp() {
        for point in ["boundary", "page", "match"] { damage_during_read(point, false); }
    }

    #[test]
    fn exactly_sixteen_mib_still_checks_the_whole_prefix_after_a_write() {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.jsonl");
        padded_history(&path, 16 * 1024 * 1024);
        let mut history = History::open(&path, Uuid::new_v4(), 2).unwrap();
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start(64)).unwrap();
        file.write_all(b"y").unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10)).unwrap();
        drop(file);
        assert!(history.older(None).is_err());
    }
}
