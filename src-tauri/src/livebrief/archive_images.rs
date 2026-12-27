//! Bounded image projection. Only JSON metadata survives a scan slice.
//! The decoder receives the original byte range only when a viewer asks for it.
use super::archive_projection::bounded_value;
use super::archive_scan::{Span, STRUCTURED_BYTES};
use serde::Deserialize;
use serde_json::Value;

pub(super) const MAX_IMAGE_LINE: u64 = 56 * 1024 * 1024; // four 10 MiB files in base64 plus metadata
pub(super) const MAX_ENCODED: usize = (10usize * 1024 * 1024).div_ceil(3) * 4;
pub(super) const MAX_FIELDS: usize = 16;

pub(super) struct Picture {
    pub slot: u32,
    pub index: usize,
    pub mime: String,
    pub data: Span,
}

pub(super) struct Compact {
    pub value: Value,
    pub pictures: Vec<Picture>,
}

#[derive(Default)]
pub(super) struct Line {
    codex: bool,
    json: Vec<u8>,
    at: u64,
    quoted: bool,
    escaped: bool,
    key_start: usize,
    data_key: bool,
    data_value: bool,
    codex_url: bool,
    codex_images: bool,
    skipping: Option<u64>,
    omitted: Vec<(usize, Span)>,
}

// Borrow the exact placeholders from our own buffer. A similarly named key,
// literal "#" in another field, or an overwritten duplicate must never select
// bytes outside a top-level message.content[i].source.data string.
#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    message: Message<'a>,
}
#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    content: Vec<Block<'a>>,
}
#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow)]
    source: Option<Source<'a>>,
}
#[derive(Deserialize)]
struct Source<'a> {
    #[serde(borrow)]
    data: Option<&'a str>,
}

impl Line {
    pub fn codex() -> Self {
        Self { codex: true, ..Self::default() }
    }

