//! Bounded Claude image projection. Only JSON metadata survives a scan slice.
//! The decoder receives the original byte range only when a viewer asks for it.
use super::archive_projection::bounded_value;
use super::archive_scan::{Span, STRUCTURED_BYTES};
use serde::Deserialize;
use serde_json::Value;

pub(super) const MAX_IMAGE_LINE: u64 = 56 * 1024 * 1024; // four 10 MiB files in base64 plus metadata
pub(super) const MAX_ENCODED: usize = (10usize * 1024 * 1024).div_ceil(3) * 4;
const MAX_FIELDS: usize = 16;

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
    json: Vec<u8>,
    at: u64,
    quoted: bool,
    escaped: bool,
    key_start: usize,
    data_key: bool,
    data_value: bool,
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
    /// False abandons the image path. Ordinary projection and exceptional
    /// records keep their own admission and filtering rules.
    pub fn feed(&mut self, mut bytes: &[u8]) -> bool {
        if self.at + bytes.len() as u64 > MAX_IMAGE_LINE {
            return false;
        }
        while !bytes.is_empty() {
            if let Some(start) = self.skipping {
                // Claude writes unescaped RFC 4648 data. Do not repair JSON
                // escapes or control bytes into a valid record.
                let len = bytes
                    .iter()
                    .position(|&b| b == b'"' || b == b'\\' || b < 32)
                    .unwrap_or(bytes.len());
                self.at += len as u64;
                bytes = &bytes[len..];
                if bytes.is_empty() {
                    break;
                }
                if bytes[0] != b'"' {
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
                } else if b == b'"' {
                    self.quoted = false;
                    self.data_key = &self.json[self.key_start..] == br#""data""#;
                }
            } else if !b.is_ascii_whitespace() {
                if b == b'"' {
                    self.quoted = true;
                    self.key_start = self.json.len() - 1;
                    if self.data_value {
                        if self.omitted.len() >= MAX_FIELDS {
                            return false;
                        }
                        self.skipping = Some(self.at);
                    }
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

#[cfg(test)]
mod tests {
    use super::*;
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
