use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::OnceLock;

type TranscriptReader = Box<dyn Read + Send>;
type OpenTranscript = fn(&Path) -> io::Result<TranscriptReader>;
static OPEN_TRANSCRIPT: OnceLock<OpenTranscript> = OnceLock::new();

/// The hosting app can meter reads without changing standalone CRSM behavior.
pub fn set_transcript_reader(open: OpenTranscript) {
    let _ = OPEN_TRANSCRIPT.set(open);
}

pub(crate) fn open(path: &Path) -> io::Result<TranscriptReader> {
    if let Some(open) = OPEN_TRANSCRIPT.get() { return open(path); }
    Ok(Box::new(File::open(path)?))
}
