//! Oversized Codex JSONL metadata. Only a top-level type in the fixed header
//! can identify a row. While finding its LF, check the framing too: a torn
//! record, a second type or a malformed payload must still leave a gap.
use super::{complete_line_records, ByteRange, ParsedRecords, MAX_LINE_BYTES};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

pub(super) const HEADER_BYTES: usize = 512;
const EXTRA_SCAN: u64 = 4 * 1024 * 1024;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Need {
    #[default]
    Root,
    FirstKey,
    Key,
    Colon,
    FirstItem,
    Value,
    Separator,
    Done,
}

/// A bounded recognizer, shared with the paged archive (which may suspend
/// mid-line). No payload string or object is collected. Recognition stops
/// after HEADER_BYTES; subsequent bytes can only invalidate the decision.
#[derive(Default)]
pub(super) struct Probe {
    consumed: usize,
    known: bool,
    invalid: bool,
    need: Need,
    closers: Vec<u8>,
    type_value: bool,
    quoted: bool,
    escape: bool,
    hex: u8,
    code_unit: u16,
    high_surrogate: bool,
    utf8: Vec<u8>,
    token: Vec<u8>,
}

pub(super) fn is_world_state_header(prefix: &[u8]) -> bool {
    let mut probe = Probe::default();
    probe.feed(&prefix[..prefix.len().min(HEADER_BYTES)]);
    probe.known && !probe.invalid
}

impl Probe {
    pub(super) fn is_known(&self) -> bool {
        self.known && !self.invalid && self.need == Need::Done
    }

    pub(super) fn feed(&mut self, bytes: &[u8]) {
        if self.invalid {
            return;
        }
        for &byte in bytes {
            if (!self.known && self.consumed >= HEADER_BYTES) || !self.step(byte) {
                self.invalid = true;
                return;
            }
            self.consumed += 1;
        }
    }

    fn step(&mut self, b: u8) -> bool {
        use Need::*;
        if self.quoted {
            // Keep only a bounded root key or the type value. Escaping every
            // character in "world_state" still fits in 80 bytes.
            if self.closers.len() == 1
                && (matches!(self.need, Key | FirstKey) || self.type_value)
                && self.token.len() < 80
            {
                self.token.push(b);
            }
            if self.hex != 0 {
                let Some(digit) = (b as char).to_digit(16) else {
                    return false;
                };
                self.code_unit = (self.code_unit << 4) | digit as u16;
                self.hex -= 1;
                if self.hex == 0 {
                    let low = (0xdc00..=0xdfff).contains(&self.code_unit);
                    if self.high_surrogate != low {
                        return false;
                    }
                    self.high_surrogate = (0xd800..=0xdbff).contains(&self.code_unit);
                }
                return true;
            }
            if self.escape {
                self.escape = false;
                if b == b'u' {
                    self.hex = 4;
                    self.code_unit = 0;
                    return true;
                }
                if self.high_surrogate {
                    return false;
                }
                return matches!(b, b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't');
            }
            if self.high_surrogate && b != b'\\' {
                return false;
            }
            if !self.utf8.is_empty() || !b.is_ascii() {
                self.utf8.push(b);
                return match std::str::from_utf8(&self.utf8) {
                    Ok(_) => {
                        self.utf8.clear();
                        true
                    }
                    Err(e) => e.error_len().is_none() && self.utf8.len() < 4,
                };
            }
            if b == b'\\' {
                self.escape = true;
                return true;
            }
            if b != b'"' {
                return b >= 0x20;
            }
            self.quoted = false;
            if matches!(self.need, Key | FirstKey) {
                self.need = Colon;
                self.type_value = self.closers.len() == 1
                    && serde_json::from_slice::<String>(&self.token).ok().as_deref() == Some("type");
                if self.type_value && self.known {
                    return false;
                }
            } else {
                self.need = Separator;
                if self.type_value {
                    if serde_json::from_slice::<String>(&self.token).ok().as_deref() != Some("world_state") {
                        return false;
                    }
                    self.known = true;
                    self.type_value = false;
                }
            }
            self.token.clear();
            return true;
        }
        if !self.token.is_empty() {
            if !matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b',' | b']' | b'}') {
                if self.token.len() >= 128 {
                    return false;
                }
                self.token.push(b);
                return true;
            }
            if serde_json::from_slice::<serde_json::Value>(&self.token).is_err() {
                return false;
            }
            self.token.clear();
            self.need = Separator;
        }
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            return true;
        }
        let value = matches!(self.need, FirstItem | Value);
        if self.need == Value && self.type_value && b != b'"' {
            return false;
        }
        match b {
            b'"' if value || matches!(self.need, Key | FirstKey) => {
                self.quoted = true;
                if self.closers.len() == 1 {
                    self.token.push(b);
                }
            }
            b'{' if value || self.need == Root => {
                self.closers.push(b'}');
                self.need = FirstKey;
            }
            b'[' if value => {
                self.closers.push(b']');
                self.need = FirstItem;
            }
            b':' if self.need == Colon => self.need = Value,
            b',' if self.need == Separator => {
                self.need = if self.closers.last() == Some(&b'}') { Key } else { Value }
            }
            b'}' | b']' if matches!(self.need, Separator | FirstKey | FirstItem) => {
                if self.closers.pop() != Some(b) {
                    return false;
                }
                self.need = if self.closers.is_empty() { Done } else { Separator };
            }
            b'-' | b'0'..=b'9' | b't' | b'f' | b'n' if value => self.token.push(b),
            _ => return false,
        }
        self.closers.len() <= 128
    }
}

