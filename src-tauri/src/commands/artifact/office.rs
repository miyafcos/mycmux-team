//! Office document conversion: docx/xlsx/pptx to preview HTML, and the Word
//! editor round trip back from HTML into `word/document.xml`.
//!
//! The preview is lossy. Saving compares it with the editor's HTML and
//! patches only changed blocks in the original document.

mod word_save;

use kuchikiki::{NodeData, NodeRef};
use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

use super::local_path::{decode_local_file_target, is_local_file_target};
use super::{element_name, ensure_artifact_file_within_read_limit, escape_html, text_content};
fn office_kind_label(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("doc") | Some("docx") | Some("docm") | Some("dot") | Some("dotx") | Some("dotm") => {
            "Word"
        }
        Some("xls") | Some("xlsx") | Some("xlsm") | Some("xlsb") | Some("xlt") | Some("xltx")
        | Some("xltm") => "Excel",
        Some("ppt") | Some("pptx") | Some("pptm") | Some("pot") | Some("potx") | Some("potm")
        | Some("pps") | Some("ppsx") | Some("ppsm") => "PowerPoint",
        _ => "Office",
    }
}

fn xml_local_name(name: &[u8]) -> &[u8] {
    name.iter()
        .position(|byte| *byte == b':')
        .map(|index| &name[index + 1..])
        .unwrap_or(name)
}

// quick-xml splits references out of text. Join the whole OOXML text element
// before formatting it, so a run of numeric references stays a single run.
fn append_xml_text(reader: &mut Reader<&[u8]>, value: &mut String) {
    loop {
        match reader.read_event() {
            Ok(Event::Text(text)) => value.push_str(&text.decode().unwrap_or_default()),
            Ok(Event::CData(text)) => value.push_str(&text.decode().unwrap_or_default()),
            Ok(Event::GeneralRef(reference)) => {
                if let Ok(Some(ch)) = reference.resolve_char_ref() {
                    value.push(ch);
                } else {
                    let name = String::from_utf8_lossy(reference.as_ref());
                    if let Some(text) = quick_xml::escape::resolve_xml_entity(&name) {
                        value.push_str(text);
                    } else {
                        // Never expand a document-defined entity or silently drop it.
                        value.push('&');
                        value.push_str(&name);
                        value.push(';');
                    }
                }
            }
            Ok(Event::End(_) | Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
}

fn xml_attr_value(element: &quick_xml::events::BytesStart<'_>, key: &[u8]) -> Option<String> {
    element.attributes().flatten().find_map(|attribute| {
        if xml_local_name(attribute.key.as_ref()) == key {
            Some(
                attribute
                    .decode_and_unescape_value(element.decoder())
                    .map(|value| value.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(&attribute.value).into_owned()),
            )
        } else {
            None
        }
    })
}

#[derive(Clone, Debug, Default)]
struct DocxRunFormat {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    font_family: Option<String>,
    font_size_half_points: Option<u32>,
    color: Option<String>,
    highlight: Option<String>,
    vertical_align: Option<String>,
    equation: bool,
}

impl DocxRunFormat {
    fn has_properties(&self) -> bool {
        self.bold
            || self.italic
            || self.underline
            || self.strike
            || self.font_family.is_some()
            || self.font_size_half_points.is_some()
            || self.color.is_some()
            || self.highlight.is_some()
            || self.vertical_align.is_some()
            || self.equation
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
struct DocxParagraphFormat {
    style_id: Option<String>,
    alignment: Option<String>,
    indent_twips: Option<u32>,
}

impl DocxParagraphFormat {
    fn has_properties(&self) -> bool {
        self.style_id.is_some() || self.alignment.is_some() || self.indent_twips.is_some()
    }
}

fn xml_enabled(element: &quick_xml::events::BytesStart<'_>) -> bool {
    !matches!(
        xml_attr_value(element, b"val")
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "0" | "false" | "off"
    )
}

fn xml_first_attr_value(
    element: &quick_xml::events::BytesStart<'_>,
    keys: &[&[u8]],
) -> Option<String> {
    keys.iter().find_map(|key| xml_attr_value(element, key))
}

fn normalize_alignment(value: &str) -> Option<String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "left" | "start" => Some("left".to_string()),
        "center" | "centre" => Some("center".to_string()),
        "right" | "end" => Some("right".to_string()),
        _ => None,
    }
}

fn normalize_word_hex_color(value: &str) -> Option<String> {
    let trimmed = value.trim().trim_start_matches('#');
    if trimmed.eq_ignore_ascii_case("auto") {
        return None;
    }
    if trimmed.len() == 6 && trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
        Some(trimmed.to_ascii_uppercase())
    } else {
        None
    }
}

fn word_highlight_to_css(value: &str) -> Option<String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "yellow" => Some("#fff2cc".to_string()),
        "green" => Some("#d9ead3".to_string()),
        "cyan" => Some("#d9eaf7".to_string()),
        "magenta" => Some("#eadcf8".to_string()),
        "blue" => Some("#cfe2f3".to_string()),
        "red" => Some("#f4cccc".to_string()),
        "darkyellow" => Some("#f1c232".to_string()),
        "darkgreen" => Some("#6aa84f".to_string()),
        "darkcyan" => Some("#45818e".to_string()),
        "darkmagenta" => Some("#674ea7".to_string()),
        "darkblue" => Some("#3d85c6".to_string()),
        "darkred" => Some("#cc0000".to_string()),
        "black" => Some("#000000".to_string()),
        "darkgray" => Some("#666666".to_string()),
        "lightgray" => Some("#d9d9d9".to_string()),
        _ => None,
    }
}

fn css_color_to_word_hex(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if let Some(hex) = normalize_word_hex_color(trimmed) {
        return Some(hex);
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "black" => Some("000000".to_string()),
        "white" => Some("FFFFFF".to_string()),
        "red" => Some("FF0000".to_string()),
        "green" => Some("008000".to_string()),
        "blue" => Some("0000FF".to_string()),
        "yellow" => Some("FFFF00".to_string()),
        _ => None,
    }
}

fn css_background_to_word_highlight(value: &str) -> Option<String> {
    let normalized = value.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "yellow" | "#ffff00" | "#fff2cc" => Some("yellow".to_string()),
        "green" | "#00ff00" | "#d9ead3" => Some("green".to_string()),
        "cyan" | "#00ffff" | "#d9eaf7" => Some("cyan".to_string()),
        "magenta" | "#ff00ff" | "#eadcf8" => Some("magenta".to_string()),
        "red" | "#ff0000" | "#f4cccc" => Some("red".to_string()),
        "blue" | "#0000ff" | "#cfe2f3" => Some("blue".to_string()),
        _ => None,
    }
}

fn run_font_family_from_xml(element: &quick_xml::events::BytesStart<'_>) -> Option<String> {
    xml_first_attr_value(
        element,
        &[
            b"ascii".as_ref(),
            b"hAnsi".as_ref(),
            b"eastAsia".as_ref(),
            b"cs".as_ref(),
        ],
    )
    .and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn push_style_declaration(style: &mut String, name: &str, value: &str) {
    if !style.is_empty() {
        style.push(' ');
    }
    style.push_str(name);
    style.push(':');
    style.push_str(value);
    style.push(';');
}

fn docx_half_points_to_pt(value: u32) -> String {
    if value.is_multiple_of(2) {
        (value / 2).to_string()
    } else {
        format!("{:.1}", value as f32 / 2.0)
    }
}

fn docx_run_format_html_open_close(format: &DocxRunFormat) -> (String, String) {
    let mut open = String::new();
    let mut close = String::new();
    let mut span_style = String::new();
    if let Some(font_family) = format.font_family.as_deref() {
        push_style_declaration(
            &mut span_style,
            "font-family",
            &format!("'{}'", escape_html(font_family)),
        );
    }
    if let Some(size) = format.font_size_half_points {
        push_style_declaration(
            &mut span_style,
            "font-size",
            &format!("{}pt", docx_half_points_to_pt(size)),
        );
    }
    if let Some(color) = format.color.as_deref() {
        push_style_declaration(&mut span_style, "color", &format!("#{color}"));
    }
    if let Some(highlight) = format.highlight.as_deref().and_then(word_highlight_to_css) {
        push_style_declaration(&mut span_style, "background-color", &highlight);
    }
    if let Some(vertical_align) = format.vertical_align.as_deref() {
        let css_value = match vertical_align {
            "superscript" => Some("super"),
            "subscript" => Some("sub"),
            _ => None,
        };
        if let Some(css_value) = css_value {
            push_style_declaration(&mut span_style, "vertical-align", css_value);
            push_style_declaration(&mut span_style, "font-size", "0.75em");
        }
    }
    if format.underline || format.strike {
        let mut values = Vec::new();
        if format.underline {
            values.push("underline");
        }
        if format.strike {
            values.push("line-through");
        }
        push_style_declaration(&mut span_style, "text-decoration", &values.join(" "));
    }
    if format.equation {
        open.push_str("<span class=\"mycmux-equation\" data-mycmux-equation=\"true\"");
        if !span_style.is_empty() {
            open.push_str(" style=\"");
            open.push_str(&span_style);
            open.push('"');
        }
        open.push('>');
        close.insert_str(0, "</span>");
    } else if !span_style.is_empty() {
        open.push_str("<span style=\"");
        open.push_str(&span_style);
        open.push_str("\">");
        close.insert_str(0, "</span>");
    }
    if format.bold {
        open.push_str("<strong>");
        close.insert_str(0, "</strong>");
    }
    if format.italic {
        open.push_str("<em>");
        close.insert_str(0, "</em>");
    }
    (open, close)
}

fn docx_paragraph_tag(format: &DocxParagraphFormat) -> &'static str {
    match format.style_id.as_deref() {
        Some("Heading1") | Some("heading 1") => "h1",
        Some("Heading2") | Some("heading 2") => "h2",
        Some("Heading3") | Some("heading 3") => "h3",
        _ => "p",
    }
}

fn docx_paragraph_style(format: &DocxParagraphFormat) -> String {
    let mut style = String::new();
    if let Some(alignment) = format.alignment.as_deref() {
        push_style_declaration(&mut style, "text-align", alignment);
    }
    if let Some(indent) = format.indent_twips {
        let inches = indent as f32 / 1440.0;
        push_style_declaration(&mut style, "margin-left", &format!("{inches:.2}in"));
    }
    style
}

fn push_docx_style(html: &mut String, format: &DocxParagraphFormat) {
    let style = docx_paragraph_style(format);
    if !style.is_empty() {
        html.push_str(&format!(" style=\"{style}\""));
    }
}

fn office_read_error(error: String) -> String {
    crate::diag_warn!("artifact", "Office read: {error}");
    "資料の内容を読み取れなかった。上の「既定のアプリで開く」を押す。".to_string()
}

fn open_office_archive(path: &Path) -> Result<ZipArchive<File>, String> {
    ensure_artifact_file_within_read_limit(path, "preview")?;
    let file = File::open(path).map_err(|error| format!("Failed to open Office file: {error}"))?;
    ZipArchive::new(file).map_err(|error| format!("Failed to read Office archive: {error}"))
}

fn read_archive_text_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    entry_name: &str,
) -> Result<String, String> {
    let mut entry = archive
        .by_name(entry_name)
        .map_err(|error| format!("Office entry not found: {error}"))?;
    let mut contents = String::new();
    entry
        .read_to_string(&mut contents)
        .map_err(|error| format!("Failed to read Office XML: {error}"))?;
    Ok(contents)
}

fn archive_entry_names<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    prefix: &str,
    suffix: &str,
) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| format!("Failed to inspect Office archive: {error}"))?;
        let name = entry.name();
        if name.starts_with(prefix) && name.ends_with(suffix) {
            names.push(name.to_string());
        }
    }
    names.sort();
    Ok(names)
}

#[cfg(test)]
pub(super) fn read_zip_text_entry(path: &Path, entry_name: &str) -> Result<String, String> {
    open_office_archive(path)
        .and_then(|mut archive| read_archive_text_entry(&mut archive, entry_name))
        .map_err(office_read_error)
}

// --- Pictures ----------------------------------------------------------
//
// The two preview routes render the same HTML in different places: the Word
// editor hands it to an iframe through `srcDoc`, while the xlsx/pptx preview is
// written to a `.office.preview.html` beside the document and loaded over the
// asset protocol. A relative path or a custom scheme resolves in at most one of
// them, so every picture is inlined as a `data:` URI, which resolves in both.

/// Cap for one picture. base64 inflates the bytes by 4/3 and the preview HTML
/// is handed to the webview as a single string, so one oversized photo would
/// stall the pane instead of showing a document.
const MAX_PREVIEW_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// Cap for one document. A picture-heavy deck can hold dozens of photos;
/// past this point the rest are shown as placeholders rather than letting the
/// HTML grow without bound.
const MAX_PREVIEW_IMAGE_TOTAL_BYTES: usize = 24 * 1024 * 1024;

/// English Metric Units per CSS pixel: 914400 EMU per inch at 96 dpi.
const EMU_PER_PIXEL: f64 = 9525.0;

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding (RFC 4648 section 4). Spelled out here because
/// the preview is the only caller in this crate that needs an encoder, and a
/// new dependency for twenty lines of arithmetic is not worth its cost.
fn base64_encode(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0] as u32;
        let second = *chunk.get(1).unwrap_or(&0) as u32;
        let third = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (first << 16) | (second << 8) | third;
        encoded.push(BASE64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        encoded.push(BASE64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            encoded.push(BASE64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            encoded.push('=');
        }
        if chunk.len() > 2 {
            encoded.push(BASE64_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            encoded.push('=');
        }
    }
    encoded
}

/// Only the formats a webview actually paints. EMF, WMF and TIFF are all common
/// inside Word files and none of them render, so they are reported in place
/// instead of being emitted as an `<img>` that shows a broken icon.
fn image_mime_from_name(name: &str) -> Option<&'static str> {
    // The question mark in a Windows verbatim path belongs to the prefix.
    let name = name.strip_prefix(r"\\?\").unwrap_or(name);
    let without_query = name.split(['?', '#']).next().unwrap_or(name);
    if !without_query.contains('.') {
        return None;
    }
    let extension = without_query
        .rsplit('.')
        .next()?
        .trim()
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" | "jpe" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// What the bytes themselves say they are, for the one case where the file
/// being read was named by the document rather than found inside it.
///
/// An external relationship can point anywhere on this machine, so the name is
/// a claim and not a fact: `C:\\Users\\me\\private.png` opens whatever is at
/// that path. Reading it is only defensible while what comes back is a picture,
/// and the extension does not establish that. SVG is text and has no signature,
/// so it is recognised by its first tag instead.
fn image_mime_from_bytes(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if looks_like_svg(bytes) {
        return Some("image/svg+xml");
    }
    None
}

/// The first tag of an SVG, past a byte order mark, whitespace, an XML
/// declaration and a doctype. Only the opening is read: this decides whether to
/// show the file, not whether it is valid.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]);
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    for opening in ["<?xml", "<!doctype", "<!DOCTYPE"] {
        if rest.starts_with(opening) {
            let Some(after) = rest.find('>') else { return false };
            rest = rest[after + 1..].trim_start();
        }
    }
    while rest.starts_with("<!--") {
        let Some(after) = rest.find("-->") else { return false };
        rest = rest[after + 3..].trim_start();
    }
    rest.starts_with("<svg")
}

fn unsupported_format_reason(name: &str) -> String {
    let without_query = name.split(['?', '#']).next().unwrap_or(name);
    match without_query.rsplit('.').next() {
        Some(extension)
            if without_query.contains('.') && !extension.is_empty() && extension.len() <= 8 =>
        {
            format!("未対応の形式 .{}", extension.to_ascii_lowercase())
        }
        _ => "未対応の形式".to_string(),
    }
}

fn human_megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

#[derive(Clone, Debug)]
enum MediaImage {
    /// A value that can go straight into `<img src=...>`.
    Ready(String),
    /// Nothing renderable. The reason is printed where the picture belongs so
    /// that a dropped figure is visible instead of silent.
    Unavailable(String),
}

/// Relationship id (`rId7`) to picture, for one part of the package.
#[derive(Debug, Default)]
struct MediaMap {
    images: HashMap<String, MediaImage>,
}

impl MediaMap {
    /// Used by the XML-only entry points, which only the tests call.
    #[cfg_attr(not(test), allow(dead_code))]
    fn empty() -> Self {
        Self::default()
    }

    fn image_html(&self, rel_id: &str, size: Option<(u32, u32)>) -> String {
        self.image_html_with_alt(rel_id, size, "")
    }

    /// `alt` is the description the author gave the picture, which is what a
    /// reader who cannot see it is left with. It is written out even when it is
    /// empty, because an `<img>` with no `alt` at all is read aloud as its file
    /// name instead of being skipped.
    fn image_html_with_alt(&self, rel_id: &str, size: Option<(u32, u32)>, alt: &str) -> String {
        match self.images.get(rel_id) {
            Some(MediaImage::Ready(src)) => {
                let mut html = String::from("<img src=\"");
                html.push_str(&escape_html(src));
                html.push('"');
                if let Some((width, height)) = size {
                    html.push_str(&format!(" width=\"{width}\" height=\"{height}\""));
                }
                html.push_str(&format!(" alt=\"{}\">", escape_html(alt)));
                html
            }
            Some(MediaImage::Unavailable(reason)) => media_unavailable_html(reason),
            None => media_unavailable_html("参照先が見つかりません"),
        }
    }
}

fn media_unavailable_html(reason: &str) -> String {
    format!(
        "<span class=\"media-missing\">[図 — 表示できません ({})]</span>",
        escape_html(reason)
    )
}

#[derive(Debug)]
struct MediaRelationship {
    target: String,
    external: bool,
}

/// One `<Relationship>` entry of a `.rels` part, whatever it points at.
#[derive(Debug)]
struct PackageRelationship {
    id: String,
    relationship_type: String,
    target: String,
    external: bool,
}

/// Reads the `<Relationship>` entries of a `.rels` part. Pictures are only one
/// of the things a part names: an Excel sheet reaches its pictures through a
/// drawing part, and that is a relationship of its own.
fn parse_package_relationships(xml: &str) -> Vec<PackageRelationship> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut relationships = Vec::new();
    loop {
        let element = match reader.read_event() {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => element,
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        if xml_local_name(element.name().as_ref()) != b"Relationship" {
            continue;
        }
        let (Some(id), Some(target)) = (
            xml_attr_value(&element, b"Id"),
            xml_attr_value(&element, b"Target"),
        ) else {
            continue;
        };
        let external = xml_attr_value(&element, b"TargetMode")
            .is_some_and(|mode| mode.eq_ignore_ascii_case("External"))
            // A target carrying a scheme is external whether or not the writer
            // said so; resolving it inside the package would go looking for a
            // folder called `https:`.
            || target.contains("://");
        relationships.push(PackageRelationship {
            id,
            relationship_type: xml_attr_value(&element, b"Type").unwrap_or_default(),
            target,
            external,
        });
    }
    relationships
}

/// The relationships of a part that point at a picture. The relationship type
/// decides; the file extension is a fallback for writers that spell the type
/// differently.
fn parse_media_relationships(xml: &str) -> Vec<(String, MediaRelationship)> {
    parse_package_relationships(xml)
        .into_iter()
        .filter(|relationship| {
            relationship
                .relationship_type
                .to_ascii_lowercase()
                .ends_with("/image")
                || image_mime_from_name(&relationship.target).is_some()
        })
        .map(|relationship| {
            (
                relationship.id,
                MediaRelationship {
                    target: relationship.target,
                    external: relationship.external,
                },
            )
        })
        .collect()
}

fn part_directory(part_name: &str) -> &str {
    part_name
        .rfind('/')
        .map(|index| &part_name[..index])
        .unwrap_or("")
}

fn part_relationships_name(part_name: &str) -> String {
    match part_name.rfind('/') {
        Some(index) => format!(
            "{}/_rels/{}.rels",
            &part_name[..index],
            &part_name[index + 1..]
        ),
        None => format!("_rels/{part_name}.rels"),
    }
}

/// A relationship target is relative to the part that declares it, so
/// `word/document.xml` + `media/image1.png` is `word/media/image1.png`, and
/// `ppt/slides/slide1.xml` + `../media/image1.png` is `ppt/media/image1.png`.
fn resolve_package_target(part_name: &str, target: &str) -> String {
    let normalized = target.replace('\\', "/");
    let trimmed = normalized.trim();
    if let Some(absolute) = trimmed.strip_prefix('/') {
        return absolute.to_string();
    }
    let mut segments: Vec<&str> = part_directory(part_name)
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    for segment in trimmed.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    segments.join("/")
}

// A note part belongs to its source through a package relationship. Slide
// and notes part numbers need not agree. Never follow an external target.
fn read_note_part<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    source: &str,
    kind: &str,
) -> Option<String> {
    let relationship = read_archive_text_entry(archive, &part_relationships_name(source))
        .ok()
        .and_then(|rels| {
            parse_package_relationships(&rels)
                .into_iter()
                .find(|rel| rel.relationship_type.ends_with(kind))
        });
    let part = match relationship {
        Some(rel) if !rel.external => resolve_package_target(source, &rel.target),
        None if kind == "/footnotes" => "word/footnotes.xml".to_string(),
        _ => return None,
    };
    read_archive_text_entry(archive, &part).ok()
}

