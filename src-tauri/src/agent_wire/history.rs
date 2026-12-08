//! Read-only, resumable evidence discovery and fixed-end rollout pages.
use serde::Serialize;
use std::fs::{self, DirEntry, File, ReadDir};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

use super::protocol::decimal;

const MAX_STEP: usize = 256;
const MAX_DEPTH: usize = 32;
const MAX_MAPPING_BYTES: usize = 128;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_PAGE_BYTES: usize = 64 * 1024;
const MAX_INCOMPLETE_TAIL: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Evidence {
    Pending,
    Absent,
    One,
    Conflict,
    Unavailable,
}

enum Scope {
    Mapping(Uuid),
    Rollout(Uuid),
}

pub(crate) struct Discovery {
    scope: Scope,
    root: PathBuf,
    pending: Vec<ReadDir>,
    rollout: Option<(PathBuf, Arc<Mutex<File>>)>,
    mapping: Option<Uuid>,
    result: Evidence,
}

impl Discovery {
    pub(crate) fn mappings(root: &Path, tab: Uuid) -> io::Result<Self> {
        Self::new(root, Scope::Mapping(tab))
    }

    pub(crate) fn rollouts(root: &Path, thread: Uuid) -> io::Result<Self> {
        Self::new(root, Scope::Rollout(thread))
    }

    fn new(root: &Path, scope: Scope) -> io::Result<Self> {
        let id = match scope { Scope::Mapping(id) | Scope::Rollout(id) => id };
        if id.is_nil() || !fs::symlink_metadata(root)?.is_dir() {
            return Err(invalid("invalid evidence root"));
        }
        let root = root.canonicalize()?;
        let pending = vec![fs::read_dir(&root)?];
        Ok(Self { scope, root, pending, rollout: None, mapping: None, result: Evidence::Pending })
    }

    pub(crate) fn step(&mut self, work: usize) -> Evidence {
        if self.result != Evidence::Pending {
            return self.result;
        }
        for _ in 0..work.min(MAX_STEP) {
            let Some(dir) = self.pending.last_mut() else {
                self.result = if self.rollout.is_some() || self.mapping.is_some() {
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
        match self.scope {
            Scope::Mapping(tab) => {
                if !name.to_str().is_some_and(|name| matches_mapping(name, tab)) {
                    return Ok(());
                }
                let (_, file) = open_entry(&self.root, &entry)?;
                let mut bytes = Vec::new();
                file.take(MAX_MAPPING_BYTES as u64 + 1).read_to_end(&mut bytes)
                    .map_err(|_| Evidence::Unavailable)?;
                let thread = parse_mapping(&bytes).ok_or(Evidence::Unavailable)?;
                if self.mapping.is_some_and(|previous| previous != thread) {
                    return Err(Evidence::Conflict);
                }
                self.mapping = Some(thread);
            }
            Scope::Rollout(thread) => {
                let kind = entry.file_type().map_err(|_| Evidence::Unavailable)?;
                if kind.is_dir() {
                    if self.pending.len() >= MAX_DEPTH {
                        return Err(Evidence::Unavailable);
                    }
                    let path = entry.path().canonicalize().map_err(|_| Evidence::Unavailable)?;
                    if !path.starts_with(&self.root) || kind != fs::symlink_metadata(entry.path())
                        .map_err(|_| Evidence::Unavailable)?.file_type()
                    {
                        return Err(Evidence::Unavailable);
                    }
                    self.pending.push(fs::read_dir(path).map_err(|_| Evidence::Unavailable)?);
                } else if name.to_str().is_some_and(|name| {
                    name.starts_with("rollout-") && name.ends_with(&format!("-{thread}.jsonl"))
                }) {
                    let (path, file) = open_entry(&self.root, &entry)?;
                    check_header(&file, thread)?;
                    if self.rollout.is_some() {
                        return Err(Evidence::Conflict);
                    }
                    self.rollout = Some((path, Arc::new(Mutex::new(file))));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn mapping(&self) -> Option<Uuid> {
        (self.result == Evidence::One).then_some(self.mapping).flatten()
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

fn matches_mapping(name: &str, tab: Uuid) -> bool {
    let Some(stem) = name.strip_suffix(".txt") else { return false; };
    if Uuid::parse_str(stem).ok() == Some(tab) && stem.len() == 36 {
        return true;
    }
    let Some(legacy) = stem.strip_prefix("pty-") else { return false; };
    let Some(suffix) = legacy.get(legacy.len().saturating_sub(36)..) else { return false; };
    suffix.len() == 36
        && legacy.as_bytes().get(legacy.len().saturating_sub(37)) == Some(&b'-')
        && Uuid::parse_str(suffix).ok() == Some(tab)
}

fn parse_mapping(bytes: &[u8]) -> Option<Uuid> {
    if bytes.len() > MAX_MAPPING_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?.trim_end_matches(['\r', '\n']);
    let id = text.strip_prefix("codex:")?;
    let parsed = Uuid::parse_str(id).ok()?;
    (parsed.to_string() == id && !parsed.is_nil()).then_some(parsed)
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
    let file = File::open(&path).map_err(|_| Evidence::Unavailable)?;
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
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Boundary {
    pub subscription_id: Uuid,
    #[serde(serialize_with = "decimal")]
    pub fixed_end: u64,
    #[serde(serialize_with = "decimal")]
    pub live_after: u64,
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
        let (fixed_end, anchor) = {
            let mut shared = file.lock().map_err(|_| invalid("rollout reader unavailable"))?;
            let fixed_end = complete_end(&mut shared)?;
            let mut anchor = vec![0; fixed_end.min(64) as usize];
            read_at(&mut shared, fixed_end - anchor.len() as u64, &mut anchor)?;
            (fixed_end, anchor)
        };
        Ok(Self { file, boundary: Boundary { subscription_id, fixed_end, live_after }, anchor })
    }

    pub(crate) fn page(&mut self, position: u64, limit: usize) -> io::Result<Page> {
        let fixed_end = self.boundary.fixed_end;
        if position > fixed_end || limit < 4 {
            return Err(invalid("invalid history position or page size"));
        }
        let mut file = self.file.lock().map_err(|_| invalid("rollout reader unavailable"))?;
        if file.metadata()?.len() < fixed_end {
            return Err(invalid("rollout was truncated"));
        }
        let mut anchor = vec![0; self.anchor.len()];
        read_at(&mut file, fixed_end - anchor.len() as u64, &mut anchor)?;
        if anchor != self.anchor {
            return Err(invalid("rollout boundary changed"));
        }
        let size = (fixed_end - position).min(limit.min(MAX_PAGE_BYTES) as u64) as usize;
        let mut bytes = vec![0; size];
        read_at(&mut file, position, &mut bytes)?;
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
        Ok(Page { boundary: self.boundary, start: position, next: position + text.len() as u64, text })
    }

    pub(crate) fn boundary(&self) -> Boundary { self.boundary }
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

fn read_at(file: &mut File, position: u64, bytes: &mut [u8]) -> io::Result<()> {
    file.seek(SeekFrom::Start(position))?;
    file.read_exact(bytes)
}

fn invalid(reason: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, reason) }