/// A compact window still reports physical JSONL positions. An empty line
/// stands for a verified non-event and a non-UTF8 line for an actual gap.
/// Neither marker is dispatched to an adapter or used for a source hash.
pub(crate) struct Window {
    pub(crate) bytes: Vec<u8>,
    pub(crate) start: u64,
    pub(crate) end: u64,
    // Stored offset just after each marker -> original file offset.
    offsets: Vec<(usize, u64)>,
}

impl Window {
    pub(crate) fn plain(bytes: Vec<u8>, start: u64) -> Self {
        Self { end: start + bytes.len() as u64, bytes, start, offsets: vec![] }
    }

    fn position(&self, at: usize) -> u64 {
        let i = self.offsets.partition_point(|(boundary, _)| *boundary <= at);
        let (base, original) = if i == 0 { (0, self.start) } else { self.offsets[i - 1] };
        original + (at - base) as u64
    }

    pub(crate) fn lines(&self) -> impl Iterator<Item = (ByteRange, &[u8])> {
        let mut at = 0;
        self.bytes.split_inclusive(|b| *b == b'\n').map(move |line| {
            let start = self.position(at);
            at += line.len();
            (ByteRange { start, end: self.position(at) }, line)
        })
    }

    pub(super) fn parsed(&self) -> ParsedRecords<'_> {
        let mut parsed = complete_line_records(&self.bytes, self.start);
        if !self.offsets.is_empty() {
            let absolute = |n| self.position((n - self.start) as usize);
            for (_, range) in &mut parsed.records {
                range.start = absolute(range.start);
                range.end = absolute(range.end);
            }
            parsed.committed_end = absolute(parsed.committed_end);
        }
        parsed
    }

    pub(crate) fn incomplete(&self) -> bool {
        self.position(self.bytes.len()) < self.end
    }

    pub(crate) fn codex(path: &Path, owner: &'static str, len: u64, budget: u64, tail: bool) -> io::Result<Self> {
        let mut file = crate::transcript_io::TranscriptFile::open(owner, path)?;
        // Only a verified metadata row earns extra room. Bound the scan, even
        // for a file made entirely of world_state records. Never assume that a
        // suffix starting in the middle of a long line is a record header.
        let limit = budget.saturating_add(EXTRA_SCAN);
        let mut start = if tail && len > limit { len - budget } else { 0 };
        // If even the extra allowance cannot reach the beginning, keep the
        // usual tail. Peek one preceding byte to recognize an exact boundary.
        let from = start.saturating_sub(1);
        if from > 0 {
            file.seek(SeekFrom::Start(from))?;
        }
        let mut input = BufReader::with_capacity(64 * 1024, file.take((len - from).min(limit)));
        if start > 0 {
            let skip = input.skip_until(b'\n')? as u64;
            start = start - 1 + skip;
        }
        let mut result = Self::read(input, start, if tail { None } else { Some(budget) })?;
        if tail {
            result.trim(budget);
        }
        Ok(result)
    }

    // Only whole verified metadata rows (one LF in the compact stream)
    // are free. Keep the original coverage loss for every omitted real byte.
    fn trim(&mut self, budget: u64) {
        if self.end - self.start <= budget {
            return;
        }
        let mut keep = self.bytes.len();
        let mut remaining = budget;
        for line in self.bytes.split_inclusive(|b| *b == b'\n').rev() {
            let before = keep - line.len();
            let len = self.position(keep) - self.position(before);
            if !(line == b"\n" && len > MAX_LINE_BYTES as u64) {
                if len > remaining {
                    break;
                }
                remaining -= len;
            }
            keep = before;
        }
        if keep != 0 {
            self.start = self.position(keep);
            self.bytes.drain(..keep);
            self.offsets.retain_mut(|(at, _)| {
                if *at <= keep {
                    return false;
                }
                *at -= keep;
                true
            });
        }
    }

    pub(super) fn append(reader: impl Read, pending: Vec<u8>, base: u64) -> io::Result<Self> {
        Self::read(BufReader::with_capacity(64 * 1024, pending.as_slice().chain(reader)), base, None)
    }

    fn read(mut reader: impl BufRead, start: u64, mut head: Option<u64>) -> io::Result<Self> {
        let mut out = Self::plain(Vec::new(), start);
        while head != Some(0) {
            let before = out.bytes.len();
            let n = (&mut reader).take(HEADER_BYTES as u64).read_until(b'\n', &mut out.bytes)?;
            if n == 0 {
                break;
            }
            let mut len = n as u64;
            let mut metadata = false;
            if n == HEADER_BYTES && out.bytes.last() != Some(&b'\n') {
                let prefix = &out.bytes[before..];
                let candidate = is_world_state_header(prefix);
                let mut probe = Probe::default();
                if candidate {
                    probe.feed(prefix);
                } else {
                    len += (&mut reader).take((MAX_LINE_BYTES + 2 - n) as u64).read_until(b'\n', &mut out.bytes)?
                        as u64;
                }
                if candidate || (len >= (MAX_LINE_BYTES + 2) as u64 && out.bytes.last() != Some(&b'\n')) {
                    let mut complete = false;
                    loop {
                        let block = reader.fill_buf()?;
                        if block.is_empty() {
                            break;
                        }
                        let take = block.iter().position(|b| *b == b'\n').map_or(block.len(), |i| i + 1);
                        complete = block[take - 1] == b'\n';
                        if candidate {
                            probe.feed(&block[..take]);
                        }
                        len += take as u64;
                        reader.consume(take);
                        if complete {
                            break;
                        }
                    }
                    out.bytes.truncate(before);
                    if !complete && candidate {
                        // Uncommitted: replay from the preceding LF on the next
                        // poll, with no payload carried over between polls.
                        out.end += len;
                        break;
                    }
                    metadata = candidate && probe.is_known();
                    if !metadata {
                        out.bytes.push(0xff);
                    }
                    out.bytes.push(b'\n');
                    out.offsets.push((out.bytes.len(), out.end + len));
                }
            }
            if let Some(left) = &mut head {
                if !metadata || len <= MAX_LINE_BYTES as u64 {
                    if len > *left {
                        out.bytes.truncate(before);
                        break;
                    }
                    *left -= len;
                }
            }
            out.end += len;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fix5_world_state_header_needs_an_outer_type_and_an_intact_record() {
        let prefix = br#"{"timestamp":"t","type":"world_state","payload":{"nested":{"type":"event_msg"},"v":[true,null,1,-0.5e4],"x":""#;
        let mut line = prefix.to_vec();
        line.extend_from_slice("日本語\\\"}\\\\\\n\\u3082".repeat(100).as_bytes());
        line.extend_from_slice(b"\"}}\r\n");
        assert!(is_world_state_header(&line));
        for size in [1, 7, HEADER_BYTES, 1024] {
            let mut probe = Probe::default();
            for block in line.chunks(size) {
                probe.feed(block);
            }
            assert!(probe.is_known());
        }
        for end in [b"\"}".as_slice(), b"\"},\"type\":\"event_msg\"}", b"\"},bad}", b"\xff\"}}", b"\"}}junk"] {
            let mut probe = Probe::default();
            probe.feed(&line[..line.len() - 5]);
            probe.feed(end);
            assert!(!probe.is_known());
        }
        for (suffix, valid) in [
            (br#"\ud800\udc00"}}"#.as_slice(), true),
            (br#"\ud800"}}"#, false),
            (br#"\udc00"}}"#, false),
            (br#"\ud800\u0061"}}"#, false),
        ] {
            let mut probe = Probe::default();
            probe.feed(prefix);
            probe.feed(suffix);
            assert_eq!(probe.is_known(), valid);
        }
        for other in [
            r#"{"payload":{"type":"world_state"}}"#,
            r#"{"type":"event_msg","payload":{"type":"world_state"}}"#,
            r#"{"hint":"\"type\":\"world_state\""}"#,
            r#"{"type":"world_state_2"}"#,
            r#"X{"type":"world_state"}"#,
        ] {
            assert!(!is_world_state_header(other.as_bytes()));
        }
    }

    #[test]
    fn fix5_world_state_trim_exempts_only_verified_metadata() {
        let mut input = b"before\n{\"type\":\"world_state\",\"meta\":\"".to_vec();
        input.resize(1_300_000, b'y');
        input.extend_from_slice(b"\"}\nafter\n");
        for (budget, expected) in [(13, 0), (6, 7)] {
            let mut window = Window::append(&input[11..], input[..11].to_vec(), 0).unwrap();
            window.trim(budget);
            assert_eq!(window.start, expected);
            let (last, text) = window.lines().last().unwrap();
            assert_eq!(text, b"after\n");
            assert_eq!(last.start, input.len() as u64 - 6);
        }
        input[17] = b'X';
        let mut window = Window::append(&input[..], Vec::new(), 0).unwrap();
        assert_eq!(window.parsed().skipped, 1);
        window.trim(13);
        assert_eq!(window.start, input.len() as u64 - 6);
    }

    #[test]
    fn fix5_world_state_preserves_physical_offsets_without_retaining_payloads() {
        let mut input = b"{}\n{\"type\":\"world_state\",\"payload\":\"".to_vec();
        input.resize(1_300_000, b'a');
        input.extend_from_slice(b"\"}\n{}\n");
        let window = Window::append(&input[..], Vec::new(), 41).unwrap();
        assert_eq!(window.bytes.len(), 7);
        assert!(window.bytes.capacity() < 8192);
        let parsed = window.parsed();
        assert_eq!(parsed.skipped, 0);
        assert_eq!(parsed.records[0].1.end, 44);
        assert_eq!(parsed.records[1].1.start, 41 + input.len() as u64 - 3);
        assert_eq!(parsed.committed_end, 41 + input.len() as u64);
    }
}