fn read_archive_image_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    entry_name: &str,
) -> Result<Vec<u8>, String> {
    let mut entry = archive
        .by_name(entry_name)
        .map_err(|_| "画像データが見つかりません".to_string())?;
    let declared = entry.size();
    if declared > MAX_PREVIEW_IMAGE_BYTES as u64 {
        return Err(format!("画像が大きすぎます {}", human_megabytes(declared)));
    }
    // The declared size is only a header field, so the read itself is capped
    // as well: a doctored archive must not be able to fill memory here.
    let mut bytes = Vec::with_capacity(declared.min(MAX_PREVIEW_IMAGE_BYTES as u64) as usize);
    entry
        .by_ref()
        .take(MAX_PREVIEW_IMAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "画像を読み込めません".to_string())?;
    if bytes.len() > MAX_PREVIEW_IMAGE_BYTES {
        return Err(format!(
            "画像が大きすぎます {}",
            human_megabytes(bytes.len() as u64)
        ));
    }
    Ok(bytes)
}

fn embed_media_bytes(mime: &str, bytes: &[u8], used_bytes: &mut usize) -> MediaImage {
    if bytes.is_empty() {
        return MediaImage::Unavailable("画像データが空です".to_string());
    }
    if used_bytes.saturating_add(bytes.len()) > MAX_PREVIEW_IMAGE_TOTAL_BYTES {
        return MediaImage::Unavailable("画像の合計サイズが上限を超えるため".to_string());
    }
    *used_bytes += bytes.len();
    MediaImage::Ready(format!("data:{mime};base64,{}", base64_encode(bytes)))
}

fn resolve_embedded_media<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    entry_name: &str,
    used_bytes: &mut usize,
) -> MediaImage {
    let Some(mime) = image_mime_from_name(entry_name) else {
        return MediaImage::Unavailable(unsupported_format_reason(entry_name));
    };
    match read_archive_image_entry(archive, entry_name) {
        Ok(bytes) => embed_media_bytes(mime, &bytes, used_bytes),
        Err(reason) => MediaImage::Unavailable(reason),
    }
}

/// `TargetMode="External"` covers two different things. A picture linked from
/// this machine is read and inlined exactly like an embedded one: the preview
/// is not served from that folder, so a relative reference would not resolve.
/// Only what `image_mime_from_name` accepts is read, and only inside the same
/// size caps, so a crafted link cannot pull an arbitrary file into the page.
///
/// Even querying a network share for the image size can authenticate the
/// reader to another machine. Reject such paths before the first file lookup.
///
/// A picture linked from the web is **not** fetched. Loading it would turn
/// opening a document into a request to whoever wrote it, which tells them the
/// file was opened, when, and from which address. Word and Outlook block it for
/// the same reason, and a document that arrived from outside is exactly the
/// case this preview is for. The reader is told where the picture would have
/// come from and can open the file in Word if they want it.
fn resolve_external_media(target: &str, used_bytes: &mut usize) -> MediaImage {
    let trimmed = target.trim();
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        return MediaImage::Unavailable(format!(
            "Web 上の画像は読み込みません ({})",
            external_media_host(trimmed)
        ));
    }
    let Some(path) = local_media_path(trimmed) else {
        return MediaImage::Unavailable("画像のリンク先を開けません".to_string());
    };
    let name = path.to_string_lossy().to_string();
    let Some(mime) = image_mime_from_name(&name) else {
        return MediaImage::Unavailable(unsupported_format_reason(&name));
    };
    let Ok(metadata) = std::fs::metadata(&path) else {
        return MediaImage::Unavailable("リンク先を開けません".to_string());
    };
    if !metadata.is_file() {
        return MediaImage::Unavailable("ファイル以外へのリンクです".to_string());
    }
    if metadata.len() > MAX_PREVIEW_IMAGE_BYTES as u64 {
        return MediaImage::Unavailable(format!(
            "画像が大きすぎます {}",
            human_megabytes(metadata.len())
        ));
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return MediaImage::Unavailable("画像を読み込めません".to_string());
    };
    // The name said it was a picture; the bytes have to agree. Without this a
    // crafted document could have any readable file on this machine opened and
    // laid into the page, as long as it was named with an image extension.
    let Some(actual) = image_mime_from_bytes(&bytes) else {
        return MediaImage::Unavailable("対応する画像形式ではありません".to_string());
    };
    if actual != mime {
        return MediaImage::Unavailable("画像形式と拡張子が一致しません".to_string());
    }
    embed_media_bytes(mime, &bytes, used_bytes)
}

/// Just the host of a web target, for the note that stands in for the picture.
/// The whole URL can be longer than the paragraph it sits in, and the host is
/// the part that answers "who would this have called".
fn external_media_host(target: &str) -> String {
    let after_scheme = target
        .split_once("//")
        .map(|(_, rest)| rest)
        .unwrap_or(target);
    let host = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme)
        .trim();
    let host = host.rsplit('@').next().unwrap_or(host);
    if host.is_empty() {
        return "外部".to_string();
    }
    host.chars().take(64).collect()
}

/// An external picture must name an absolute local file. A relative link
/// would resolve against the process's working directory, not the document.
fn local_media_path(target: &str) -> Option<PathBuf> {
    // A bare OS path can name a different file from the decoded URI spelling.
    if !target.contains("://") {
        let path = Path::new(target);
        return (path.is_absolute() && is_local_file_target(target)).then(|| path.to_path_buf());
    }
    let path = PathBuf::from(decode_local_file_target(target)?);
    path.is_absolute().then_some(path)
}

/// What one document spends on pictures, across all of its parts.
#[derive(Debug, Default)]
struct MediaBudget {
    used_bytes: usize,
    /// Pictures already encoded, keyed by package entry name or external
    /// target. A deck puts the same logo on every slide and a document can
    /// place one picture many times; encoding it once keeps the preview small
    /// and stops the same bytes from being charged over and over, which would
    /// otherwise turn the later slides into placeholders.
    resolved: HashMap<String, MediaImage>,
}

// Compare decoded IDs, including numeric references, without loading pictures
// left in the relationships file after a shape was removed.
fn referenced_media_ids(part_xml: &str) -> HashSet<String> {
    let mut reader = Reader::from_str(part_xml);
    let mut ids = HashSet::new();
    loop {
        let element = match reader.read_event() {
            Ok(Event::Start(element) | Event::Empty(element)) => element,
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        let keys: &[&[u8]] = match xml_local_name(element.name().as_ref()) {
            b"blip" => &[b"embed", b"link"],
            b"imagedata" => &[b"id", b"href"],
            _ => continue,
        };
        if let Some(id) = xml_first_attr_value(&element, keys) {
            ids.insert(id);
        }
    }
    ids
}

/// Resolves the picture relationships one part actually names, up front, so
/// that the XML walk stays a pure function of the XML plus this map. Pictures
/// are resolved in relationship order, which is therefore also the order the
/// document-wide budget is spent in.
fn collect_part_media<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    part_name: &str,
    part_xml: &str,
    budget: &mut MediaBudget,
) -> MediaMap {
    let mut images = HashMap::new();
    let Ok(rels_xml) = read_archive_text_entry(archive, &part_relationships_name(part_name)) else {
        return MediaMap { images };
    };
    let relationships = parse_media_relationships(&rels_xml);
    if relationships.is_empty() {
        return MediaMap { images };
    }
    let referenced = referenced_media_ids(part_xml);
    for (id, relationship) in relationships {
        if !referenced.contains(&id) {
            continue;
        }
        let (key, entry_name) = if relationship.external {
            (format!("external:{}", relationship.target), String::new())
        } else {
            let entry_name = resolve_package_target(part_name, &relationship.target);
            (entry_name.clone(), entry_name)
        };
        let resolved = match budget.resolved.get(&key) {
            Some(image) => image.clone(),
            None => {
                let image = if relationship.external {
                    resolve_external_media(&relationship.target, &mut budget.used_bytes)
                } else {
                    resolve_embedded_media(archive, &entry_name, &mut budget.used_bytes)
                };
                budget.resolved.insert(key, image.clone());
                image
            }
        };
        images.insert(id, resolved);
    }
    MediaMap { images }
}

/// The size the author gave a picture, in EMU: `<wp:extent cx cy>` in Word,
/// `<xdr:ext cx cy>` in an Excel drawing anchor.
fn extent_pixels(element: &quick_xml::events::BytesStart<'_>) -> Option<(u32, u32)> {
    let width = emu_to_pixels(&xml_attr_value(element, b"cx")?)?;
    let height = emu_to_pixels(&xml_attr_value(element, b"cy")?)?;
    Some((width, height))
}

fn emu_to_pixels(value: &str) -> Option<u32> {
    let emu = value.trim().parse::<f64>().ok()?;
    let pixels = (emu / EMU_PER_PIXEL).round();
    // A nonsense extent would tear the page layout apart, and the CSS cap only
    // constrains the width, so an out-of-range value is dropped instead.
    (1.0..=20000.0).contains(&pixels).then_some(pixels as u32)
}

fn apply_docx_paragraph_property(
    element: &quick_xml::events::BytesStart<'_>,
    format: &mut DocxParagraphFormat,
) {
    match xml_local_name(element.name().as_ref()) {
        b"jc" => {
            if let Some(alignment) =
                xml_attr_value(element, b"val").and_then(|value| normalize_alignment(&value))
            {
                format.alignment = Some(alignment);
            }
        }
        b"ind" => {
            if let Some(indent) = xml_attr_value(element, b"left")
                .and_then(|value| value.parse::<u32>().ok())
                .filter(|value| *value > 0)
            {
                format.indent_twips = Some(indent);
            }
        }
        b"pStyle" => {
            if let Some(style_id) = xml_attr_value(element, b"val") {
                format.style_id = Some(style_id);
            }
        }
        _ => {}
    }
}

fn apply_docx_run_property(
    element: &quick_xml::events::BytesStart<'_>,
    format: &mut DocxRunFormat,
) {
    match xml_local_name(element.name().as_ref()) {
        b"b" => format.bold = xml_enabled(element),
        b"i" => format.italic = xml_enabled(element),
        b"u" => {
            format.underline = !matches!(
                xml_attr_value(element, b"val")
                    .unwrap_or_else(|| "single".to_string())
                    .to_ascii_lowercase()
                    .as_str(),
                "none" | "0" | "false" | "off"
            );
        }
        b"strike" | b"dstrike" => format.strike = xml_enabled(element),
        b"rFonts" => {
            if let Some(font_family) = run_font_family_from_xml(element) {
                format.font_family = Some(font_family);
            }
        }
        b"sz" => {
            if let Some(size) = xml_attr_value(element, b"val")
                .and_then(|value| value.parse::<u32>().ok())
                .filter(|value| *value > 0)
            {
                format.font_size_half_points = Some(size);
            }
        }
        b"color" => {
            if let Some(color) =
                xml_attr_value(element, b"val").and_then(|value| normalize_word_hex_color(&value))
            {
                format.color = Some(color);
            }
        }
        b"highlight" => {
            if let Some(highlight) = xml_attr_value(element, b"val") {
                format.highlight = Some(highlight);
            }
        }
        b"vertAlign" => {
            if let Some(value) = xml_attr_value(element, b"val") {
                if matches!(value.as_str(), "superscript" | "subscript") {
                    format.vertical_align = Some(value);
                }
            }
        }
        b"rStyle" => {
            if matches!(
                xml_attr_value(element, b"val").as_deref(),
                Some("MycmuxEquation")
            ) {
                format.equation = true;
            }
        }
        _ => {}
    }
}

// Both HTML and XML normalize literal carriage returns to line feeds.
fn escape_docx_text(text: &str) -> String {
    let escaped = escape_html(text);
    if escaped.contains('\r') {
        escaped.replace('\r', "&#13;")
    } else {
        escaped
    }
}

fn push_html_text(target: &mut String, text: &str, format: &DocxRunFormat) {
    if !text.is_empty() {
        let (open, close) = docx_run_format_html_open_close(format);
        target.push_str(&open);
        target.push_str(&escape_docx_text(text));
        target.push_str(&close);
    }
}

fn flush_docx_paragraph(
    body: &mut String,
    paragraph: &mut String,
    format: &DocxParagraphFormat,
    preserve_empty: bool,
) {
    if !paragraph.is_empty() || preserve_empty {
        let tag = docx_paragraph_tag(format);
        body.push('<');
        body.push_str(tag);
        push_docx_style(body, format);
        body.push('>');
        if paragraph.is_empty() {
            body.push_str("<br>");
        } else {
            body.push_str(paragraph);
        }
        body.push_str("</");
        body.push_str(tag);
        body.push_str(">\n");
    }
    paragraph.clear();
}

/// The XML-only view of the Word preview, which the paragraph, table and
/// formatting tests pin. The preview itself goes through
/// `docx_xml_to_html_with_media` so that pictures resolve against the package.
pub(super) fn docx_xml_to_html(xml: &str) -> String {
    docx_xml_to_html_with_media(xml, &MediaMap::empty(), &mut Vec::new())
}

const DOCX_EMPTY_HTML: &str =
    "<p class=\"office-empty\">この Word 文書には、読み取れる文字がありません。</p>";