    /// False abandons the image path. Ordinary projection and exceptional
    /// records keep their own admission and filtering rules.
    pub fn feed(&mut self, mut bytes: &[u8]) -> bool {
        if !self.codex && self.at + bytes.len() as u64 > MAX_IMAGE_LINE {
            return false;
        }
        while !bytes.is_empty() {
            if let Some(start) = self.skipping {
                // Claude writes unescaped RFC 4648 data. Do not repair JSON
                // escapes or control bytes into a valid record.
                let len = bytes
                    .iter()
                    .position(|&b| b == b'"' || b == b'\\' || b < 32 || (self.codex && !b.is_ascii()))
                    .unwrap_or(bytes.len());
                self.at += len as u64;
                bytes = &bytes[len..];
                if bytes.is_empty() {
                    break;
                }
                if bytes[0] != b'"' || (self.codex && self.at == start) {
                    return false;
                }
                self.omitted.push((
                    self.json.len(),
                    Span {
                        start,
                        end: self.at,
                    },
                ));
                self.json.push(b'#');
                self.skipping = None;
            }
            let b = bytes[0];
            bytes = &bytes[1..];
            self.at += 1;
            if self.json.len() >= STRUCTURED_BYTES {
                return false;
            }
            self.json.push(b);
            if self.quoted {
                if self.escaped {
                    self.escaped = false;
                } else if b == b'\\' {
                    self.escaped = true;
                } else if self.codex_url && b == b',' {
                    self.codex_url = false;
                    let header = &self.json[self.key_start + 1..];
                    if header.starts_with(b"data:image/") && header.ends_with(b";base64,") {
                        if self.omitted.len() >= 4096 { return false; }
                        self.skipping = Some(self.at);
                    }
                } else if b == b'"' {
                    self.quoted = false;
                    let key = &self.json[self.key_start..];
                    self.data_key = if self.codex { key == br#""image_url""# || key == br#""images""# }
                        else { key == br#""data""# };
                }
            } else if !b.is_ascii_whitespace() {
                if b == b'"' {
                    self.quoted = true;
                    self.key_start = self.json.len() - 1;
                    self.codex_url = self.codex && (self.data_value || self.codex_images);
                    if self.data_value && !self.codex {
                        if self.omitted.len() >= MAX_FIELDS {
                            return false;
                        }
                        self.skipping = Some(self.at);
                    }
                }
                if b != b'"' && b != b',' {
                    self.codex_images = self.codex && self.data_value && b == b'[';
                }
                self.data_value = b == b':' && self.data_key;
                self.data_key = false;
            }
        }
        true
    }

    pub fn finish(self) -> Option<Compact> {
        if self.omitted.is_empty() || self.quoted {
            return None;
        }
        let value = bounded_value(&self.json).ok()?;
        if self.codex {
            // No image references are exposed. Even over the viewer limits,
            // retain the bounded message and the original input_image slots.
            let payload = &value["payload"];
            if value["isSidechain"] == true { return None; }
            let omitted = |v: &Value| v.as_str()
                .is_some_and(|url| url.starts_with("data:image/") && url.ends_with(";base64,#"));
            let images = if value["type"] == "response_item" && payload["type"] == "message" && payload["role"] == "user" {
                payload["content"].as_array()?.iter()
                    .filter(|part| part["type"] == "input_image" && omitted(&part["image_url"])).count()
            } else if value["type"] == "event_msg" && payload["type"] == "user_message" {
                payload["images"].as_array()?.iter().filter(|url| omitted(url)).count()
            } else { return None; };
            return (images == self.omitted.len()).then(|| Compact { value, pictures: Vec::new() });
        }
        if value["type"] != "user" || value["isMeta"] == true || value["isSidechain"] == true {
            return None;
        }
        let envelope: Envelope<'_> = serde_json::from_slice(&self.json).ok()?;
        let blocks = value["message"]["content"].as_array()?;
        let mut omitted = self.omitted.into_iter();
        let mut pictures = Vec::new();
        let mut saw_image = false;
        for (index, block) in envelope.message.content.iter().enumerate() {
            let Some(data) = block.source.as_ref().and_then(|s| s.data) else {
                continue;
            };
            let (offset, span) = omitted.next()?;
            if data.as_ptr() != self.json[offset..].as_ptr() {
                return None;
            }
            let item = blocks.get(index)?;
            if item["type"] == "document" {
                continue;
            }
            if item["type"] != "image" {
                return None;
            }
            saw_image = true;
            let source = &item["source"];
            let mime = source["media_type"].as_str().unwrap_or_default();
            if source["type"] == "base64"
                && matches!(
                    mime,
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                )
                && (1..=MAX_ENCODED as u64).contains(&(span.end - span.start))
            {
                pictures.push(Picture {
                    slot: index as u32 + 1,
                    index: blocks[..index].iter().filter(|b| b["type"] == "image").count(),
                    mime: mime.into(),
                    data: span,
                });
            }
        }
        if !saw_image || omitted.next().is_some() {
            return None;
        }
        Some(Compact { value, pictures })
    }
}

pub(super) fn compact(bytes: &[u8]) -> Option<Compact> {
    let mut line = Line::default();
    if !line.feed(bytes) {
        return None;
    }
    line.finish()
}

// A send cannot wait for the next refresh. Charge only verified image data
// to the extra scan allowance, keeping the real byte ranges for its fence.
pub(super) fn codex_send_tail(
    mut input: impl std::io::Read, pending: &[u8], range: super::ByteRange, mut budget: usize,
) -> Option<(Vec<(String, super::ByteRange)>, Vec<u8>)> {
    let mut records = Vec::new();
    let mut line = Line::codex();
    let mut start = range.start;
    let mut at = start.checked_add(pending.len() as u64)?;
    if at > range.end || !line.feed(pending) { return None; }
    budget += line.json.len();
    let mut block = vec![0; super::archive_scan::BLOCK];
    while at < range.end {
        let n = (range.end - at).min(block.len() as u64) as usize;
        input.read_exact(&mut block[..n]).ok()?;
        for part in block[..n].split_inclusive(|&b| b == b'\n') {
            at += part.len() as u64;
            if !line.feed(part) || line.json.len() > budget { return None; }
            if !part.ends_with(b"\n") { continue; }
            budget -= line.json.len();
            let done = std::mem::replace(&mut line, Line::codex());
            let text = if done.omitted.is_empty() {
                let mut bytes = done.json;
                bytes.pop();
                if bytes.last() == Some(&b'\r') { bytes.pop(); }
                String::from_utf8(bytes).ok()?
            } else {
                done.finish()?.value.to_string()
            };
            if !text.is_empty() { records.push((text, super::ByteRange { start, end: at })); }
            start = at;
        }
    }
    // A partial image must be replayed from its original start after LF.
    (line.skipping.is_none() && line.omitted.is_empty()).then_some((records, line.json))
}

// The Codex window keeps only an offset for a discarded line. Read that
// span in blocks and keep the two journal digests over the original bytes.
pub(super) struct CodexRow {
    pub range: super::ByteRange,
    pub text: String,
    raw: sha2::Sha256,
    source: sha2::Sha256,
}

impl CodexRow {
    pub fn restore_hashes(&self, event: &mut super::JournalEvent) {
        use sha2::Digest;
        let mut hash = self.source.clone();
        let id = &event.envelope.event_id;
        hash.update((id.len() as u64).to_be_bytes());
        hash.update(id.as_bytes());
        event.source_hash = format!("{:x}", hash.finalize());
        event.raw_hash = self.raw.clone().finalize().into();
    }
}

pub(super) fn read_codex_row(
    file: &mut (impl std::io::Read + std::io::Seek), range: super::ByteRange,
) -> std::io::Result<Option<CodexRow>> {
    use sha2::{Digest, Sha256};
    use std::io::SeekFrom;
    file.seek(SeekFrom::Start(range.end - 2))?;
    let mut ending = [0; 2];
    file.read_exact(&mut ending)?;
    let complete = ending[1] == b'\n';
    let mut left = range.end - range.start - u64::from(complete) - u64::from(ending == *b"\r\n");
    let mut source = Sha256::new();
    source.update(b"history-source-hash-v1\0");
    source.update(left.to_be_bytes());
    let mut raw = Sha256::new();
    let mut line = Line::codex();
    file.seek(SeekFrom::Start(range.start))?;
    let mut buf = vec![0; super::archive_scan::BLOCK];
    while left > 0 {
        let n = left.min(buf.len() as u64) as usize;
        let block = &mut buf[..n];
        file.read_exact(block)?;
        if !line.feed(block) { return Ok(None); }
        raw.update(&*block);
        source.update(&*block);
        left -= n as u64;
    }
    let text = if complete {
        let Some(record) = line.finish() else { return Ok(None); };
        record.value.to_string()
    } else if line.skipping.is_some() || !line.omitted.is_empty() {
        // An empty string defers this span until the writer commits the LF.
        String::new()
    } else {
        return Ok(None);
    };
    Ok(Some(CodexRow { range, text, raw, source }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_image_scan_retains_bounded_metadata_across_viewer_limits() {
        let mut line = Line::codex();
        for b in br#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,"# {
            assert!(line.feed(&[*b]));
        }
        let block = vec![b'A'; 64 * 1024];
        for _ in 0..=MAX_IMAGE_LINE / block.len() as u64 {
            assert!(line.feed(&block));
            assert!(line.json.len() < 1024);
        }
        assert!(line.feed(br#""},{"type":"input_text","text":"look"}]}}"#));
        let record = line.finish().unwrap();
        assert!(record.pictures.is_empty());
        assert_eq!(record.value["payload"]["content"][1]["text"], "look");
    }

    #[test]
    fn codex_send_tail_preserves_ranges_and_only_omits_inline_images() {
        let data = format!("data:image/png;base64,{}", "A".repeat(STRUCTURED_BYTES + 8));
        let line = serde_json::json!({"type":"event_msg","payload":{"type":"user_message",
            "message":"[Image #1] [Image #2] look","images":[data, "data:image/jpeg;base64,AAAA"]}});
        let raw = format!("{line}\r\n{{}}\npartial");
        let range = super::super::ByteRange { start: 10, end: 10 + raw.len() as u64 };
        let (head, tail) = raw.as_bytes().split_at(80_000);
        let (rows, pending) = codex_send_tail(tail, head, range, 512).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].0.len() < 512 && rows[0].0.contains("look"));
        assert_eq!(rows[0].1.start, range.start);
        assert_eq!(rows[0].1.end, range.end - 10);
        assert_eq!(rows[1].1.start, rows[0].1.end);
        assert_eq!(rows[1].1.end, range.end - 7);
        assert_eq!(pending.as_slice(), b"partial");
        for other in [
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":data}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","role":"assistant",
                "content":[{"type":"input_image","image_url":data}]}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user",
                "content":[{"type":"input_image","image_url":"x".repeat(1024)}]}}),
        ] {
            let text = format!("{other}\n");
            let range = super::super::ByteRange { start: 0, end: text.len() as u64 };
            assert!(codex_send_tail(text.as_bytes(), &[], range, 512).is_none());
        }
    }

    #[test]
    fn image_scan_resumes_inside_a_key_quote_or_payload() {
        let raw = br#"{"type":"user","message":{"content":[{"type":"text","text":"say \"data\":\"hello\""},{"source":{"data" : "AAA=","type":"base64","media_type":"image/gif"},"type":"image"}]}}"#;
        for width in 1..raw.len() {
            let mut line = Line::default();
            for chunk in raw.chunks(width) {
                assert!(line.feed(chunk));
            }
            let compact = line.finish().unwrap();
            let span = compact.pictures[0].data;
            assert_eq!(&raw[span.start as usize..span.end as usize], b"AAA=");
            assert_eq!(compact.pictures[0].slot, 2);
            assert_eq!(
                compact.value["message"]["content"][0]["text"],
                r#"say "data":"hello""#
            );
        }
    }

    #[test]
    fn image_scan_does_not_substitute_other_data_or_hidden_content() {
        for raw in [
            r##"{"type":"user","data":"outside","message":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","d\u0061ta":"#"}}]}}"##,
            r#"{"type":"user","message":{"content":[{"type":"text","data":"secret"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"document","source":{"data":"AA=="}}]}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":[{"type":"image","source":{"data":"AAA="}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"image","source":{"data":"AAA=","data":"BBB="}}]}}"#,
        ] {
            assert!(compact(raw.as_bytes()).is_none());
        }
    }
}
