//! Count physical transcript reads, including buffered read-ahead and gzip input.
use std::collections::HashMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const MINUTE_MS: u64 = 60_000;
const LOG_THRESHOLD_MIB: u64 = 50;
const LOG_THRESHOLD_BYTES: u64 = LOG_THRESHOLD_MIB * 1024 * 1024;
type Files = HashMap<PathBuf, Arc<AtomicU64>>;
type Modules = HashMap<&'static str, Files>;
static MODULES: OnceLock<Mutex<Modules>> = OnceLock::new();

fn counter(module: &'static str, path: &Path) -> Arc<AtomicU64> {
    let mut modules = MODULES.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
    let files = modules.entry(module).or_default();
    if let Some(counter) = files.get(path) { return counter.clone(); }
    files.entry(path.to_owned()).or_default().clone()
}

#[cfg(test)]
pub(crate) fn bytes_read(path: &Path) -> u64 {
    MODULES.get_or_init(Mutex::default).lock().unwrap().values()
        .filter_map(|files| files.get(path)).map(|n| n.load(Ordering::Relaxed)).sum()
}

pub(crate) struct TranscriptFile {
    file: File,
    bytes: Option<Arc<AtomicU64>>,
}

fn is_transcript_path(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        || (path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("gz"))
            && Path::new(path.file_stem().unwrap_or_default()).extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl")))
}

impl TranscriptFile {
    pub(crate) fn open(module: &'static str, path: impl AsRef<Path>) -> io::Result<Self> {
        let path = path.as_ref();
        Ok(Self::from_file(module, path, File::open(path)?))
    }

    pub(crate) fn from_file(module: &'static str, path: &Path, file: File) -> Self {
        Self { file, bytes: is_transcript_path(path).then(|| counter(module, path)) }
    }

    pub(crate) fn as_file(&self) -> &File { &self.file }

    pub(crate) fn metadata(&self) -> io::Result<Metadata> { self.file.metadata() }
}

impl Read for TranscriptFile {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buffer)?;
        if let Some(bytes) = &self.bytes { bytes.fetch_add(n as u64, Ordering::Relaxed); }
        Ok(n)
    }
}

impl Seek for TranscriptFile {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.file.seek(position)
    }
}

// Preserve the platform's copy semantics (including metadata) at existing copy sites.
pub(crate) fn copy(module: &'static str, source: &Path, target: &Path) -> io::Result<u64> {
    let bytes = fs::copy(source, target)?;
    if is_transcript_path(source) { counter(module, source).fetch_add(bytes, Ordering::Relaxed); }
    Ok(bytes)
}

#[derive(Default)]
pub(crate) struct ReadLog {
    last_sample_ms: u64,
}

impl ReadLog {
    pub(crate) fn poll(&mut self, now_ms: u64, lines: &mut Vec<String>) {
        let elapsed = now_ms.saturating_sub(self.last_sample_ms);
        if elapsed < MINUTE_MS { return; }
        self.last_sample_ms = now_ms;
        if let Some(modules) = MODULES.get() {
            let mut modules = modules.lock().unwrap_or_else(|p| p.into_inner());
            sample(&mut modules, elapsed, lines);
        }
    }
}

fn sample(modules: &mut Modules, elapsed_ms: u64, lines: &mut Vec<String>) {
    for (module, files) in modules.iter_mut() {
        let mut total = 0u64;
        let mut top: Vec<(u64, PathBuf)> = Vec::with_capacity(3);
        files.retain(|path, counter| {
            let still_open = Arc::strong_count(counter) > 1;
            let bytes = counter.swap(0, Ordering::Relaxed);
            total = total.saturating_add(bytes);
            if bytes != 0 {
                let rank = top.partition_point(|(larger, other)| *larger > bytes || (*larger == bytes && other < path));
                if rank < 3 {
                    if top.len() == 3 { top.pop(); }
                    top.insert(rank, (bytes, path.clone()));
                }
            }
            still_open
        });
        if total > LOG_THRESHOLD_BYTES {
            let names = top.iter().map(|(bytes, path)| {
                format!("{:?}:{bytes}", path.file_name().unwrap_or_default())
            }).collect::<Vec<_>>().join(",");
            lines.push(format!("[io-read] module={module} bytes={total} files={names} window_ms={elapsed_ms} threshold_mib={LOG_THRESHOLD_MIB}"));
        }
    }
    modules.retain(|_, files| !files.is_empty());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_totals_only_log_over_threshold_and_show_the_three_largest_paths() {
        let mut modules = Modules::from([
            ("archive", Files::from([
                (PathBuf::from("a.jsonl"), Arc::new(AtomicU64::new(3))),
                (PathBuf::from("b.jsonl"), Arc::new(AtomicU64::new(LOG_THRESHOLD_BYTES))),
                (PathBuf::from("c.jsonl"), Arc::new(AtomicU64::new(1))),
                (PathBuf::from("d.jsonl"), Arc::new(AtomicU64::new(2))),
            ])),
            ("livebrief", Files::from([
                (PathBuf::from("live.jsonl"), Arc::new(AtomicU64::new(LOG_THRESHOLD_BYTES))),
            ])),
        ]);
        let mut lines = Vec::new();
        sample(&mut modules, MINUTE_MS, &mut lines);
        assert_eq!(lines, vec![format!(
            "[io-read] module=archive bytes={} files=\"b.jsonl\":{},\"a.jsonl\":3,\"d.jsonl\":2 window_ms=60000 threshold_mib=50",
            LOG_THRESHOLD_BYTES + 6, LOG_THRESHOLD_BYTES,
        )]);
        assert!(modules.is_empty());
    }
}