fn docx_xml_to_html_with_media(
    xml: &str,
    media: &MediaMap,
    footnote_ids: &mut Vec<String>,
) -> String {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut body = String::new();
    let mut paragraph = String::new();
    let mut paragraph_format = DocxParagraphFormat::default();
    let mut run_format = DocxRunFormat::default();
    // Write the cell as it is read so a nested table stays inside its td.
    let mut table_depth = 0usize;
    let mut in_paragraph_properties = false;
    let mut in_run_properties = false;
    let mut equation_depth = 0usize;
    // Inside a picture, a chart, an OLE preview or a text box. Everything in
    // there is part of the figure, not of the sentence around it. Without this
    // depth the local-name matching would take the `<w:t>` of a text box and
    // the `<a:t>` of a chart label for body text, and the `<w:p>` inside a text
    // box would flush the paragraph holding the drawing, cutting it in half.
    let mut drawing_depth = 0usize;
    let mut drawing_text = String::new();
    let mut drawing_extent: Option<(u32, u32)> = None;
    // `<mc:AlternateContent>` carries one shape twice: a `<w:drawing>` under
    // `<mc:Choice>` and a legacy `<w:pict>` under `<mc:Fallback>`. Reading both
    // would show every such picture and every such text box twice.
    let mut fallback_depth = 0usize;

    loop {
        match reader.read_event() {
            Ok(Event::Start(element) | Event::Empty(element))
                if fallback_depth == 0
                    && drawing_depth == 0
                    && xml_local_name(element.name().as_ref()) == b"footnoteReference" =>
            {
                if let Some(id) = xml_attr_value(&element, b"id") {
                    footnote_ids.push(id);
                    let target = if table_depth > 0 {
                        &mut body
                    } else {
                        &mut paragraph
                    };
                    target.push_str(&format!("<sup>{}</sup>", footnote_ids.len()));
                }
            }
            Ok(Event::Start(element)) => {
                let qname = element.name();
                let name = xml_local_name(qname.as_ref());
                if name == b"Fallback" {
                    fallback_depth += 1;
                    continue;
                }
                if fallback_depth > 0 {
                    continue;
                }
                match name {
                    b"drawing" | b"pict" | b"object" => {
                        drawing_depth += 1;
                        if drawing_depth == 1 {
                            drawing_text.clear();
                            drawing_extent = None;
                        }
                    }
                    b"extent" if drawing_depth > 0 => {
                        if drawing_extent.is_none() {
                            drawing_extent = extent_pixels(&element);
                        }
                    }
                    b"blip" | b"imagedata" if drawing_depth > 0 => {
                        let target = if table_depth > 0 {
                            &mut body
                        } else {
                            &mut paragraph
                        };
                        target.push_str(&docx_media_html(media, &element, name, drawing_extent));
                    }
                    b"p" if drawing_depth > 0 => {
                        if !drawing_text.is_empty() && !drawing_text.ends_with("<br>") {
                            drawing_text.push_str("<br>");
                        }
                    }
                    b"tbl" if drawing_depth == 0 => {
                        flush_docx_paragraph(&mut body, &mut paragraph, &paragraph_format, false);
                        paragraph_format = DocxParagraphFormat::default();
                        body.push_str("<table><tbody>\n");
                        table_depth += 1;
                    }
                    b"p" if table_depth == 0 => {
                        paragraph.clear();
                        paragraph_format = DocxParagraphFormat::default();
                    }
                    b"pPr" if drawing_depth == 0 => {
                        if table_depth > 0 {
                            paragraph_format = DocxParagraphFormat::default();
                        }
                        in_paragraph_properties = true;
                    }
                    b"r" if drawing_depth == 0 => run_format = DocxRunFormat::default(),
                    b"rPr" if drawing_depth == 0 => in_run_properties = true,
                    b"tr" if table_depth > 0 && drawing_depth == 0 => body.push_str("<tr>"),
                    b"tc" if table_depth > 0 && drawing_depth == 0 => {
                        body.push_str("<td>");
                    }
                    b"oMath" | b"oMathPara" if drawing_depth == 0 => {
                        equation_depth += 1;
                        run_format.equation = true;
                    }
                    b"t" | b"delText" => {
                        let mut text = String::new();
                        append_xml_text(&mut reader, &mut text);
                        if drawing_depth > 0 {
                            drawing_text.push_str(&escape_html(&text));
                        } else {
                            let mut format = run_format.clone();
                            format.equation |= equation_depth > 0;
                            format.strike |= name == b"delText";
                            let target = if table_depth > 0 {
                                &mut body
                            } else {
                                &mut paragraph
                            };
                            push_html_text(target, &text, &format);
                        }
                    }
                    _ => {
                        if drawing_depth == 0 {
                            if in_paragraph_properties {
                                apply_docx_paragraph_property(&element, &mut paragraph_format);
                            }
                            if in_run_properties {
                                apply_docx_run_property(&element, &mut run_format);
                            }
                        }
                    }
                }
            }
            Ok(Event::Empty(element)) => {
                let qname = element.name();
                let name = xml_local_name(qname.as_ref());
                if fallback_depth > 0 {
                    continue;
                }
                match name {
                    b"extent" if drawing_depth > 0 => {
                        if drawing_extent.is_none() {
                            drawing_extent = extent_pixels(&element);
                        }
                    }
                    b"blip" | b"imagedata" if drawing_depth > 0 => {
                        let target = if table_depth > 0 {
                            &mut body
                        } else {
                            &mut paragraph
                        };
                        target.push_str(&docx_media_html(media, &element, name, drawing_extent));
                    }
                    b"p" if table_depth == 0 && drawing_depth == 0 => {
                        paragraph_format = DocxParagraphFormat::default();
                        flush_docx_paragraph(&mut body, &mut paragraph, &paragraph_format, true);
                    }
                    // Inside `<w:pPr>` it only sets where tabs stop, which is no text.
                    b"tab" if !in_paragraph_properties => {
                        if drawing_depth > 0 {
                            drawing_text.push(' ');
                        } else if table_depth > 0 {
                            body.push(' ');
                        } else {
                            paragraph.push(' ');
                        }
                    }
                    b"br" => {
                        if drawing_depth > 0 {
                            drawing_text.push_str("<br>");
                        } else if table_depth > 0 {
                            body.push_str("<br>");
                        } else {
                            paragraph.push_str("<br>");
                        }
                    }
                    _ => {
                        if drawing_depth == 0 {
                            if in_paragraph_properties {
                                apply_docx_paragraph_property(&element, &mut paragraph_format);
                            }
                            if in_run_properties {
                                apply_docx_run_property(&element, &mut run_format);
                            }
                        }
                    }
                }
            }
            Ok(Event::End(element)) => {
                let qname = element.name();
                let name = xml_local_name(qname.as_ref());
                if name == b"Fallback" {
                    fallback_depth = fallback_depth.saturating_sub(1);
                    continue;
                }
                if fallback_depth > 0 {
                    continue;
                }
                match name {
                    b"drawing" | b"pict" | b"object" => {
                        drawing_depth = drawing_depth.saturating_sub(1);
                        if drawing_depth == 0 {
                            // The words in a text box are kept, but as part of
                            // the figure: they are shown where the figure sits
                            // instead of being spliced into the sentence.
                            let trimmed = drawing_text.trim();
                            if !trimmed.is_empty() {
                                let markup =
                                    format!("<span class=\"office-textbox\">{trimmed}</span>");
                                if table_depth > 0 {
                                    body.push_str(&markup);
                                } else {
                                    paragraph.push_str(&markup);
                                }
                            }
                            drawing_text.clear();
                            drawing_extent = None;
                        }
                    }
                    b"p" if table_depth == 0 && drawing_depth == 0 => {
                        flush_docx_paragraph(&mut body, &mut paragraph, &paragraph_format, true);
                        paragraph_format = DocxParagraphFormat::default();
                    }
                    b"pPr" if drawing_depth == 0 => {
                        in_paragraph_properties = false;
                        // The cell preview concatenates paragraphs inside a single td.
                        if table_depth > 0
                            && body.ends_with("<td>")
                            && paragraph_format.alignment.is_some()
                        {
                            paragraph_format.indent_twips = None;
                            body.pop();
                            push_docx_style(&mut body, &paragraph_format);
                            body.push('>');
                        }
                    }
                    b"rPr" if drawing_depth == 0 => in_run_properties = false,
                    b"r" if drawing_depth == 0 => run_format = DocxRunFormat::default(),
                    b"oMath" | b"oMathPara" if drawing_depth == 0 => {
                        equation_depth = equation_depth.saturating_sub(1);
                    }
                    b"tc" if table_depth > 0 && drawing_depth == 0 => {
                        body.push_str("</td>");
                    }
                    b"tr" if table_depth > 0 && drawing_depth == 0 => body.push_str("</tr>\n"),
                    b"tbl" if drawing_depth == 0 => {
                        table_depth = table_depth.saturating_sub(1);
                        body.push_str("</tbody></table>");
                        if table_depth == 0 {
                            body.push('\n');
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    flush_docx_paragraph(&mut body, &mut paragraph, &paragraph_format, false);
    if body.trim().is_empty() {
        DOCX_EMPTY_HTML.to_string()
    } else {
        body
    }
}

/// `<a:blip r:embed>` is the modern picture reference and `<v:imagedata r:id>`
/// the one Word wrote before 2007; both name a relationship of this part.
fn docx_media_html(
    media: &MediaMap,
    element: &quick_xml::events::BytesStart<'_>,
    local_name: &[u8],
    size: Option<(u32, u32)>,
) -> String {
    let keys: &[&[u8]] = if local_name == b"blip" {
        &[b"embed", b"link"]
    } else {
        &[b"id", b"href"]
    };
    match xml_first_attr_value(element, keys) {
        Some(rel_id) => media.image_html(&rel_id, size),
        None => media_unavailable_html("画像の参照が読み取れません"),
    }
}

fn append_docx_footnotes(html: &mut String, xml: &str, ids: &[String]) {
    let mut reader = Reader::from_str(xml);
    let mut notes = HashMap::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) if xml_local_name(tag.name().as_ref()) == b"footnote" => {
                let Ok(body) = reader.read_text(tag.name()) else {
                    break;
                };
                if let Some(id) = xml_attr_value(&tag, b"id") {
                    notes.insert(id, body);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    // Only references in the body count, not separators or unused notes.
    for (index, id) in ids.iter().enumerate() {
        if let Some(note) = notes.get(id) {
            html.push_str(&format!("<aside><strong>脚注 {}</strong>", index + 1));
            html.push_str(&docx_xml_to_html(note));
            html.push_str("</aside>\n");
        }
    }
}

fn read_docx_with_html(path: &Path) -> Result<(String, String, MediaMap), String> {
    let mut archive = open_office_archive(path).map_err(office_read_error)?;
    let xml =
        read_archive_text_entry(&mut archive, "word/document.xml").map_err(office_read_error)?;
    let mut budget = MediaBudget::default();
    let media = collect_part_media(&mut archive, "word/document.xml", &xml, &mut budget);
    let mut footnote_ids = Vec::new();
    let mut html = docx_xml_to_html_with_media(&xml, &media, &mut footnote_ids);
    if !footnote_ids.is_empty() {
        if let Some(notes) = read_note_part(&mut archive, "word/document.xml", "/footnotes") {
            append_docx_footnotes(&mut html, &notes, &footnote_ids);
        }
    }
    Ok((xml, html, media))
}

pub(super) fn docx_to_html(path: &Path) -> Result<String, String> {
    read_docx_with_html(path).map(|(_, html, _)| html)
}

pub(super) fn editable_docx_html(
    path: &Path,
    lines: Option<&[Option<usize>]>,
) -> Result<String, String> {
    docx_to_html(path).map(|html| word_save::numbered_html(&html, lines))
}

pub(super) struct WordNotes {
    asides: Vec<String>,
    numbers: Vec<String>,
}

pub(super) fn html_fragment_to_docx_document_xml(
    path: &Path,
    fragment: &str,
    lines: Option<&[Option<usize>]>,
    previous_notes: Option<&WordNotes>,
) -> Result<(String, Vec<Option<usize>>, WordNotes), String> {
    let (xml, original, media) = read_docx_with_html(path)?;
    word_save::apply_edits(&xml, &original, fragment, &media, lines, previous_notes)
}

fn html_attr(node: &NodeRef, name: &str) -> Option<String> {
    match node.data() {
        NodeData::Element(element) => element
            .attributes
            .borrow()
            .get(name)
            .map(|value| value.to_string()),
        _ => None,
    }
}

fn html_style_property(style: &str, name: &str) -> Option<String> {
    style.split(';').find_map(|declaration| {
        let (property, value) = declaration.split_once(':')?;
        if property.trim().eq_ignore_ascii_case(name) {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        } else {
            None
        }
    })
}

fn parse_css_number(value: &str, suffix: &str) -> Option<f32> {
    value
        .trim()
        .trim_end_matches(suffix)
        .trim()
        .parse::<f32>()
        .ok()
}

fn css_length_to_twips(value: &str) -> Option<u32> {
    let trimmed = value.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "0" || trimmed == "0px" {
        return None;
    }
    let twips = if trimmed.ends_with("in") {
        parse_css_number(&trimmed, "in")? * 1440.0
    } else if trimmed.ends_with("pt") {
        parse_css_number(&trimmed, "pt")? * 20.0
    } else if trimmed.ends_with("cm") {
        parse_css_number(&trimmed, "cm")? * 1440.0 / 2.54
    } else if trimmed.ends_with("mm") {
        parse_css_number(&trimmed, "mm")? * 1440.0 / 25.4
    } else if trimmed.ends_with("px") {
        parse_css_number(&trimmed, "px")? * 15.0
    } else {
        trimmed.parse::<f32>().ok()? * 15.0
    };
    if twips <= 0.0 {
        None
    } else {
        Some(twips.round() as u32)
    }
}

fn css_font_size_to_half_points(value: &str) -> Option<u32> {
    let trimmed = value.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    let half_points = if trimmed.ends_with("pt") {
        parse_css_number(&trimmed, "pt")? * 2.0
    } else if trimmed.ends_with("px") {
        parse_css_number(&trimmed, "px")? * 1.5
    } else {
        trimmed.parse::<f32>().ok()? * 2.0
    };
    if half_points <= 0.0 {
        None
    } else {
        Some(half_points.round() as u32)
    }
}

fn html_font_size_to_half_points(value: &str) -> Option<u32> {
    match value.trim() {
        "1" => Some(16),
        "2" => Some(20),
        "3" => Some(24),
        "4" => Some(28),
        "5" => Some(36),
        "6" => Some(48),
        "7" => Some(64),
        _ => None,
    }
}

fn first_font_family(value: &str) -> Option<String> {
    let first = value
        .split(',')
        .next()
        .unwrap_or(value)
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim();
    if first.is_empty() {
        None
    } else {
        Some(first.to_string())
    }
}

fn margin_left_from_style(style: &str) -> Option<String> {
    if let Some(value) = html_style_property(style, "margin-left") {
        return Some(value);
    }
    let margin = html_style_property(style, "margin")?;
    let parts = margin.split_whitespace().collect::<Vec<_>>();
    match parts.as_slice() {
        [single] => Some((*single).to_string()),
        [_vertical, horizontal] => Some((*horizontal).to_string()),
        [_top, horizontal, _bottom] => Some((*horizontal).to_string()),
        [_top, _right, _bottom, left, ..] => Some((*left).to_string()),
        _ => None,
    }
}

fn docx_inline_format_for_node(node: &NodeRef, current: &DocxRunFormat) -> DocxRunFormat {
    let mut next = current.clone();
    let Some(name) = element_name(node) else {
        return next;
    };
    match name.as_str() {
        "strong" | "b" => next.bold = true,
        "em" | "i" => next.italic = true,
        "u" => next.underline = true,
        "s" | "strike" | "del" => next.strike = true,
        "sup" => next.vertical_align = Some("superscript".to_string()),
        "sub" => next.vertical_align = Some("subscript".to_string()),
        "font" => {
            if let Some(face) = html_attr(node, "face").and_then(|value| first_font_family(&value))
            {
                next.font_family = Some(face);
            }
            if let Some(size) =
                html_attr(node, "size").and_then(|value| html_font_size_to_half_points(&value))
            {
                next.font_size_half_points = Some(size);
            }
        }
        _ => {}
    }
    if html_attr(node, "data-mycmux-equation").is_some()
        || html_attr(node, "class")
            .map(|class| {
                class
                    .split_whitespace()
                    .any(|name| name == "mycmux-equation")
            })
            .unwrap_or(false)
    {
        next.equation = true;
    }
    if let Some(style) = html_attr(node, "style") {
        if let Some(font_family) =
            html_style_property(&style, "font-family").and_then(|value| first_font_family(&value))
        {
            next.font_family = Some(font_family);
        }
        if let Some(size) = html_style_property(&style, "font-size")
            .and_then(|value| css_font_size_to_half_points(&value))
        {
            next.font_size_half_points = Some(size);
        }
        if let Some(color) =
            html_style_property(&style, "color").and_then(|value| css_color_to_word_hex(&value))
        {
            next.color = Some(color);
        }
        if let Some(highlight) = html_style_property(&style, "background-color")
            .or_else(|| html_style_property(&style, "background"))
            .and_then(|value| css_background_to_word_highlight(&value))
        {
            next.highlight = Some(highlight);
        }
        if let Some(decoration) = html_style_property(&style, "text-decoration") {
            let lower = decoration.to_ascii_lowercase();
            if lower.contains("underline") {
                next.underline = true;
            }
            if lower.contains("line-through") {
                next.strike = true;
            }
        }
        if let Some(vertical_align) = html_style_property(&style, "vertical-align") {
            match vertical_align.to_ascii_lowercase().as_str() {
                "super" | "superscript" => next.vertical_align = Some("superscript".to_string()),
                "sub" | "subscript" => next.vertical_align = Some("subscript".to_string()),
                _ => {}
            }
        }
    }
    next
}

fn docx_paragraph_format_from_node(node: &NodeRef, style_id: Option<&str>) -> DocxParagraphFormat {
    let mut format = DocxParagraphFormat {
        style_id: style_id.map(|value| value.to_string()),
        ..DocxParagraphFormat::default()
    };
    if let Some(align) = html_attr(node, "align").and_then(|value| normalize_alignment(&value)) {
        format.alignment = Some(align);
    }
    if let Some(style) = html_attr(node, "style") {
        if let Some(align) =
            html_style_property(&style, "text-align").and_then(|value| normalize_alignment(&value))
        {
            format.alignment = Some(align);
        }
        if let Some(indent) =
            margin_left_from_style(&style).and_then(|value| css_length_to_twips(&value))
        {
            format.indent_twips = Some(indent);
        }
    }
    if matches!(element_name(node).as_deref(), Some("blockquote")) && format.indent_twips.is_none()
    {
        format.indent_twips = Some(720);
    }
    format
}

fn push_docx_paragraph_properties(target: &mut String, format: &DocxParagraphFormat) {
    if !format.has_properties() {
        return;
    }
    target.push_str("<w:pPr>");
    if let Some(style_id) = format.style_id.as_deref() {
        target.push_str("<w:pStyle w:val=\"");
        target.push_str(&escape_html(style_id));
        target.push_str("\"/>");
    }
    if let Some(alignment) = format.alignment.as_deref() {
        target.push_str("<w:jc w:val=\"");
        target.push_str(&escape_html(alignment));
        target.push_str("\"/>");
    }
    if let Some(indent) = format.indent_twips {
        target.push_str("<w:ind w:left=\"");
        target.push_str(&indent.to_string());
        target.push_str("\"/>");
    }
    target.push_str("</w:pPr>");
}

fn push_docx_run(target: &mut String, text: &str, format: &DocxRunFormat) {
    if text.is_empty() {
        return;
    }
    target.push_str("<w:r>");
    if format.has_properties() {
        target.push_str("<w:rPr>");
        if format.equation {
            target.push_str("<w:rStyle w:val=\"MycmuxEquation\"/>");
        }
        if format.bold {
            target.push_str("<w:b/>");
        }
        if format.italic || format.equation {
            target.push_str("<w:i/>");
        }
        if format.underline {
            target.push_str("<w:u w:val=\"single\"/>");
        }
        if format.strike {
            target.push_str("<w:strike/>");
        }
        if let Some(font_family) = format.font_family.as_deref().or(if format.equation {
            Some("Cambria Math")
        } else {
            None
        }) {
            let escaped = escape_html(font_family);
            target.push_str("<w:rFonts w:ascii=\"");
            target.push_str(&escaped);
            target.push_str("\" w:hAnsi=\"");
            target.push_str(&escaped);
            target.push_str("\" w:eastAsia=\"");
            target.push_str(&escaped);
            target.push_str("\"/>");
        }
        if let Some(size) = format.font_size_half_points {
            target.push_str("<w:sz w:val=\"");
            target.push_str(&size.to_string());
            target.push_str("\"/>");
        }
        if let Some(color) = format.color.as_deref() {
            target.push_str("<w:color w:val=\"");
            target.push_str(&escape_html(color));
            target.push_str("\"/>");
        }
        if let Some(highlight) = format.highlight.as_deref() {
            target.push_str("<w:highlight w:val=\"");
            target.push_str(&escape_html(highlight));
            target.push_str("\"/>");
        }
        if let Some(vertical_align) = format.vertical_align.as_deref() {
            target.push_str("<w:vertAlign w:val=\"");
            target.push_str(&escape_html(vertical_align));
            target.push_str("\"/>");
        }
        if format.equation {
            target.push_str("<w:color w:val=\"1D4ED8\"/>");
        }
        target.push_str("</w:rPr>");
    }
    target.push_str("<w:t xml:space=\"preserve\">");
    target.push_str(&escape_docx_text(text));
    target.push_str("</w:t></w:r>");
}

fn docx_inline_runs(node: &NodeRef, target: &mut String, format: &DocxRunFormat) {
    match node.data() {
        NodeData::Text(text) => push_docx_run(target, &text.borrow(), format),
        NodeData::Element(element) => {
            let name = element.name.local.to_string();
            match name.as_str() {
                "script" | "style" => {}
                "br" => target.push_str("<w:r><w:br/></w:r>"),
                _ => {
                    let next = docx_inline_format_for_node(node, format);
                    for child in node.children() {
                        docx_inline_runs(&child, target, &next);
                    }
                }
            }
        }
        _ => {
            for child in node.children() {
                docx_inline_runs(&child, target, format);
            }
        }
    }
}

fn docx_paragraph_xml(node: &NodeRef, format: &DocxParagraphFormat) -> String {
    let mut paragraph = String::from("<w:p>");
    push_docx_paragraph_properties(&mut paragraph, format);
    // An empty contenteditable paragraph uses a single placeholder break.
    let mut children = node.children();
    let placeholder = children.next().is_some_and(|first| {
        element_name(&first).as_deref() == Some("br") && children.next().is_none()
    });
    if !placeholder {
        for child in node.children() {
            docx_inline_runs(&child, &mut paragraph, &DocxRunFormat::default());
        }
    }
    paragraph.push_str("</w:p>");
    paragraph
}

fn docx_table_xml(node: &NodeRef) -> Option<String> {
    let rows = node
        .select("tr")
        .ok()?
        .filter_map(|row| {
            let row_node = row.as_node().clone();
            let cells = row_node
                .select("th,td")
                .ok()?
                .map(|cell| {
                    let cell_node = cell.as_node().clone();
                    let mut cell_xml = String::from("<w:tc><w:p>");
                    push_docx_paragraph_properties(
                        &mut cell_xml,
                        &docx_paragraph_format_from_node(&cell_node, None),
                    );
                    for child in cell_node.children() {
                        docx_inline_runs(&child, &mut cell_xml, &DocxRunFormat::default());
                    }
                    if text_content(&cell_node).is_empty() {
                        cell_xml.push_str("<w:r><w:t></w:t></w:r>");
                    }
                    cell_xml.push_str("</w:p></w:tc>");
                    Some(cell_xml)
                })
                .collect::<Option<Vec<_>>>()?;
            if cells.is_empty() {
                None
            } else {
                Some(format!("<w:tr>{}</w:tr>", cells.join("")))
            }
        })
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return None;
    }
    Some(format!(
        "<w:tbl><w:tblPr><w:tblW w:w=\"0\" w:type=\"auto\"/></w:tblPr>{}</w:tbl>",
        rows.join("")
    ))
}

pub(super) fn xlsx_shared_strings_xml_to_vec(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut values = Vec::new();
    let mut current = String::new();
    let mut in_item = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) => match xml_local_name(element.name().as_ref()) {
                b"si" => {
                    current.clear();
                    in_item = true;
                }
                // Plain text, rich runs and phonetic runs (rPh) all use t.
                b"t" if in_item => append_xml_text(&mut reader, &mut current),
                _ => {}
            },
            Ok(Event::End(element)) if xml_local_name(element.name().as_ref()) == b"si" => {
                values.push(std::mem::take(&mut current));
                in_item = false;
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    values
}

pub(super) fn xlsx_sheet_xml_to_html(xml: &str, shared_strings: &[String]) -> String {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut body = String::new();
    let mut cell_type = String::new();
    let mut cell_value = String::new();
    let mut in_row = false;

    body.push_str("<table><tbody>\n");
    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) => match xml_local_name(element.name().as_ref()) {
                b"row" => {
                    in_row = true;
                    body.push_str("<tr>");
                }
                b"c" => {
                    cell_type = xml_attr_value(&element, b"t").unwrap_or_default();
                    cell_value.clear();
                }
                b"v" | b"t" => append_xml_text(&mut reader, &mut cell_value),
                _ => {}
            },
            Ok(Event::End(element)) => match xml_local_name(element.name().as_ref()) {
                b"c" if in_row => {
                    let value = if cell_type == "s" {
                        cell_value
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|index| shared_strings.get(index))
                            .cloned()
                            .unwrap_or_default()
                    } else {
                        cell_value.clone()
                    };
                    body.push_str("<td>");
                    if value.is_empty() {
                        body.push_str("&nbsp;");
                    } else {
                        body.push_str(&escape_html(&value));
                    }
                    body.push_str("</td>");
                    cell_value.clear();
                    cell_type.clear();
                }
                b"row" => {
                    in_row = false;
                    body.push_str("</tr>\n");
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    body.push_str("</tbody></table>\n");
    body
}

// --- Excel pictures ----------------------------------------------------
//
// A sheet does not name its pictures. It names a drawing part
// (`<drawing r:id="rId2"/>` → `xl/worksheets/_rels/sheetN.xml.rels` →
// `xl/drawings/drawingN.xml`), and that part names the pictures
// (`<a:blip r:embed="rId1">` → `xl/drawings/_rels/drawingN.xml.rels` →
// `xl/media/imageN.png`). Word and PowerPoint name theirs in one step, which is
// why this is the only preview that walks two `.rels` files. Verified against
// real workbooks in `C:/Users/example/Downloads` on 2026-09-19: a sheet with no
// picture still names `printerSettings` in the same `.rels`, an anchor's
// `<xdr:pic>` can sit beside or inside an `<xdr:grpSp>`, and `<xdr:cNvPr>`
// carries an `<a:extLst><a:ext uri=...>` of its own.

/// A picture an anchor of a drawing part holds.
#[derive(Debug)]
struct XlsxFigure {
    /// The relationship the shape names, or `None` when it names none.
    rel_id: Option<String>,
    /// `<xdr:cNvPr descr>`, the description the author typed for the picture.
    alt: String,
    /// `<xdr:ext cx cy>` in pixels, when the anchor states a size.
    size: Option<(u32, u32)>,
}

/// `<drawing r:id="rId2"/>` is how a sheet names the part that holds its
/// pictures. `<legacyDrawing>` (the shapes behind cell comments) and
/// `<drawingHF>` (header and footer art) are different elements and are left
/// alone, as is `<picture>`, which is the sheet's background wallpaper.
fn xlsx_sheet_drawing_ids(sheet_xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(sheet_xml);
    reader.config_mut().trim_text(false);

    let mut ids: Vec<String> = Vec::new();
    loop {
        let element = match reader.read_event() {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => element,
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        if xml_local_name(element.name().as_ref()) != b"drawing" {
            continue;
        }
        if let Some(id) = xml_attr_value(&element, b"id") {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

/// The drawing parts a sheet names, in the order it names them. The
/// relationship has to say it is a drawing: printer settings sit in the same
/// `.rels`, and an external target would send the preview reading a file
/// outside the workbook.
fn xlsx_drawing_part_names(sheet_name: &str, sheet_xml: &str, rels_xml: &str) -> Vec<String> {
    let relationships = parse_package_relationships(rels_xml);
    xlsx_sheet_drawing_ids(sheet_xml)
        .iter()
        .filter_map(|rel_id| {
            let relationship = relationships
                .iter()
                .find(|relationship| &relationship.id == rel_id)?;
            let is_drawing = relationship
                .relationship_type
                .to_ascii_lowercase()
                .ends_with("/drawing");
            (is_drawing && !relationship.external)
                .then(|| resolve_package_target(sheet_name, &relationship.target))
        })
        .collect()
}

/// The pictures of one drawing part, in the order the part lists them.
///
/// Every `<a:blip>` inside an anchor counts, not only the ones under
/// `<xdr:pic>`: a shape filled with a picture is a picture on the sheet as far
/// as the reader is concerned. A `<c:chart>` in an `<xdr:graphicFrame>` holds
/// no blip and therefore adds nothing here, which is what the preview wants —
/// a chart is drawn from the workbook's numbers rather than stored as an image,
/// so there is nothing to show and nothing to apologise for either.
fn xlsx_drawing_xml_to_figures(xml: &str) -> Vec<XlsxFigure> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut figures: Vec<XlsxFigure> = Vec::new();
    let mut anchor_figures: Vec<XlsxFigure> = Vec::new();
    let mut anchor_extent: Option<(u32, u32)> = None;
    // Depth of the open anchor and of the open `<xdr:pic>`, because the
    // elements below are told apart by where they sit, not by their names.
    let mut depth = 0usize;
    let mut anchor_depth: Option<usize> = None;
    let mut picture_depth: Option<usize> = None;
    let mut picture_alt = String::new();

    loop {
        let (element, is_start) = match reader.read_event() {
            Ok(Event::Start(element)) => (element, true),
            Ok(Event::Empty(element)) => (element, false),
            Ok(Event::End(element)) => {
                depth = depth.saturating_sub(1);
                match xml_local_name(element.name().as_ref()) {
                    b"pic" if picture_depth == Some(depth) => {
                        picture_depth = None;
                        // The description belongs to the shape that carried it,
                        // so it must not reach a later fill in the same anchor.
                        picture_alt.clear();
                    }
                    b"twoCellAnchor" | b"oneCellAnchor" | b"absoluteAnchor"
                        if anchor_depth == Some(depth) =>
                    {
                        flush_xlsx_anchor(&mut figures, &mut anchor_figures, anchor_extent);
                        anchor_depth = None;
                        anchor_extent = None;
                    }
                    _ => {}
                }
                continue;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        let own_depth = depth;
        if is_start {
            depth += 1;
        }
        match xml_local_name(element.name().as_ref()) {
            b"twoCellAnchor" | b"oneCellAnchor" | b"absoluteAnchor" if is_start => {
                anchor_depth = Some(own_depth);
                anchor_extent = None;
                anchor_figures.clear();
            }
            b"pic" if is_start => {
                picture_depth = Some(own_depth);
                picture_alt.clear();
            }
            // `<xdr:ext>` is a direct child of the anchor. `<a:ext>` has the
            // same local name and appears inside `<a:extLst>` and inside a
            // shape's `<a:xfrm>`, so the depth is what separates them.
            b"ext" if anchor_depth.is_some_and(|anchor| own_depth == anchor + 1) => {
                anchor_extent = extent_pixels(&element);
            }
            b"cNvPr" if picture_depth.is_some() && picture_alt.is_empty() => {
                picture_alt = xml_attr_value(&element, b"descr").unwrap_or_default();
            }
            b"blip" if anchor_depth.is_some() => {
                anchor_figures.push(XlsxFigure {
                    rel_id: xml_first_attr_value(&element, &[b"embed", b"link"]),
                    alt: picture_alt.clone(),
                    size: None,
                });
            }
            _ => {}
        }
    }
    // A drawing cut short mid-anchor still gets its pictures shown.
    flush_xlsx_anchor(&mut figures, &mut anchor_figures, anchor_extent);
    figures
}

/// The anchor's extent is the size of the anchored object as a whole, so it is
/// only handed to the picture when the anchor holds exactly one. A group of
/// pictures would otherwise have the whole group's size stamped on each of its
/// members.
fn flush_xlsx_anchor(
    figures: &mut Vec<XlsxFigure>,
    anchor_figures: &mut Vec<XlsxFigure>,
    extent: Option<(u32, u32)>,
) {
    if anchor_figures.len() == 1 {
        if let Some(figure) = anchor_figures.first_mut() {
            figure.size = extent;
        }
    }
    figures.append(anchor_figures);
}

fn xlsx_figure_html(figure: &XlsxFigure, media: &MediaMap) -> String {
    let mut html = String::from("<p class=\"sheet-figure\">");
    match &figure.rel_id {
        Some(rel_id) => html.push_str(&media.image_html_with_alt(rel_id, figure.size, &figure.alt)),
        None => html.push_str(&media_unavailable_html("画像の参照が読み取れません")),
    }
    html.push_str("</p>");
    html
}

/// The pictures of one sheet, to be placed after that sheet's table.
///
/// They are collected at the end of the sheet rather than at the cell their
/// anchor names: the preview lays each sheet out as one plain table, with no
/// grid to hang a picture on, so honouring the anchor's row, column and offsets
/// would drop pictures on top of the rows below them. Reading them in anchor
/// order at least keeps them in the order the sheet has them.
fn xlsx_sheet_pictures_html<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    sheet_name: &str,
    sheet_xml: &str,
    budget: &mut MediaBudget,
) -> String {
    let rels_part = part_relationships_name(sheet_name);
    let Ok(rels_xml) = read_archive_text_entry(archive, &rels_part) else {
        return String::new();
    };
    let mut html = String::new();
    for drawing_name in xlsx_drawing_part_names(sheet_name, sheet_xml, &rels_xml) {
        let Ok(drawing_xml) = read_archive_text_entry(archive, &drawing_name) else {
            continue;
        };
        let figures = xlsx_drawing_xml_to_figures(&drawing_xml);
        if figures.is_empty() {
            // A drawing of charts, text boxes and connectors names no picture,
            // so nothing is read and the budget stays untouched.
            continue;
        }
        let media = collect_part_media(archive, &drawing_name, &drawing_xml, budget);
        for figure in &figures {
            html.push_str(&xlsx_figure_html(figure, &media));
        }
    }
    html
}

fn xlsx_to_html(path: &Path) -> Result<String, String> {
    // One handle for the whole workbook: the pictures are read from the same
    // archive as the sheets, and re-opening it per part would read the central
    // directory again for every sheet.
    let mut archive = open_office_archive(path)?;
    let shared_strings = read_archive_text_entry(&mut archive, "xl/sharedStrings.xml")
        .map(|xml| xlsx_shared_strings_xml_to_vec(&xml))
        .unwrap_or_default();
    let sheets = archive_entry_names(&mut archive, "xl/worksheets/sheet", ".xml")?;
    if sheets.is_empty() {
        return Ok("<p class=\"office-empty\">読み取れるシートがありません。</p>".to_string());
    }

    let mut body = String::new();
    // One budget for the workbook, so a logo several sheets share is encoded
    // once and charged once.
    let mut budget = MediaBudget::default();
    for (index, sheet_name) in sheets.iter().take(6).enumerate() {
        let xml = read_archive_text_entry(&mut archive, sheet_name)?;
        body.push_str(&format!(
            "<section class=\"sheet\"><h2>シート {}</h2>",
            index + 1
        ));
        body.push_str(&xlsx_sheet_xml_to_html(&xml, &shared_strings));
        body.push_str(&xlsx_sheet_pictures_html(
            &mut archive,
            sheet_name,
            &xml,
            &mut budget,
        ));
        body.push_str("</section>\n");
    }
    Ok(body)
}

enum PptxSlideBlock {
    Text(String),
    /// A `<a:blip>` reference, or `None` when the shape names no relationship.
    Picture(Option<String>),
}

fn pptx_slide_xml_to_blocks(xml: &str) -> Vec<PptxSlideBlock> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut blocks = Vec::new();
    let mut current = String::new();
    let mut in_paragraph = false;
    let mut in_notes = false;
    let mut skip_placeholder = false;
    // `<p:bg>` holds the slide's background fill. It is the same picture on
    // every slide of a themed deck, so repeating it would drown the content and
    // spend the whole picture budget on wallpaper.
    let mut background_depth = 0usize;

    loop {
        match reader.read_event() {
            Ok(Event::Start(element) | Event::Empty(element))
                if in_notes && xml_local_name(element.name().as_ref()) == b"ph" =>
            {
                // Page numbers, headers and slide thumbnails are not speaker notes.
                skip_placeholder = xml_attr_value(&element, b"type").is_some_and(|t| t != "body");
            }
            Ok(Event::Start(element)) => {
                let qname = element.name();
                match xml_local_name(qname.as_ref()) {
                    b"notes" => in_notes = true,
                    // Only a start tag opens a region; `<p:bg/>` on its own
                    // holds no fill and must not leave the depth raised.
                    b"bg" => background_depth += 1,
                    b"blip" if background_depth == 0 => {
                        blocks.push(PptxSlideBlock::Picture(xml_first_attr_value(
                            &element,
                            &[b"embed", b"link"],
                        )));
                    }
                    b"p" => {
                        current.clear();
                        in_paragraph = true;
                    }
                    b"t" if in_paragraph && !skip_placeholder => {
                        append_xml_text(&mut reader, &mut current);
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(element)) => {
                let qname = element.name();
                if xml_local_name(qname.as_ref()) == b"blip" && background_depth == 0 {
                    blocks.push(PptxSlideBlock::Picture(xml_first_attr_value(
                        &element,
                        &[b"embed", b"link"],
                    )));
                }
            }
            Ok(Event::End(element)) => {
                let qname = element.name();
                match xml_local_name(qname.as_ref()) {
                    b"sp" => skip_placeholder = false,
                    b"bg" => background_depth = background_depth.saturating_sub(1),
                    b"p" if in_paragraph => {
                        if !current.trim().is_empty() {
                            blocks.push(PptxSlideBlock::Text(std::mem::take(&mut current)));
                        }
                        in_paragraph = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    blocks
}

/// Notes need the same text decoding as slides, without slide thumbnails.
pub(super) fn pptx_slide_xml_to_paragraphs(xml: &str) -> Vec<String> {
    pptx_slide_xml_to_blocks(xml)
        .into_iter()
        .filter_map(|block| match block {
            PptxSlideBlock::Text(text) => Some(text),
            PptxSlideBlock::Picture(_) => None,
        })
        .collect()
}

fn pptx_slide_html(xml: &str, media: &MediaMap) -> String {
    let mut html = String::new();
    for block in pptx_slide_xml_to_blocks(xml) {
        match block {
            PptxSlideBlock::Text(text) => {
                html.push_str("<p>");
                html.push_str(&escape_html(&text));
                html.push_str("</p>");
            }
            PptxSlideBlock::Picture(rel_id) => {
                html.push_str("<p class=\"slide-figure\">");
                match rel_id {
                    // A slide states its own size for a picture in its shape
                    // transform, which the preview does not lay out, so the
                    // width is left to the stylesheet.
                    Some(rel_id) => html.push_str(&media.image_html(&rel_id, None)),
                    None => html.push_str(&media_unavailable_html("画像の参照が読み取れません")),
                }
                html.push_str("</p>");
            }
        }
    }
    html
}

fn pptx_to_html(path: &Path) -> Result<String, String> {
    let mut archive = open_office_archive(path)?;
    let slides = archive_entry_names(&mut archive, "ppt/slides/slide", ".xml")?;
    if slides.is_empty() {
        return Ok("<p class=\"office-empty\">読み取れるスライドがありません。</p>".to_string());
    }

    let mut body = String::new();
    let mut budget = MediaBudget::default();
    for (index, slide_name) in slides.iter().take(24).enumerate() {
        let xml = read_archive_text_entry(&mut archive, slide_name)?;
        // Every slide names its pictures through its own `.rels` part, and a
        // deck normally shares those pictures between slides.
        let media = collect_part_media(&mut archive, slide_name, &xml, &mut budget);
        let slide_html = pptx_slide_html(&xml, &media);
        body.push_str(&format!(
            "<section class=\"slide\"><h2>スライド {}</h2>",
            index + 1
        ));
        if slide_html.is_empty() {
            body.push_str("<p class=\"office-empty\">このスライドに文字はありません。</p>");
        } else {
            body.push_str(&slide_html);
        }
        if let Some(notes) = read_note_part(&mut archive, slide_name, "/notesSlide") {
            let paragraphs = pptx_slide_xml_to_paragraphs(&notes);
            if !paragraphs.is_empty() {
                body.push_str("<aside><strong>ノート</strong>");
                for text in paragraphs {
                    body.push_str("<p>");
                    body.push_str(&escape_html(&text));
                    body.push_str("</p>");
                }
                body.push_str("</aside>");
            }
        }
        body.push_str("</section>\n");
    }
    Ok(body)
}

fn office_document_body_html(path: &Path) -> Result<String, String> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("docx") | Some("docm") | Some("dotx") | Some("dotm") => docx_to_html(path),
        Some("xlsx") | Some("xlsm") | Some("xltx") | Some("xltm") => {
            xlsx_to_html(path).map_err(office_read_error)
        }
        Some("pptx") | Some("pptm") | Some("potx") | Some("potm") | Some("ppsx") | Some("ppsm") => {
            pptx_to_html(path).map_err(office_read_error)
        }
        _ => Err("この形式は表示できない。上の「既定のアプリで開く」を押す。".to_string()),
    }
}

pub(super) fn office_to_static_html(path: &Path) -> String {
    let file_name = path
        .file_name()
        .and_then(|file_name| file_name.to_str())
        .unwrap_or("Office document");
    let parent = path
        .parent()
        .map(|parent| parent.to_string_lossy().to_string())
        .unwrap_or_default();
    let source_path = path.to_string_lossy();
    let preview = ensure_artifact_file_within_read_limit(path, "preview")
        .map_err(office_read_error)
        .and_then(|_| office_document_body_html(path))
        .unwrap_or_else(|message| {
            format!(r#"<p class="office-empty">{}</p>"#, escape_html(&message))
        });
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>{}</style></head><body><section class=\"office-shell\"><header class=\"office-header\"><div class=\"office-type\">{}</div><h1>{}</h1><dl><dt>フォルダ</dt><dd>{}</dd><dt>ファイル</dt><dd>{}</dd></dl><p class=\"office-note\">編集するときは、上の「既定のアプリで開く」を押してください。</p></header><main class=\"office-preview\">{}</main></section></body></html>",
        r#"html{background:#edf1f5;color:#1f2937}body{margin:0;min-height:100vh;padding:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-sizing:border-box}.office-shell{width:min(1040px,100%);margin:0 auto;box-sizing:border-box;border:1px solid #d6dbe3;background:#fff;box-shadow:0 18px 50px rgba(15,23,42,.10)}.office-header{padding:24px 28px 18px;border-bottom:1px solid #e5e7eb}.office-type{display:inline-flex;align-items:center;height:24px;padding:0 9px;border:1px solid #c8d0da;background:#f5f7fa;color:#475569;font-size:11px;font-weight:700;letter-spacing:0;text-transform:uppercase}h1{margin:14px 0 16px;font-size:25px;line-height:1.2;font-weight:720;letter-spacing:0;color:#111827;overflow-wrap:anywhere}dl{display:grid;grid-template-columns:72px minmax(0,1fr);gap:6px 14px;margin:0;padding:14px 0;border-top:1px solid #eef2f7}dt{color:#64748b;font-size:12px;font-weight:700}dd{margin:0;color:#1f2937;font-size:13px;line-height:1.45;overflow-wrap:anywhere}.office-note{margin:12px 0 0;color:#475569;font-size:13px;line-height:1.55}.office-preview{padding:28px;font-size:14px;line-height:1.65}.office-preview p{margin:0 0 .85em}.office-preview h2{margin:0 0 12px;font-size:16px;line-height:1.3;color:#111827}.office-preview table{width:100%;border-collapse:collapse;margin:0 0 18px;display:block;overflow-x:auto}.office-preview th,.office-preview td{border:1px solid #d8dee8;padding:7px 9px;vertical-align:top;min-width:56px}.office-preview tr:nth-child(even) td{background:#fbfcfe}.office-preview .mycmux-equation,.office-preview [data-mycmux-equation]{display:inline-block;margin:0 .12em;padding:.06em .34em;border:1px solid #bfdbfe;border-radius:4px;background:#eff6ff;color:#1d4ed8;font-family:'Cambria Math','Times New Roman',serif;font-style:italic;white-space:pre-wrap}.sheet,.slide{margin:0 0 22px;padding-bottom:18px;border-bottom:1px solid #eef2f7}.office-empty{color:#64748b;font-style:italic}.office-preview img{max-width:100%;height:auto;vertical-align:middle}.office-preview .media-missing{display:inline-block;padding:1px 7px;border:1px dashed #c8d0da;background:#f8fafc;color:#64748b;font-size:12px;font-style:normal;vertical-align:middle}.office-preview .office-textbox{display:inline-block;padding:0 7px;border-left:2px solid #d8dee8;color:#334155}.office-preview .slide-figure,.office-preview .sheet-figure{margin:0 0 12px}@media(max-width:640px){body{padding:14px}.office-header,.office-preview{padding:18px}h1{font-size:21px}dl{grid-template-columns:1fr;gap:4px}}"#,
        escape_html(office_kind_label(path)),
        escape_html(file_name),
        escape_html(&parent),
        escape_html(&source_path),
        preview
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    const PNG_BYTES: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03,
    ];

    const IMAGE_RELATIONSHIP: &str =
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";

    /// Assembles an Office package in memory.
    fn office_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buffer = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut buffer);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (entry_name, bytes) in entries {
                writer.start_file(*entry_name, options).unwrap();
                writer.write_all(bytes).unwrap();
            }
            writer.finish().unwrap();
        }
        buffer.into_inner()
    }

    /// The same package on disk, because the preview entry points take a path.
    fn office_file(dir: &Path, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, office_zip(entries)).unwrap();
        path
    }

    fn relationships(entries: &[(&str, &str, bool)]) -> String {
        let mut xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
        );
        for (id, target, external) in entries {
            xml.push_str(&format!(
                r#"<Relationship Id="{id}" Type="{IMAGE_RELATIONSHIP}" Target="{target}"{}/>"#,
                if *external {
                    r#" TargetMode="External""#
                } else {
                    ""
                }
            ));
        }
        xml.push_str("</Relationships>");
        xml
    }

    fn word_document(body: &str) -> String {
        format!(
            r#"<w:document xmlns:w="w" xmlns:r="r" xmlns:a="a" xmlns:wp="wp" xmlns:pic="pic" xmlns:v="v" xmlns:mc="mc" xmlns:wps="wps"><w:body>{body}</w:body></w:document>"#
        )
    }

    fn inline_picture(rel_id: &str, extent: Option<&str>) -> String {
        format!(
            r#"<w:drawing><wp:inline>{}<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="{rel_id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>"#,
            extent.unwrap_or("")
        )
    }

    fn docx_preview(document_xml: &str, rels_xml: &str, media: &[(&str, &[u8])]) -> String {
        let dir = tempfile::tempdir().unwrap();
        let mut entries: Vec<(&str, &[u8])> = vec![
            ("word/document.xml", document_xml.as_bytes()),
            ("word/_rels/document.xml.rels", rels_xml.as_bytes()),
        ];
        entries.extend(media.iter().copied());
        let path = office_file(dir.path(), "report.docx", &entries);
        docx_to_html(&path).expect("the preview is produced")
    }

    const DRAWING_RELATIONSHIP: &str =
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing";

    /// A worksheet holding one cell, plus whatever the sheet names after its
    /// rows — a `<drawing>` reference in these tests.
    fn worksheet(tail: &str) -> String {
        format!(
            r#"<worksheet xmlns="x" xmlns:r="r"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>{tail}</worksheet>"#
        )
    }

    /// A sheet's own relationships: the drawing part, beside the printer
    /// settings a real sheet names in the same file.
    fn sheet_relationships(drawing_id: &str, target: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/printerSettings" Target="../printerSettings/printerSettings1.bin"/><Relationship Id="{drawing_id}" Type="{DRAWING_RELATIONSHIP}" Target="{target}"/></Relationships>"#
        )
    }

    fn excel_drawing(anchors: &str) -> String {
        format!(r#"<xdr:wsDr xmlns:xdr="xdr" xmlns:a="a" xmlns:r="r">{anchors}</xdr:wsDr>"#)
    }

    /// The `<xdr:pic>` element, which is what an anchor holds when it holds a
    /// picture. The `<a:extLst>` inside `<xdr:cNvPr>` and the `<a:xfrm>` in
    /// `<xdr:spPr>` are what a real drawing writes: both carry an `ext` of
    /// their own, and neither is the anchor's size.
    fn picture_shape(rel_id: &str, descr: Option<&str>) -> String {
        format!(
            r#"<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Image 1"{}><a:extLst><a:ext uri="{{FF2B5EF4}}" cx="999999" cy="999999"/></a:extLst></xdr:cNvPr><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="{rel_id}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="888888" cy="888888"/></a:xfrm></xdr:spPr></xdr:pic>"#,
            descr
                .map(|descr| format!(r#" descr="{descr}""#))
                .unwrap_or_default()
        )
    }

    /// One anchored picture. `ext` is the `<xdr:ext>` a `oneCellAnchor` states;
    /// a `twoCellAnchor` takes its size from the cells it spans and has none.
    fn anchored_picture(rel_id: &str, ext: Option<&str>, descr: Option<&str>) -> String {
        format!(
            r#"<xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>{}{}<xdr:clientData/></xdr:oneCellAnchor>"#,
            ext.unwrap_or(""),
            picture_shape(rel_id, descr)
        )
    }

    /// A workbook on disk, previewed the way the pane previews one.
    fn xlsx_preview(entries: &[(&str, &[u8])]) -> String {
        let dir = tempfile::tempdir().unwrap();
        let path = office_file(dir.path(), "book.xlsx", entries);
        office_document_body_html(&path).expect("the preview is produced")
    }

    const SHEET_RELS_PART: &str = "xl/worksheets/_rels/sheet1.xml.rels";
    const DRAWING_RELS_PART: &str = "xl/drawings/_rels/drawing1.xml.rels";

    /// A workbook of one sheet whose pictures hang off `drawing1.xml`, with the
    /// two `.rels` parts Excel puts between the sheet and its pictures.
    fn xlsx_picture_preview(
        sheet: &str,
        sheet_rels: &str,
        drawing: &str,
        drawing_rels: &str,
        media: &[(&str, &[u8])],
    ) -> String {
        let mut entries: Vec<(&str, &[u8])> = vec![
            ("xl/worksheets/sheet1.xml", sheet.as_bytes()),
            (SHEET_RELS_PART, sheet_rels.as_bytes()),
            ("xl/drawings/drawing1.xml", drawing.as_bytes()),
            (DRAWING_RELS_PART, drawing_rels.as_bytes()),
        ];
        entries.extend(media.iter().copied());
        xlsx_preview(&entries)
    }

    #[test]
    fn base64_matches_the_rfc_4648_test_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xff, 0xff, 0xff]), "////");
        assert_eq!(base64_encode(&[0x00, 0x00, 0x00]), "AAAA");
    }

    #[test]
    fn a_relationship_target_is_resolved_against_the_part_that_declares_it() {
        assert_eq!(
            resolve_package_target("word/document.xml", "media/image1.png"),
            "word/media/image1.png"
        );
        assert_eq!(
            resolve_package_target("ppt/slides/slide1.xml", "../media/image1.png"),
            "ppt/media/image1.png"
        );
        assert_eq!(
            resolve_package_target("word/document.xml", "./media/image1.png"),
            "word/media/image1.png"
        );
        assert_eq!(
            resolve_package_target("word/document.xml", "/word/media/image1.png"),
            "word/media/image1.png"
        );
        assert_eq!(
            resolve_package_target("word/document.xml", "..\\media\\image1.png"),
            "media/image1.png"
        );
        assert_eq!(
            part_relationships_name("word/document.xml"),
            "word/_rels/document.xml.rels"
        );
        assert_eq!(
            part_relationships_name("ppt/slides/slide3.xml"),
            "ppt/slides/_rels/slide3.xml.rels"
        );
    }

    #[test]
    fn an_embedded_png_becomes_a_data_uri() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", "media/photo.png", false)]),
            &[("word/media/photo.png", PNG_BYTES)],
        );

        let expected = format!(
            "<img src=\"data:image/png;base64,{}\" alt=\"\">",
            base64_encode(PNG_BYTES)
        );
        assert!(html.contains(&expected), "{html}");
        // No <wp:extent>, so the picture is left to the stylesheet.
        assert!(!html.contains("width="), "{html}");
    }

    #[test]
    fn a_relationship_target_that_climbs_out_of_the_part_folder_still_resolves() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", "../media/photo.png", false)]),
            &[("media/photo.png", PNG_BYTES)],
        );

        assert!(html.contains("<img src=\"data:image/png;base64,"), "{html}");
        assert!(!html.contains("media-missing"), "{html}");
    }

    #[test]
    fn a_drawing_extent_becomes_a_pixel_width_and_height() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", Some(r#"<wp:extent cx="952500" cy="476250"/>"#))
            )),
            &relationships(&[("rId4", "media/photo.png", false)]),
            &[("word/media/photo.png", PNG_BYTES)],
        );

        // 952500 EMU / 9525 = 100 px, 476250 EMU / 9525 = 50 px.
        assert!(html.contains("width=\"100\" height=\"50\""), "{html}");
    }

    #[test]
    fn a_legacy_vml_picture_is_rendered_too() {
        let html = docx_preview(
            &word_document(
                r#"<w:p><w:r><w:pict><v:shape><v:imagedata r:id="rId4"/></v:shape></w:pict></w:r></w:p>"#,
            ),
            &relationships(&[("rId4", "media/photo.png", false)]),
            &[("word/media/photo.png", PNG_BYTES)],
        );

        assert!(html.contains("<img src=\"data:image/png;base64,"), "{html}");
    }

    #[test]
    fn an_external_web_picture_is_not_fetched() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p><w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None),
                inline_picture("rId5", None)
            )),
            &relationships(&[
                ("rId4", "https://example.com/photo.png", true),
                // Same thing without the TargetMode a writer is supposed to
                // set: the scheme alone says this is not inside the package.
                ("rId5", "http://example.com/other.png", false),
            ]),
            &[],
        );

        // Nothing is requested, in either spelling of the relationship.
        assert!(!html.contains("<img"), "{html}");
        assert!(!html.contains("example.com/photo.png"), "{html}");
        assert_eq!(
            html.matches("Web 上の画像は読み込みません (example.com)").count(),
            2,
            "{html}"
        );
    }

    #[test]
    fn the_note_for_a_web_picture_names_the_host_and_nothing_else() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[(
                "rId4",
                "https://user:secret@tracker.example.net/pixel.png?doc=42#x",
                true,
            )]),
            &[],
        );

        assert!(html.contains("(tracker.example.net)"), "{html}");
        // The query string can carry the identifier that the request was for.
        assert!(!html.contains("doc=42"), "{html}");
        assert!(!html.contains("secret"), "{html}");
    }

    #[test]
    fn verbatim_drive_prefix_is_not_a_picture_query() {
        assert_eq!(
            image_mime_from_name(r"\\?\D:\pictures\a.png"),
            Some("image/png")
        );
    }

    #[cfg(windows)]
    #[test]
    fn local_windows_media_paths_keep_device_and_stream_checks() {
        for path in [
            r"\\wsl$\Ubuntu\home\a.png",
            "//WsL.LocalHost/Ubuntu/a.png",
            r"\\?\X:\pictures\a.png",
        ] {
            assert_eq!(local_media_path(path).as_deref(), Some(Path::new(path)));
        }
        assert_eq!(
            local_media_path("file://Wsl.Localhost/Ubuntu/pictures/a%20b.png").as_deref(),
            Some(Path::new("//Wsl.Localhost/Ubuntu/pictures/a b.png"))
        );
        for path in [r"\\?\C:\NUL.png", r"\\wsl$\Ubuntu\a:stream.png"] {
            assert!(local_media_path(path).is_none(), "{path}");
        }
    }

    #[test]
    fn external_picture_cannot_open_a_user_accessible_share() {
        // Stop at the path check so a failure cannot query a network share.
        for target in [
            r"\\fileserver.example.test\share\chart.png",
            "file://fileserver.example.test/share/chart.png",
        ] {
            assert!(local_media_path(target).is_none(), "{target}");
        }
    }

    #[test]
    fn remote_media_is_rejected_before_metadata() {
        // Only inspect the path that would be passed to metadata. Even if
        // this regresses, the test must never probe a real share.
        let targets = [
            "file://host/share/a.png",
            r"\\host\share\a.png",
            "//host/share/a.png",
            r"\\?\UNC\host\share\a.png",
            r"\\.\pipe\a.png",
            r"/\host/share/a.png",
            r"\/host/share/a.png",
            "file:////host/share/a.png",
            "file://%68ost/share/a.png",
            "file:///%2Fhost/share/a.png",
            "file:///%5C%5Chost%5Cshare%5Ca.png",
            "%5C%5Chost%5Cshare%5Ca.png",
            "%2F%2Fhost/share/a.png",
            "%5C%5C%3F%5CUNC%5Chost%5Cshare%5Ca.png",
        ];
        let paths: Vec<_> = targets.iter().filter_map(|t| local_media_path(t)).collect();
        assert!(paths.is_empty(), "would call metadata on {paths:?}");
    }

    #[cfg(windows)]
    #[test]
    fn device_names_and_streams_are_rejected_before_metadata() {
        for target in [r"C:\pictures\NUL.png", "file:///C:/AUX.png", r"C:\a:stream.png"] {
            assert!(local_media_path(target).is_none(), "{target}");
        }
    }

    #[test]
    fn external_picture_absolute_path_keeps_a_literal_percent_escape() {
        let dir = tempfile::tempdir().unwrap();
        let picture = dir.path().join("chart%20final.png");
        std::fs::write(&picture, PNG_BYTES).unwrap();
        // Both names exist and both look like PNGs. Check which bytes the reader sees.
        let other = [PNG_BYTES, b"other"].concat();
        std::fs::write(dir.path().join("chart final.png"), other).unwrap();

        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", picture.to_str().unwrap(), true)]),
            &[],
        );

        assert!(html.contains(&format!(
            "<img src=\"data:image/png;base64,{}\"",
            base64_encode(PNG_BYTES)
        )));
    }

    #[test]
    fn external_picture_file_uri_decodes_spaces_once() {
        let (uri, path) = if cfg!(windows) {
            (
                "file:///C:/docs/chart%20final%2520.png",
                "C:/docs/chart final%20.png",
            )
        } else {
            (
                "file:///docs/chart%20final%2520.png",
                "/docs/chart final%20.png",
            )
        };
        assert_eq!(local_media_path(uri).as_deref(), Some(Path::new(path)));
    }

    #[test]
    fn an_external_file_on_this_machine_is_read_and_inlined() {
        let dir = tempfile::tempdir().unwrap();
        // The space exercises the percent-decoding Word writes into `file:` targets.
        let picture = dir.path().join("linked photo.png");
        std::fs::write(&picture, PNG_BYTES).unwrap();
        let target = format!(
            "file:///{}",
            picture
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .replace(' ', "%20")
        );

        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", &target, true)]),
            &[],
        );

        assert!(
            html.contains(&format!(
                "<img src=\"data:image/png;base64,{}\"",
                base64_encode(PNG_BYTES)
            )),
            "{html}"
        );
    }

    #[test]
    fn an_external_file_that_is_not_a_picture_is_not_read_into_the_page() {
        let dir = tempfile::tempdir().unwrap();
        // Named like a picture, holding something else entirely. Nothing stops a
        // document from pointing at a file like this one.
        let decoy = dir.path().join("private.png");
        std::fs::write(&decoy, b"-----BEGIN OPENSSH PRIVATE KEY-----").unwrap();
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", &decoy.to_string_lossy(), true)]),
            &[],
        );

        assert!(html.contains("対応する画像形式ではありません"), "{html}");
        assert!(!html.contains("<img"), "{html}");
        assert!(!html.contains("OPENSSH"), "{html}");
        assert!(!html.contains("LS0tLS1"), "{html}");
    }

    #[test]
    fn an_external_picture_whose_bytes_are_another_format_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let mislabelled = dir.path().join("photo.png");
        std::fs::write(&mislabelled, [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).unwrap();
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", &mislabelled.to_string_lossy(), true)]),
            &[],
        );

        assert!(html.contains("画像形式と拡張子が一致しません"), "{html}");
        assert!(!html.contains("<img"), "{html}");
    }

    #[test]
    fn an_external_svg_is_recognised_past_its_declaration() {
        let dir = tempfile::tempdir().unwrap();
        let drawing = dir.path().join("figure.svg");
        std::fs::write(
            &drawing,
            b"<?xml version=\"1.0\"?>\n<!-- drawn by hand -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        )
        .unwrap();
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", &drawing.to_string_lossy(), true)]),
            &[],
        );

        assert!(html.contains("<img src=\"data:image/svg+xml;base64,"), "{html}");
    }

    #[test]
    fn an_external_file_that_is_not_there_leaves_a_visible_note() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("photo.png");
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", &missing.to_string_lossy(), true)]),
            &[],
        );

        assert!(html.contains("media-missing"), "{html}");
        assert!(html.contains("リンク先を開けません"), "{html}");
    }

    #[test]
    fn a_missing_reference_and_an_unsupported_format_leave_a_visible_note() {
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p><w:p><w:r>{}</w:r></w:p><w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId9", None),
                inline_picture("rId4", None),
                inline_picture("rId5", None)
            )),
            &relationships(&[
                ("rId4", "media/diagram.emf", false),
                ("rId5", "media/gone.png", false),
            ]),
            &[("word/media/diagram.emf", b"not a web image")],
        );

        assert!(html.contains("参照先が見つかりません"), "{html}");
        assert!(html.contains("未対応の形式 .emf"), "{html}");
        assert!(html.contains("画像データが見つかりません"), "{html}");
        assert!(!html.contains("<img"), "{html}");
        assert_eq!(html.matches("media-missing").count(), 3, "{html}");
    }

    #[test]
    fn a_picture_over_the_single_image_limit_is_replaced_by_a_note() {
        let oversized = vec![0u8; MAX_PREVIEW_IMAGE_BYTES + 1024];
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r>{}</w:r></w:p>",
                inline_picture("rId4", None)
            )),
            &relationships(&[("rId4", "media/photo.png", false)]),
            &[("word/media/photo.png", &oversized)],
        );

        assert!(html.contains("画像が大きすぎます"), "{html}");
        assert!(!html.contains("<img"), "{html}");
    }

    #[test]
    fn the_document_wide_budget_stops_further_pictures() {
        let mut used_bytes = MAX_PREVIEW_IMAGE_TOTAL_BYTES - 1;
        match embed_media_bytes("image/png", PNG_BYTES, &mut used_bytes) {
            MediaImage::Unavailable(reason) => assert!(reason.contains("上限"), "{reason}"),
            MediaImage::Ready(src) => panic!("expected a placeholder, got {src}"),
        }
        assert_eq!(used_bytes, MAX_PREVIEW_IMAGE_TOTAL_BYTES - 1);

        let mut fresh = 0usize;
        match embed_media_bytes("image/png", PNG_BYTES, &mut fresh) {
            MediaImage::Ready(src) => assert!(src.starts_with("data:image/png;base64,")),
            MediaImage::Unavailable(reason) => panic!("expected a picture, got {reason}"),
        }
        assert_eq!(fresh, PNG_BYTES.len());
    }

    #[test]
    fn text_in_a_text_box_stays_out_of_the_paragraph_around_it() {
        let html = docx_preview(
            &word_document(
                r#"<w:p><w:r><w:t>前半</w:t></w:r><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>図の中</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r><w:r><w:t>後半</w:t></w:r></w:p>"#,
            ),
            &relationships(&[]),
            &[],
        );

        // One paragraph, not three: the `<w:p>` inside the text box used to
        // flush the paragraph that contains the drawing.
        assert_eq!(html.matches("<p>").count(), 1, "{html}");
        assert!(html.contains("office-textbox"), "{html}");
        let first = html.find("前半").expect("the text before the box");
        let boxed = html.find("図の中").expect("the text inside the box");
        let last = html.find("後半").expect("the text after the box");
        assert!(first < boxed && boxed < last, "{html}");
    }

    #[test]
    fn an_alternate_content_fallback_is_not_rendered_a_second_time() {
        let choice = format!(
            r#"<mc:Choice Requires="wps">{}<w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>一度だけ</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>"#,
            inline_picture("rId4", None)
        );
        let fallback = r#"<mc:Fallback><w:pict><v:shape><v:imagedata r:id="rId4"/><v:textbox><w:txbxContent><w:p><w:r><w:t>一度だけ</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>"#;
        let html = docx_preview(
            &word_document(&format!(
                "<w:p><w:r><mc:AlternateContent>{choice}{fallback}</mc:AlternateContent></w:r></w:p>"
            )),
            &relationships(&[("rId4", "media/photo.png", false)]),
            &[("word/media/photo.png", PNG_BYTES)],
        );

        assert_eq!(html.matches("<img").count(), 1, "{html}");
        assert_eq!(html.matches("一度だけ").count(), 1, "{html}");
    }

    #[test]
    fn a_word_preview_without_pictures_is_unchanged() {
        let html = docx_preview(
            &word_document(r#"<w:p><w:r><w:t>Hello</w:t></w:r></w:p>"#),
            &relationships(&[]),
            &[],
        );

        assert_eq!(html.trim(), "<p>Hello</p>");
    }

    fn save_word_edit(path: &Path, from: &str, to: &str) -> Result<String, String> {
        use super::super::{
            read_editable_artifact_inner, save_editable_artifact_inner, SaveOptions,
        };
        let source = read_editable_artifact_inner(path.to_string_lossy().into_owned())?;
        // These fixtures exercise a confirmed overwrite without a revision.
        let html = docx_to_html(path)?;
        assert!(html.contains(from), "{html}");
        save_editable_artifact_inner(
            source.source_path,
            source.source_kind,
            html.replacen(from, to, 1),
            SaveOptions::default(),
        )?;
        read_zip_text_entry(path, "word/document.xml")
    }

    const HEADER_SECTION: &str = r#"<w:sectPr><w:headerReference w:type="default" r:id="h1"/><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>"#;

    fn word_with_header(dir: &Path, body: &str) -> (PathBuf, String) {
        let bom = '\u{feff}';
        let xml = format!(
            r#"{bom}<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"
 xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"
 xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
 <w:body>
  {body}
  {HEADER_SECTION}
 </w:body>
</w:document>"#
        );
        let rels = br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="h1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
            <Relationship Id="n1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
            <Relationship Id="i1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.png"/>
        </Relationships>"#;
        let path = office_file(dir, "header.docx", &[
            ("word/document.xml", xml.as_bytes()),
            ("word/_rels/document.xml.rels", rels),
            ("word/header1.xml", br#"<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Header</w:t></w:r></w:p></w:hdr>"#),
            ("word/footnotes.xml", br#"<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="5"><w:p><w:r><w:t>More</w:t></w:r></w:p></w:footnote></w:footnotes>"#),
            ("word/media/photo.png", PNG_BYTES),
        ]);
        (path, xml)
    }

    fn check_word_namespaces(xml: &str) {
        use quick_xml::name::{Namespace, ResolveResult};
        let mut reader = quick_xml::NsReader::from_str(xml);
        let mut header = false;
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) => {
                    let ns = reader.resolve_element(tag.name()).0;
                    assert!(!matches!(ns, ResolveResult::Unknown(_)));
                    for attr in tag.attributes() {
                        let attr = attr.unwrap();
                        if attr.key.as_ref().starts_with(b"xmlns") {
                            continue;
                        }
                        let ns = reader.resolve_attribute(attr.key).0;
                        assert!(!matches!(ns, ResolveResult::Unknown(_)), "{attr:?}");
                        if tag.name().as_ref() == b"w:headerReference"
                            && attr.key.as_ref() == b"r:id"
                        {
                            assert_eq!(ns, ResolveResult::Bound(Namespace(
                                b"http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                            )));
                            assert_eq!(attr.value.as_ref(), b"h1");
                            header = true;
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        assert!(header);
    }

    #[test]
    fn word_save_keeps_the_original_namespace_scope_of_header_references() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(dir.path(), "<w:p><w:r><w:t>Day</w:t></w:r></w:p>");
        let saved = save_word_edit(&path, "Day", "May").unwrap();
        check_word_namespaces(&saved);
        assert_eq!(saved, xml.replace(">Day<", ">May<"));
    }

    #[test]
    fn word_save_changes_only_the_edited_text_in_a_mixed_document() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            &format!(
                r#"<w:p w14:paraId="01020304"><w:pPr><w:pStyle w:val="Body"/><w:spacing w:after="44"/></w:pPr><w:r><w:t>先頭</w:t></w:r><w:r><w:rPr><w:b/><w:lang w:val="en-US"/></w:rPr><w:t>Q&amp;A</w:t></w:r></w:p>
  <w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr><w:r><w:t>Name</w:t><w:tab/><w:t>Score</w:t></w:r></w:p>
  <w:p></w:p><w:p/><w:p><w:pPr><w:spacing w:after="60"/></w:pPr></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Left</w:t></w:r></w:p><w:p><w:r><w:t>Right</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  <w:p><m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></w:p>
  <w:p><w:r><w:footnoteReference w:id="5"/></w:r></w:p>
  <w:p><w:r>{}</w:r></w:p>
  <w:p><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>"#,
                inline_picture("i1", None)
            ),
        );
        let html = docx_to_html(&path).unwrap();
        assert!(html.contains("<p>Name Score</p>"));
        assert!(html.contains("<sup>1</sup>") && html.contains("More"));
        assert!(html.contains("<img src="));
        let saved = save_word_edit(&path, "先頭", "冒頭").unwrap();
        check_word_namespaces(&saved);
        assert_eq!(saved, xml.replace("先頭", "冒頭"));
        assert_eq!(docx_to_html(&path).unwrap(), html.replace("先頭", "冒頭"));
    }

    #[test]
    fn word_save_refuses_only_edits_that_would_drop_word_features() {
        let dir = tempfile::tempdir().unwrap();
        for (feature, part) in [
            ("タブ", "<w:r><w:tab/></w:r>"),
            ("数式", "<m:oMath><m:r><m:t>1</m:t></m:r></m:oMath>"),
            ("脚注", r#"<w:r><w:footnoteReference w:id="5"/></w:r>"#),
            ("画像", "<w:r><w:drawing/></w:r>"),
            ("フィールド", r#"<w:fldSimple w:instr="PAGE"/>"#),
            (
                "フィールド",
                "<w:r><w:fldChar/><w:instrText>PAGE</w:instrText></w:r>",
            ),
        ] {
            let (path, xml) = word_with_header(
                dir.path(),
                &format!("<w:p>{part}<w:r><w:t>Old</w:t></w:r></w:p>"),
            );
            let xml = xml.replace(">Old<", ">New<");
            assert_eq!(save_word_edit(&path, "Old", "New").unwrap(), xml);
            let error = save_word_edit(&path, "New", "<strong>New</strong>").unwrap_err();
            assert!(
                error.contains(feature) && error.contains("既定のアプリで開く"),
                "{error}"
            );
            assert_eq!(
                read_zip_text_entry(&path, "word/document.xml").unwrap(),
                xml
            );
        }

        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:p><w:r><w:footnoteReference w:id="5"/></w:r></w:p>"#,
        );
        assert!(save_word_edit(&path, "More", "Changed")
            .unwrap_err()
            .contains("脚注"));
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            xml
        );
    }

    #[test]
    fn word_save_matches_shifted_blocks_and_preserves_new_blank_paragraphs() {
        let dir = tempfile::tempdir().unwrap();
        let table = r#"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#;
        let (path, _) = word_with_header(
            dir.path(),
            &format!(
                r#"<w:p><w:r><w:t>First</w:t></w:r></w:p>{table}<w:p w14:paraId="01020304"/>"#
            ),
        );
        let saved = save_word_edit(&path, "First</p>", "First</p><p><br></p><p>Next</p>").unwrap();
        assert!(saved.contains(table));
        assert!(saved.contains(&format!(r#"{table}<w:p w14:paraId="01020304"/>"#)));
        assert_eq!(
            docx_to_html(&path).unwrap().matches("<p><br></p>").count(),
            2
        );
        let saved = saved.replace(">B<", ">C<");
        assert_eq!(save_word_edit(&path, "AB", "AC").unwrap(), saved);
        assert!(save_word_edit(&path, "AC", "<strong>AC</strong>")
            .unwrap_err()
            .contains("複数の段落"));
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            saved
        );
    }

    #[test]
    fn word_save_keeps_paragraph_and_run_properties_when_formatting_another_run() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:p w14:paraId="02020202"><w:pPr><w:ind w:left="333" w:hanging="100"/><w:spacing w:line="360"/><w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t>First</w:t></w:r><w:r><w:rPr><w:i/><w:lang w:val="fr-FR"/></w:rPr><w:t>First</w:t></w:r></w:p>"#,
        );
        let saved = save_word_edit(&path, "First", "<strong>First</strong>").unwrap();
        check_word_namespaces(&saved);
        assert_eq!(
            saved,
            xml.replace(
                "<w:i/></w:rPr><w:t>First",
                r#"<w:b/><w:i/></w:rPr><w:t xml:space="preserve">First"#
            )
        );
        let html = docx_to_html(&path).unwrap();
        assert!(save_word_edit(&path, &html, "")
            .unwrap_err()
            .contains("セクション区切り"));
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            saved
        );
    }

    #[test]
    fn word_save_edits_a_single_cell_without_rebuilding_its_neighbour() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/></w:tblPr><w:tr><w:tc><w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:t>Two</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:tcW w:w="1000"/></w:tcPr><w:p><w:r><w:t>Old</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#,
        );
        let saved = save_word_edit(&path, "Old", "New").unwrap();
        assert_eq!(saved, xml.replace(">Old<", ">New<"));
    }

    #[test]
    fn word_save_matches_edited_headings_across_insertions_and_deletions() {
        let dir = tempfile::tempdir().unwrap();
        let heading = r#"<w:p><w:pPr><w:pStyle w:val="1"/><w:spacing w:line="360"/><w:ind w:firstLine="220"/></w:pPr><w:r><w:rPr><w:lang w:val="ja-JP"/></w:rPr><w:t>第1章</w:t></w:r></w:p>"#;
        let (path, xml) = word_with_header(dir.path(), heading);
        assert_eq!(
            save_word_edit(&path, "<p>第1章", "<p><br></p><p>第2章").unwrap(),
            xml.replace("<w:body>", "<w:body><w:p></w:p>")
                .replace("第1章", "第2章")
        );
        let previous =
            r#"<w:p><w:pPr><w:pStyle w:val="Body"/></w:pPr><w:r><w:t>第1問</w:t></w:r></w:p>"#;
        let (path, xml) = word_with_header(dir.path(), &format!("{previous}{heading}"));
        let html = docx_to_html(&path).unwrap();
        assert_eq!(
            save_word_edit(&path, &html, "<p>第2章</p>").unwrap(),
            xml.replace(previous, "").replace("第1章", "第2章")
        );
    }

    #[test]
    fn word_save_uses_the_live_footnotes_after_deleting_a_reference() {
        use super::super::{
            read_editable_artifact_inner, save_editable_artifact_inner, SaveOptions,
        };
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (path, _) = word_with_header(
            dir.path(),
            r#"<w:p><w:r><w:t>A</w:t><w:footnoteReference w:id="5"/></w:r></w:p><w:p><w:r><w:t>B</w:t></w:r></w:p>"#,
        );
        let source = path.to_string_lossy().into_owned();
        let read = || read_editable_artifact_inner(source.clone()).unwrap();
        let save = |content: String, revision| {
            save_editable_artifact_inner(
                source.clone(),
                "office".to_owned(),
                content,
                SaveOptions {
                    expected_source_revision: revision,
                    ..Default::default()
                },
            )
        };
        let initial = read();
        let edit = initial.content.split_once("</p>").unwrap().1.to_owned();
        assert!(edit.contains("More"));
        let first = save(edit.clone(), Some(initial.source_revision)).unwrap();
        assert!(!read().content.contains("More"));
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            matches!(save(edit.replace("More", "Wrong"), Some(first.source_revision)), Err(e) if e.contains("脚注"))
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let next = edit.replace(">B<", ">BC<");
        save(next.clone(), Some(first.source_revision)).unwrap();
        save(next.replace(">BC<", ">BCD<"), None).unwrap();
        assert!(read().content.contains(">BCD<"));
        assert!(!read_zip_text_entry(&path, "word/document.xml")
            .unwrap()
            .contains("footnoteReference"));
    }

    #[test]
    fn word_save_keeps_aligned_cell_run_properties_and_bookmarks() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:tbl><w:tr><w:tc><w:p><w:pPr><w:jc w:val="center"/><w:ind w:left="720"/></w:pPr><w:bookmarkStart w:id="3" w:name="Name"/><w:r><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="Yu Gothic"/><w:spacing w:val="2"/><w:shd w:fill="FFFF00"/></w:rPr><w:t>太郎</w:t></w:r><w:bookmarkEnd w:id="3"/></w:p></w:tc></w:tr></w:tbl>"#,
        );
        assert_eq!(
            save_word_edit(&path, "太郎", "次郎").unwrap(),
            xml.replace("太郎", "次郎")
        );
    }

    #[test]
    fn word_save_retains_bookmark_boundaries_on_reformat_and_checks_removal_by_id() {
        let dir = tempfile::tempdir().unwrap();
        let start = r#"<w:bookmarkStart w:id="7" w:name="_Toc42"/>"#;
        let end = r#"<w:bookmarkEnd w:id="7"/>"#;
        let (path, _) = word_with_header(
            dir.path(),
            &format!(
                r#"<w:p><w:r><w:t>A</w:t></w:r>{start}<w:r><w:t>BC</w:t></w:r>{end}<w:r><w:t>D</w:t></w:r></w:p>"#
            ),
        );
        let saved = save_word_edit(&path, "ABCD", "<strong>ABC</strong>D").unwrap();
        let (_, tail) = saved.split_once(start).unwrap();
        let (marked, _) = tail.split_once(end).unwrap();
        assert!(marked.contains(">BC</w:t>"));
        assert_eq!(
            docx_to_html(&path)
                .unwrap()
                .replace("</strong><strong>", ""),
            "<p><strong>ABC</strong>D</p>\n"
        );
        let html = docx_to_html(&path).unwrap();
        assert!(!save_word_edit(&path, &html, "")
            .unwrap()
            .contains("bookmark"));
        let (path, xml) = word_with_header(
            dir.path(),
            &format!(
                r#"<w:p>{start}<w:r><w:t>A</w:t></w:r><w:bookmarkEnd w:id="8"/></w:p><w:p>{end}<w:r><w:t>B</w:t></w:r></w:p>"#
            ),
        );
        assert!(save_word_edit(&path, "<p>A</p>", "")
            .unwrap_err()
            .contains("ブックマーク"));
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            xml
        );
    }

    #[test]
    fn word_save_keeps_nested_tables_when_editing_body_and_merged_cells() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:p><w:r><w:t>Body</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Above</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inside</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>Below</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Next</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#,
        );
        let saved = save_word_edit(&path, "Body", "Copy").unwrap();
        assert_eq!(saved, xml.replace("Body", "Copy"));
        let html = docx_to_html(&path).unwrap();
        assert!(html.contains("<td>Above<table>") && html.contains("Below</td><td>Next"));
        let edited = html.replace("Inside", "In").replace("Below", "After");
        assert_eq!(
            save_word_edit(&path, &html, &edited).unwrap(),
            saved.replace("Inside", "In").replace("Below", "After")
        );
        assert_eq!(docx_to_html(&path).unwrap(), edited);
    }

    #[test]
    fn word_save_removes_an_indistinguishable_blank_before_a_break() {
        let dir = tempfile::tempdir().unwrap();
        for part in [
            r#"<w:r><w:br w:type="page"/></w:r>"#,
            r#"<w:r><w:t></w:t><w:br w:type="page"/></w:r>"#,
            "<w:pPr><w:sectPr/></w:pPr>",
        ] {
            let (path, xml) = word_with_header(
                dir.path(),
                &format!("<w:p/><w:p>{part}</w:p><w:p><w:r><w:t>Next</w:t></w:r></w:p>"),
            );
            let saved = save_word_edit(&path, "<p><br></p>", "").unwrap();
            assert_eq!(saved, xml.replacen("<w:p/>", "", 1));
            assert!(save_word_edit(&path, "<p><br></p>", "").is_err());
            assert_eq!(
                read_zip_text_entry(&path, "word/document.xml").unwrap(),
                saved
            );
        }
    }

    #[test]
    fn word_save_edits_ruby_text_but_never_flattens_it_when_formatting() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(dir.path(), "<w:p><w:r><w:ruby><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p>");
        assert!(save_word_edit(&path, "漢字", "<strong>漢字</strong>")
            .unwrap_err()
            .contains("ルビ"));
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            xml
        );
        assert_eq!(
            save_word_edit(&path, "かんじ漢字", "かんし漢詩").unwrap(),
            xml.replace("かんじ", "かんし").replace("漢字", "漢詩")
        );
    }

    #[test]
    fn word_save_edits_both_sides_of_tabs_and_removes_a_complete_line() {
        let dir = tempfile::tempdir().unwrap();
        let line = r#"<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr><w:tabs><w:tab w:val="right" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>氏名</w:t><w:tab/></w:r><w:hyperlink r:id="link"><w:r><w:t>点数</w:t></w:r></w:hyperlink></w:p>"#;
        let (path, xml) = word_with_header(dir.path(), &format!("{line}<w:p/>"));
        let saved = save_word_edit(&path, "氏名 点数", "姓名 得点数").unwrap();
        assert_eq!(saved, xml.replace("氏名", "姓名").replace("点数", "得点数"));
        assert!(save_word_edit(&path, "姓名 得点数", "姓名-得点数")
            .unwrap_err()
            .contains("タブ"));
        assert_eq!(
            save_word_edit(&path, "<p>姓名 得点数</p>", "").unwrap(),
            xml.replace(line, "")
        );
        let (path, xml) = word_with_header(
            dir.path(),
            "<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t></w:r></w:p>",
        );
        assert_eq!(
            save_word_edit(&path, "A B", "B A").unwrap(),
            xml.replace(">A<", ">B<")
                .replacen("<w:tab/><w:t>B", "<w:tab/><w:t>A", 1)
        );
        let html = docx_to_html(&path).unwrap();
        assert!(save_word_edit(&path, &html, "<p><br></p>")
            .unwrap()
            .contains("<w:p></w:p>"));
        let settings = line.split_once("</w:pPr>").unwrap().0;
        let (path, _) = word_with_header(
            dir.path(),
            &format!("{settings}</w:pPr><w:r><w:t>First</w:t></w:r></w:p>"),
        );
        assert!(save_word_edit(&path, "First", "<strong>First</strong>")
            .unwrap()
            .contains(settings));
    }

    #[test]
    fn word_save_compares_text_edits_with_the_same_picture_and_note_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            &format!(
                r#"<w:p><w:r><w:footnoteReference w:id="5"/></w:r></w:p><w:p><w:r>{}<w:drawing><w:txbxContent><w:p><w:r><w:t xml:space="preserve"> Box </w:t></w:r></w:p></w:txbxContent></w:drawing><w:footnoteReference w:id="5"/></w:r><m:oMath><m:r><m:t>42</m:t></m:r></m:oMath><w:ins><w:r><w:t>Old</w:t></w:r></w:ins><w:r><w:t>中</w:t><w:t>End</w:t></w:r></w:p>"#,
                inline_picture("i1", None)
            ),
        );
        let html = docx_to_html(&path).unwrap();
        assert!(html.contains("<sup>2</sup>") && html.contains("<img src="));
        assert!(html.contains(r#"<span class="office-textbox">Box</span>"#));
        let edited = html.replace("Old中End", "New中終");
        let saved = save_word_edit(&path, &html, &edited).unwrap();
        assert_eq!(saved, xml.replace("Old", "New").replace("End", "終"));
        assert_eq!(docx_to_html(&path).unwrap(), edited);
        for (from, to) in [(">42<", ">43<"), ("<sup>2", "<sup>3")] {
            assert!(save_word_edit(&path, from, to).is_err());
            assert_eq!(
                read_zip_text_entry(&path, "word/document.xml").unwrap(),
                saved
            );
        }
    }

    #[test]
    fn word_save_does_not_flatten_a_link_on_a_line_join_or_split() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = "<w:r><w:t>Read</w:t></w:r>";
        let link = r#"<w:hyperlink r:id="link"><w:r><w:t>Me</w:t></w:r></w:hyperlink>"#;
        for (source, after) in [
            (
                format!("<w:p>{prefix}</w:p><w:p>{link}</w:p>"),
                "<p>ReadMe</p>",
            ),
            (format!("<w:p>{prefix}{link}</w:p>"), "<p>Read</p><p>Me</p>"),
        ] {
            let (path, xml) = word_with_header(dir.path(), &source);
            let html = docx_to_html(&path).unwrap();
            assert!(save_word_edit(&path, &html, after)
                .unwrap_err()
                .contains("リンク"));
            assert_eq!(
                read_zip_text_entry(&path, "word/document.xml").unwrap(),
                xml
            );
        }
    }

    #[test]
    fn word_save_edits_the_second_identical_paragraph_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let (path, xml) = word_with_header(
            dir.path(),
            r#"<w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:fldSimple w:instr="PAGE"><w:r><w:t>A</w:t></w:r></w:fldSimple></w:p>"#,
        );
        let html = docx_to_html(&path).unwrap();
        assert_eq!(
            save_word_edit(&path, &html, "<p>A</p><p>B</p>").unwrap(),
            xml.replace(
                ">A</w:t></w:r></w:fldSimple>",
                ">B</w:t></w:r></w:fldSimple>"
            )
        );
    }

    #[test]
    fn word_save_removal_protects_shared_ranges_and_allows_self_contained_objects() {
        let dir = tempfile::tempdir().unwrap();
        let part = format!(
            r#"<w:p><w:bookmarkStart w:id="1" w:name="_GoBack"/><w:r>{}</w:r><m:oMath><m:r><m:t>1</m:t></m:r></m:oMath><w:r><w:ruby><w:rt><w:r><w:t>あ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>亜</w:t></w:r></w:rubyBase></w:ruby></w:r><w:bookmarkEnd w:id="1"/></w:p>"#,
            inline_picture("i1", None)
        );
        let (path, xml) = word_with_header(dir.path(), &format!("{part}<w:p/>"));
        let html = docx_to_html(&path).unwrap();
        assert_eq!(
            save_word_edit(&path, &html, "<p><br></p>").unwrap(),
            xml.replace(&part, "")
        );
        for (tag, reason) in [
            ("fldChar", "フィールド"),
            ("commentRangeStart", "コメント"),
            ("moveToRangeEnd", "変更履歴"),
        ] {
            let (path, xml) = word_with_header(
                dir.path(),
                &format!(r#"<w:p><w:{tag} w:id="1"/><w:r><w:t>Line</w:t></w:r></w:p><w:p/>"#),
            );
            assert!(save_word_edit(&path, "<p>Line</p>", "")
                .unwrap_err()
                .contains(reason));
            assert_eq!(
                read_zip_text_entry(&path, "word/document.xml").unwrap(),
                xml
            );
        }
    }

    #[test]
    fn word_save_preserves_untouched_paragraphs_and_cells() {
        use super::super::{
            read_editable_artifact_inner, save_editable_artifact_inner, SaveOptions,
        };

        // Read the actual saved paragraphs (including each cell) independently of the preview.
        fn paragraphs(xml: &str) -> Vec<String> {
            let mut reader = Reader::from_str(xml);
            let mut result = Vec::new();
            let mut text = String::new();
            loop {
                match reader.read_event().unwrap() {
                    Event::Start(tag) if tag.name().as_ref() == b"w:t" => {
                        let raw = reader.read_text(tag.name()).unwrap();
                        text.push_str(&quick_xml::escape::unescape(&raw).unwrap());
                    }
                    Event::End(tag) if tag.name().as_ref() == b"w:p" => {
                        result.push(std::mem::take(&mut text));
                    }
                    Event::Eof => return result,
                    _ => {}
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let xml = word_document(
            r#"<w:p><w:r><w:rPr><w:b/><w:rFonts w:ascii="A&amp;B&#26085;"/></w:rPr><w:t>Q&amp;A</w:t></w:r></w:p>
            <w:p><w:r><w:t>x &lt; 3 かつ y &gt; 2</w:t></w:r></w:p>
            <w:p><w:r><w:t xml:space="preserve">&#32;&quot;&#26085;&apos;&#x65E5;&#13;&amp;lt; </w:t></w:r></w:p>
            <w:tbl><w:tr>
              <w:tc><w:p><w:r><w:t>a &amp; b</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t xml:space="preserve"> &#x65E5;&#26085; &lt; </w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>&#160;</w:t></w:r></w:p></w:tc>
            </w:tr></w:tbl>"#,
        );
        let path = office_file(
            dir.path(),
            "edit.docx",
            &[("word/document.xml", xml.as_bytes())],
        );
        let source = read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
        let edited = source.content.replacen("2</p>", "2追記</p>", 1);
        let mut expected = paragraphs(&xml);
        expected[1].push_str("追記");
        save_editable_artifact_inner(
            source.source_path,
            source.source_kind,
            edited,
            SaveOptions::default(),
        )
        .unwrap();

        let saved = read_zip_text_entry(&path, "word/document.xml").unwrap();
        assert_eq!(paragraphs(&saved), expected);
        assert!(saved.contains(r#"w:ascii="A&amp;B&#26085;""#));
        let reopened = docx_to_html(&path).unwrap();
        assert!(reopened.contains("font-family:'A&amp;B日'"));
        assert!(reopened.contains("<strong>Q&amp;A</strong>"));
        assert!(reopened.contains("<td>a &amp; b</td><td> 日日 &lt; </td><td></td>"));
    }

    #[test]
    fn openpyxl_numeric_references_show_japanese_in_inline_cells() {
        // Rows from a worksheet serialized by openpyxl, without styles or column widths.
        let sheet = br#"<worksheet><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>&#22238;</t></is></c>
            <c r="B1" t="inlineStr"><is><t>&#31185;&#30446;</t></is></c>
            <c r="C1" t="inlineStr"><is><t>&#30452;&#12375;</t></is></c>
            <c r="D1" t="inlineStr"><is><t>&#26399;&#26085;</t></is></c></row>
            <row r="2"><c r="A2" t="n"><v>1</v></c>
            <c r="B2" t="inlineStr"><is><t>&#22269;&#35486;</t></is></c></row>
            </sheetData></worksheet>"#;
        let html = xlsx_preview(&[("xl/worksheets/sheet1.xml", sheet)]);
        assert!(html.contains("<tr><td>回</td><td>科目</td><td>直し</td><td>期日</td></tr>"));
        assert!(html.contains("<tr><td>1</td><td>国語</td></tr>"));
    }

    #[test]
    fn excel_decodes_shared_and_inline_runs_phonetics_and_cached_values_once() {
        let strings = br#"<sst><si><r><t>Q&amp;A </t></r><r><t>&#x65E5;</t></r>
            <rPh sb="4" eb="5"><t>&#x30CB;&#x30C1;</t></rPh></si></sst>"#;
        let sheet = br#"<worksheet><sheetData><row>
            <c t="&#115;"><v>&#48;</v></c>
            <c t="inlineStr"><is><t>&#26085;</t><rPh sb="0" eb="1"><t>&#12491;&#12481;</t></rPh></is></c>
            <c t="str"><v>x &lt; 3 &amp; y &gt; 2 &amp;lt; &quot;&apos;</v></c>
            </row></sheetData></worksheet>"#;
        let html = xlsx_preview(&[
            ("xl/sharedStrings.xml", strings),
            ("xl/worksheets/sheet1.xml", sheet),
        ]);
        assert!(html.contains("Q&amp;A 日"));
        assert_eq!(html.matches("ニチ").count(), 2);
        assert!(html.contains("<td>x &lt; 3 &amp; y &gt; 2 &amp;lt; &quot;&#39;</td>"));
    }

    #[test]
    fn word_save_preserves_revisions_and_protects_deleted_text_and_footnotes() {
        let xml = word_document(
            r#"<w:p><w:del><w:r><w:delText>1 &lt; 2</w:delText></w:r></w:del>
            <w:ins><w:r><w:t>3 &gt; 2 &amp; &#26085;</w:t></w:r></w:ins>
            <w:r><w:footnoteReference w:id="&#50;"/></w:r></w:p>"#,
        );
        let notes = br#"<w:footnotes xmlns:w="w">
            <w:footnote w:id="1"><w:p><w:r><w:t>unused</w:t></w:r></w:p></w:footnote>
            <w:footnote w:id="2"><w:p><w:r><w:t>Q&amp;A &#x65E5;</w:t></w:r></w:p></w:footnote>
            </w:footnotes>"#;
        let dir = tempfile::tempdir().unwrap();
        let path = office_file(
            dir.path(),
            "notes.docx",
            &[
                ("word/document.xml", xml.as_bytes()),
                ("word/footnotes.xml", notes),
            ],
        );
        let html = office_document_body_html(&path).unwrap();
        assert!(html.contains("text-decoration:line-through"));
        assert!(html.contains("1 &lt; 2"));
        assert!(html.contains("3 &gt; 2 &amp; 日"));
        assert!(html.contains("Q&amp;A 日"));
        assert!(!html.contains("unused"));
        assert!(save_word_edit(&path, "1 &lt; 2", "0 &lt; 2").is_err());
        assert_eq!(
            read_zip_text_entry(&path, "word/document.xml").unwrap(),
            xml
        );
        let saved = save_word_edit(&path, "3 &gt; 2", "4 &gt; 2").unwrap();
        assert_eq!(
            saved,
            xml.replace("3 &gt; 2 &amp; &#26085;", "4 &gt; 2 &amp; 日")
        );
    }

    #[test]
    fn slide_and_its_own_speaker_notes_keep_references() {
        let slide = br#"<p:sld xmlns:p="p" xmlns:a="a">
            <a:p><a:r><a:t>Q&amp;A &lt;&#26085;&gt;</a:t></a:r></a:p></p:sld>"#;
        let rels = br#"<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide&#51;.xml"/></Relationships>"#;
        let notes = br#"<p:notes xmlns:p="p" xmlns:a="a">
            <p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>&quot;&#x65E5;&quot; &amp; A</a:t></a:r></a:p></p:txBody></p:sp>
            <p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:fld><a:t>placeholder</a:t></a:fld></a:p></p:txBody></p:sp>
            </p:notes>"#;
        let dir = tempfile::tempdir().unwrap();
        let path = office_file(
            dir.path(),
            "notes.pptx",
            &[
                ("ppt/slides/slide1.xml", slide),
                ("ppt/slides/_rels/slide1.xml.rels", rels),
                ("ppt/notesSlides/notesSlide3.xml", notes),
            ],
        );
        let html = office_document_body_html(&path).unwrap();
        assert!(html.contains("<p>Q&amp;A &lt;日&gt;</p>"));
        assert!(html.contains("&quot;日&quot; &amp; A"));
        assert!(!html.contains("placeholder"));
    }

    #[test]
    fn picture_references_and_descriptions_decode_xml_attributes_once() {
        let picture = anchored_picture(
            "rId&#50;",
            None,
            Some("&quot;Q&amp;A&apos; &lt;&#x65E5;&gt;"),
        );
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(&picture),
            &relationships(&[("rId2", "../media/a&amp;b.png", false)]),
            &[("xl/media/a&b.png", PNG_BYTES)],
        );
        assert!(html.contains(r#"alt="&quot;Q&amp;A&#39; &lt;日&gt;""#));
    }

    #[test]
    fn a_slide_picture_is_rendered_next_to_its_text() {
        let dir = tempfile::tempdir().unwrap();
        let slide = r#"<p:sld xmlns:a="a" xmlns:p="p" xmlns:r="r"><p:cSld>
            <p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId3"/></a:blipFill></p:bgPr></p:bg>
            <p:spTree>
              <p:pic><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>
              <p:sp><p:txBody><a:p><a:r><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>
            </p:spTree></p:cSld></p:sld>"#;
        let rels = relationships(&[
            ("rId2", "../media/photo.png", false),
            ("rId3", "../media/wallpaper.png", false),
        ]);
        let path = office_file(
            dir.path(),
            "deck.pptx",
            &[
                ("ppt/slides/slide1.xml", slide.as_bytes()),
                ("ppt/slides/_rels/slide1.xml.rels", rels.as_bytes()),
                ("ppt/media/photo.png", PNG_BYTES),
                ("ppt/media/wallpaper.png", PNG_BYTES),
            ],
        );

        let html = office_document_body_html(&path).expect("the preview is produced");

        assert!(
            html.contains("<p class=\"slide-figure\"><img src=\"data:image/png;base64,"),
            "{html}"
        );
        assert!(html.contains("<p>Title</p>"), "{html}");
        // The background fill is not slide content; drawing it on every slide
        // would bury the text and spend the picture budget on wallpaper.
        assert_eq!(html.matches("<img").count(), 1, "{html}");
    }

    #[test]
    fn a_relationship_the_body_never_names_is_not_read_at_all() {
        let document = word_document(&format!(
            "<w:p><w:r>{}</w:r></w:p>",
            inline_picture("rId4", None)
        ));
        let rels = relationships(&[
            ("rId4", "media/used.png", false),
            ("rId5", "media/orphan.png", false),
        ]);
        let mut archive = ZipArchive::new(Cursor::new(office_zip(&[
            ("word/document.xml", document.as_bytes()),
            ("word/_rels/document.xml.rels", rels.as_bytes()),
            ("word/media/used.png", PNG_BYTES),
            ("word/media/orphan.png", &[7u8; 4096]),
        ])))
        .unwrap();

        let mut budget = MediaBudget::default();
        let media = collect_part_media(&mut archive, "word/document.xml", &document, &mut budget);

        assert!(media.images.contains_key("rId4"));
        assert!(!media.images.contains_key("rId5"));
        assert_eq!(budget.used_bytes, PNG_BYTES.len());
    }

    #[test]
    fn a_picture_two_slides_share_is_encoded_once() {
        let slide = r#"<p:sld xmlns:a="a" xmlns:p="p" xmlns:r="r"><p:cSld><p:spTree>
            <p:pic><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>
            </p:spTree></p:cSld></p:sld>"#;
        let rels = relationships(&[("rId2", "../media/photo.png", false)]);
        let mut archive = ZipArchive::new(Cursor::new(office_zip(&[
            ("ppt/slides/slide1.xml", slide.as_bytes()),
            ("ppt/slides/slide2.xml", slide.as_bytes()),
            ("ppt/slides/_rels/slide1.xml.rels", rels.as_bytes()),
            ("ppt/slides/_rels/slide2.xml.rels", rels.as_bytes()),
            ("ppt/media/photo.png", PNG_BYTES),
        ])))
        .unwrap();

        let mut budget = MediaBudget::default();
        let first = collect_part_media(&mut archive, "ppt/slides/slide1.xml", slide, &mut budget);
        let after_first = budget.used_bytes;
        let second = collect_part_media(&mut archive, "ppt/slides/slide2.xml", slide, &mut budget);

        assert_eq!(after_first, PNG_BYTES.len());
        // A deck puts one logo on every slide; charging it per slide would
        // turn the later slides into placeholders.
        assert_eq!(budget.used_bytes, after_first);
        for media in [first, second] {
            assert!(
                matches!(media.images.get("rId2"), Some(MediaImage::Ready(_))),
                "both slides still show the picture"
            );
        }
    }

    /// One sheet of one cell, before any picture is added to it.
    const PLAIN_SHEET_HTML: &str = "<section class=\"sheet\"><h2>シート 1</h2><table><tbody>\n<tr><td>42</td></tr>\n</tbody></table>\n</section>\n";

    #[test]
    fn a_sheet_reaches_its_drawing_through_its_own_relationships() {
        let sheet = worksheet(r#"<legacyDrawing r:id="rId8"/><drawing r:id="rId1"/>"#);
        let rels = sheet_relationships("rId1", "../drawings/drawing1.xml");

        assert_eq!(
            xlsx_drawing_part_names("xl/worksheets/sheet1.xml", &sheet, &rels),
            vec!["xl/drawings/drawing1.xml".to_string()]
        );
        // The printer settings sit in the same `.rels` and are not a drawing,
        // and the shapes behind cell comments are not `<drawing>` either.
        assert!(xlsx_drawing_part_names(
            "xl/worksheets/sheet1.xml",
            &worksheet(r#"<drawing r:id="rId9"/>"#),
            &rels
        )
        .is_empty());
        let no_drawing = worksheet("");
        assert!(xlsx_drawing_part_names("xl/worksheets/sheet1.xml", &no_drawing, &rels).is_empty());
    }

    #[test]
    fn a_sheet_picture_is_rendered_after_the_sheet_table() {
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(&anchored_picture("rId2", None, None)),
            &relationships(&[("rId2", "../media/photo.png", false)]),
            &[("xl/media/photo.png", PNG_BYTES)],
        );

        let expected = format!(
            "<p class=\"sheet-figure\"><img src=\"data:image/png;base64,{}\" alt=\"\"></p>",
            base64_encode(PNG_BYTES)
        );
        assert!(html.contains(&expected), "{html}");
        // The preview has no grid to hang a picture on, so the pictures come
        // after the table rather than at the cell the anchor names.
        let table_end = html.find("</table>").expect("the sheet table");
        let picture = html.find("<img").expect("the picture");
        assert!(table_end < picture, "{html}");
        assert!(!html.contains("media-missing"), "{html}");
        // No `<xdr:ext>`, so the picture is left to the stylesheet even though
        // the shape carries sizes of its own further down.
        assert!(!html.contains("width="), "{html}");
    }

    #[test]
    fn an_anchor_extent_becomes_a_pixel_width_and_height() {
        let extent = Some(r#"<xdr:ext cx="952500" cy="476250"/>"#);
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(&anchored_picture("rId2", extent, None)),
            &relationships(&[("rId2", "../media/photo.png", false)]),
            &[("xl/media/photo.png", PNG_BYTES)],
        );

        // 952500 EMU / 9525 = 100 px, 476250 EMU / 9525 = 50 px.
        assert!(html.contains("width=\"100\" height=\"50\""), "{html}");
    }

    #[test]
    fn an_anchor_that_holds_a_group_of_pictures_keeps_its_size_off_them() {
        let drawing = excel_drawing(&format!(
            r#"<xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col></xdr:from><xdr:ext cx="952500" cy="476250"/><xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="7" name="Group 6" descr="the group"/></xdr:nvGrpSpPr>{}{}</xdr:grpSp><xdr:clientData/></xdr:oneCellAnchor>"#,
            picture_shape("rId2", Some("the first picture")),
            picture_shape("rId3", None)
        ));

        let figures = xlsx_drawing_xml_to_figures(&drawing);

        assert_eq!(figures.len(), 2);
        // The extent is the size of the group, not of either picture in it.
        assert!(figures.iter().all(|figure| figure.size.is_none()));
        assert_eq!(figures[0].alt, "the first picture");
        // The description belongs to the shape that carries it, so it does not
        // carry over to the next picture or come down from the group.
        assert_eq!(figures[1].alt, "");
    }

    #[test]
    fn a_picture_description_becomes_the_alt_text() {
        let picture = anchored_picture("rId2", None, Some("第1四半期の売上"));
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(&picture),
            &relationships(&[("rId2", "../media/photo.png", false)]),
            &[("xl/media/photo.png", PNG_BYTES)],
        );

        assert!(html.contains("alt=\"第1四半期の売上\">"), "{html}");
    }

    #[test]
    fn a_sheet_picture_that_cannot_be_shown_leaves_a_visible_note() {
        // A format no webview paints, and a reference the drawing's `.rels`
        // does not answer.
        let anchors = format!(
            "{}{}",
            anchored_picture("rId2", None, None),
            anchored_picture("rId7", None, None)
        );
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(&anchors),
            &relationships(&[("rId2", "../media/diagram.emf", false)]),
            &[("xl/media/diagram.emf", b"not a web image")],
        );

        assert!(html.contains("未対応の形式 .emf"), "{html}");
        assert!(html.contains("参照先が見つかりません"), "{html}");
        assert!(!html.contains("<img"), "{html}");
        assert_eq!(html.matches("media-missing").count(), 2, "{html}");
    }

    #[test]
    fn a_picture_two_sheets_share_is_encoded_once() {
        let drawing = excel_drawing(&anchored_picture("rId2", None, None));
        let rels = relationships(&[("rId2", "../media/photo.png", false)]);
        let first_part = "xl/drawings/drawing1.xml";
        let second_part = "xl/drawings/drawing2.xml";
        let mut archive = ZipArchive::new(Cursor::new(office_zip(&[
            (first_part, drawing.as_bytes()),
            (second_part, drawing.as_bytes()),
            (DRAWING_RELS_PART, rels.as_bytes()),
            ("xl/drawings/_rels/drawing2.xml.rels", rels.as_bytes()),
            ("xl/media/photo.png", PNG_BYTES),
        ])))
        .unwrap();

        let mut budget = MediaBudget::default();
        let first = collect_part_media(&mut archive, first_part, &drawing, &mut budget);
        let after_first = budget.used_bytes;
        let second = collect_part_media(&mut archive, second_part, &drawing, &mut budget);

        assert_eq!(after_first, PNG_BYTES.len());
        // One workbook, one budget: a logo on every sheet is charged once.
        assert_eq!(budget.used_bytes, after_first);
        for media in [first, second] {
            assert!(
                matches!(media.images.get("rId2"), Some(MediaImage::Ready(_))),
                "both sheets still show the picture"
            );
        }
    }

    #[test]
    fn a_picture_on_two_sheets_is_shown_on_both() {
        let sheet_one = worksheet(r#"<drawing r:id="rId1"/>"#);
        let sheet_two = worksheet(r#"<drawing r:id="rId4"/>"#);
        let rels_one = sheet_relationships("rId1", "../drawings/drawing1.xml");
        let rels_two = sheet_relationships("rId4", "../drawings/drawing2.xml");
        let drawing = excel_drawing(&anchored_picture("rId2", None, None));
        let rels = relationships(&[("rId2", "../media/photo.png", false)]);
        let html = xlsx_preview(&[
            ("xl/worksheets/sheet1.xml", sheet_one.as_bytes()),
            ("xl/worksheets/sheet2.xml", sheet_two.as_bytes()),
            (SHEET_RELS_PART, rels_one.as_bytes()),
            ("xl/worksheets/_rels/sheet2.xml.rels", rels_two.as_bytes()),
            ("xl/drawings/drawing1.xml", drawing.as_bytes()),
            ("xl/drawings/drawing2.xml", drawing.as_bytes()),
            (DRAWING_RELS_PART, rels.as_bytes()),
            ("xl/drawings/_rels/drawing2.xml.rels", rels.as_bytes()),
            ("xl/media/photo.png", PNG_BYTES),
        ]);

        assert_eq!(html.matches("<img").count(), 2, "{html}");
        assert!(!html.contains("media-missing"), "{html}");
    }

    #[test]
    fn a_sheet_of_charts_adds_nothing_to_its_table() {
        // A chart is drawn from the workbook's numbers rather than stored as a
        // picture, so there is nothing to embed and nothing to stand in for it.
        let chart = r#"<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>2</xdr:row></xdr:from><xdr:to><xdr:col>6</xdr:col><xdr:row>18</xdr:row></xdr:to><xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="5400000" cy="3000000"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="c" r:id="rId2"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>"#;
        let chart_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>"#;
        let html = xlsx_picture_preview(
            &worksheet(r#"<drawing r:id="rId1"/>"#),
            &sheet_relationships("rId1", "../drawings/drawing1.xml"),
            &excel_drawing(chart),
            chart_rels,
            &[],
        );

        assert_eq!(html, PLAIN_SHEET_HTML);
    }

    #[test]
    fn a_workbook_without_pictures_is_unchanged() {
        let sheet = worksheet("");
        let html = xlsx_preview(&[("xl/worksheets/sheet1.xml", sheet.as_bytes())]);

        assert_eq!(html, PLAIN_SHEET_HTML);
    }

    #[tokio::test]
    async fn broken_office_files_keep_read_errors_in_diagnostics_only() {
        let dir = tempfile::tempdir().unwrap();
        let sheet = dir.path().join("broken.xlsx");
        std::fs::write(&sheet, b"PK\x03\x04").unwrap();
        let doc = office_file(dir.path(), "incomplete.docx", &[]);
        let slides = office_file(
            dir.path(),
            "invalid.pptx",
            &[("ppt/slides/slide-private.xml", b"\xff")],
        );
        let message = "資料の内容を読み取れなかった。上の「既定のアプリで開く」を押す。";

        crate::diag::with_test_dir(dir.path().to_path_buf(), async {
            for path in [&sheet, &doc, &slides] {
                let html = office_to_static_html(path);
                let (_, body) = html.split_once(r#"<main class="office-preview">"#).unwrap();
                let (body, _) = body.split_once("</main>").unwrap();
                assert_eq!(body, format!(r#"<p class="office-empty">{message}</p>"#));
            }
            assert_eq!(docx_to_html(&doc).unwrap_err(), message);
            assert_eq!(read_zip_text_entry(&doc, "word/document.xml").unwrap_err(), message);
        })
        .await;

        let log = std::fs::read_to_string(dir.path().join("diag.log")).unwrap();
        assert!(log.contains("Failed to read Office archive"));
        assert!(log.contains("Office entry not found"));
        assert!(log.contains("Failed to read Office XML"));
        assert!(!log.contains("slide-private"));
    }

    #[test]
    fn the_preview_stylesheet_carries_the_picture_rules() {
        let dir = tempfile::tempdir().unwrap();
        let path = office_file(
            dir.path(),
            "report.docx",
            &[(
                "word/document.xml",
                word_document(r#"<w:p><w:r><w:t>Hello</w:t></w:r></w:p>"#).as_bytes(),
            )],
        );

        let html = office_to_static_html(&path);

        assert!(
            html.contains(".office-preview img{max-width:100%;height:auto"),
            "{html}"
        );
        assert!(html.contains(".office-preview .media-missing{"), "{html}");
    }
}
