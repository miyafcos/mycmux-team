use crate::models::SessionEntry;
use crate::path_norm::crsm_dir;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

// Bumped to 7 when headless/exec sessions became non-human: cached entries keep
// the has_user_messages verdict computed by the scanner that wrote them, and
// unchanged transcripts are never rescanned. Without this bump the new filter
// would only apply to sessions written after the upgrade.
pub const CACHE_SCHEMA_VERSION: u16 = 7;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FileStamp {
    pub mtime_ms: i64,
    pub len: u64,
    #[serde(default)]
    mtime_subsec_ns: Option<u32>,
    #[serde(default)]
    identity: Option<(u64, u64)>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CacheFile {
    pub schema_version: u16,
    pub generated_at: DateTime<Utc>,
    pub file_stamps: HashMap<String, FileStamp>,
    pub entries: Vec<SessionEntry>,
    #[serde(default)]
    pub claude_hidden_live_entries: Vec<SessionEntry>,
    // Keep the unmerged preview so an unchanged index can use fresh live results.
    #[serde(default)]
    pub claude_index_previews: Option<HashMap<String, String>>,
}

pub struct CacheLookup {
    file_stamps: HashMap<String, FileStamp>,
    by_path: HashMap<String, Vec<SessionEntry>>,
    claude_index_previews: Option<HashMap<String, String>>,
}

pub fn cache_path(home: &Path) -> PathBuf {
    crsm_dir(home).join("cache").join("sessions.json")
}

impl FileStamp {
    /// A stamp written before `mtime_subsec_ns` and `identity` existed (v0.90.17)
    /// carries neither. It can only be compared by length and millisecond time,
    /// so a scan that finds both unchanged keeps the cached result instead of
    /// rereading the file. The scan then stores its own complete stamp, and every
    /// later scan compares all four fields.
    fn matches(&self, current: &FileStamp) -> bool {
        if self.mtime_subsec_ns.is_none() && self.identity.is_none() {
            return self.mtime_ms == current.mtime_ms && self.len == current.len;
        }
        self == current
    }
}

pub fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = path.metadata().ok()?;
    let modified: DateTime<Utc> = metadata.modified().ok()?.into();
    Some(FileStamp {
        mtime_ms: modified.timestamp_millis(),
        len: metadata.len(),
        mtime_subsec_ns: Some(modified.timestamp_subsec_nanos()),
        identity: file_identity(&metadata),
    })
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::windows::fs::MetadataExt;
    Some((metadata.creation_time(), 0))
}

#[cfg(not(any(unix, windows)))]
fn file_identity(_: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

pub fn stamp_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn load_cache(home: &Path) -> Option<CacheFile> {
    let path = cache_path(home);
    let contents = fs::read_to_string(path).ok()?;
    let cache: CacheFile = serde_json::from_str(&contents).ok()?;
    if cache.schema_version != CACHE_SCHEMA_VERSION {
        return None;
    }
    Some(cache)
}

pub fn save_cache(home: &Path, cache: &CacheFile) -> Result<(), String> {
    let path = cache_path(home);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create cache dir: {error}"))?;
    }
    let tmp_path = path.with_extension("json.tmp");
    let json =
        serde_json::to_string_pretty(cache).map_err(|error| format!("serialize cache: {error}"))?;
    fs::write(&tmp_path, json).map_err(|error| format!("write cache tmp: {error}"))?;
    fs::rename(&tmp_path, &path).map_err(|error| format!("replace cache: {error}"))
}

impl CacheFile {
    pub fn empty() -> Self {
        Self {
            schema_version: CACHE_SCHEMA_VERSION,
            generated_at: Utc::now(),
            file_stamps: HashMap::new(),
            entries: Vec::new(),
            claude_hidden_live_entries: Vec::new(),
            claude_index_previews: None,
        }
    }

    pub fn lookup(&self) -> CacheLookup {
        let mut by_path: HashMap<String, Vec<SessionEntry>> = HashMap::new();
        for entry in self.entries.iter().chain(&self.claude_hidden_live_entries) {
            by_path
                .entry(stamp_key(&entry.source_path))
                .or_default()
                .push(entry.clone());
        }
        CacheLookup {
            file_stamps: self.file_stamps.clone(),
            by_path,
            claude_index_previews: self.claude_index_previews.clone(),
        }
    }
}

impl CacheLookup {
    pub(crate) fn matches(&self, key: &str, stamp: Option<&FileStamp>) -> bool {
        stamp.is_some_and(|stamp| self.file_stamps.get(key).is_some_and(|old| old.matches(stamp)))
    }

    pub(crate) fn index_entries(&self, key: &str, stamp: Option<&FileStamp>) -> Option<Vec<SessionEntry>> {
        let previews = self.claude_index_previews.as_ref()?;
        if !self.matches(key, stamp) {
            return None;
        }
        self.by_path.get(key).into_iter().flatten().map(|cached| {
            let mut entry = cached.clone();
            entry.preview.clone_from(previews.get(&entry.id)?);
            entry.has_user_messages = false;
            Some(entry)
        }).collect()
    }

    pub(crate) fn entry(&self, key: &str, stamp: Option<&FileStamp>) -> Option<SessionEntry> {
        if !self.matches(key, stamp) {
            return None;
        }
        self.by_path
            .get(key)
            .and_then(|entries| entries.first())
            .cloned()
    }
}
