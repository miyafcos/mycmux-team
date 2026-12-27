//! Preserve Word markup that has no editable HTML equivalent.

mod lines;
mod paragraphs;
#[cfg(test)]
mod random_edits;
#[cfg(test)]
mod real_files;
#[cfg(test)]
mod tests;
mod text;

use super::{
    docx_paragraph_format_from_node, docx_paragraph_style, docx_paragraph_xml, docx_table_xml,
    element_name, html_attr, xml_attr_value, xml_local_name, DocxParagraphFormat, MediaMap,
    DOCX_EMPTY_HTML,
};
use kuchikiki::traits::TendrilSink;
use kuchikiki::{NodeData, NodeRef};
use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::ops::Range;

const STRUCTURE_ERROR: &str =
    "元の段落や表を特定できないため、保存できません。上の「既定のアプリで開く」を押してください。";

fn feature_error(feature: &str) -> String {
    format!("変更した段落や表に{feature}があるため、保存できません。上の「既定のアプリで開く」を押してください。")
}

// read_to_end skips nested matches (in particular paragraphs inside tables and
// text boxes). Offsets let us copy even whitespace and entity spelling verbatim.
fn ranges(xml: &str, names: &[&[u8]]) -> Result<Vec<Range<usize>>, String> {
    matching_ranges(xml, |name| names.contains(&name))
}

fn matching_ranges(
    xml: &str,
    matches: impl Fn(&[u8]) -> bool,
) -> Result<Vec<Range<usize>>, String> {
    // quick-xml strips a UTF-8 BOM before counting bytes.
    let input = xml.strip_prefix('\u{feff}').unwrap_or(xml);
    let offset = xml.len() - input.len();
    let mut reader = Reader::from_str(input);
    let mut result = Vec::new();
    loop {
        let start = reader.buffer_position() as usize;
        match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
            // The preview reads only the first copy of alternate content.
            Event::Start(tag) if xml_local_name(tag.name().as_ref()) == b"Fallback" => {
                reader
                    .read_to_end(tag.name())
                    .map_err(|_| STRUCTURE_ERROR)?;
                continue;
            }
            Event::Start(tag) if matches(tag.name().as_ref()) => {
                reader
                    .read_to_end(tag.name())
                    .map_err(|_| STRUCTURE_ERROR)?;
            }
            Event::Empty(tag) if matches(tag.name().as_ref()) => {}
            Event::Eof => return Ok(result),
            _ => continue,
        }
        result.push(offset + start..offset + reader.buffer_position() as usize);
    }
}

// These ranges can extend beyond the paragraph being replaced or removed.
fn shared_feature(name: &[u8]) -> Option<&'static str> {
    Some(match name {
        b"fldSimple" | b"fldChar" | b"instrText" | b"delInstrText" => "フィールド",
        b"commentReference" | b"commentRangeStart" | b"commentRangeEnd" => "コメント",
        b"ins"
        | b"del"
        | b"moveFrom"
        | b"moveTo"
        | b"moveFromRangeStart"
        | b"moveFromRangeEnd"
        | b"moveToRangeStart"
        | b"moveToRangeEnd"
        | b"customXmlInsRangeStart"
        | b"customXmlInsRangeEnd"
        | b"customXmlDelRangeStart"
        | b"customXmlDelRangeEnd"
        | b"customXmlMoveFromRangeStart"
        | b"customXmlMoveFromRangeEnd"
        | b"customXmlMoveToRangeStart"
        | b"customXmlMoveToRangeEnd" => "変更履歴",
        b"pPrChange" | b"rPrChange" | b"tblPrChange" | b"trPrChange" | b"tcPrChange"
        | b"sectPrChange" | b"tblGridChange" | b"cellIns" | b"cellDel" | b"cellMerge" => "変更履歴",
        _ => return None,
    })
}

fn check_shared_range(name: &[u8]) -> Result<(), String> {
    match shared_feature(name) {
        Some(feature) => Err(feature_error(feature)),
        None => Ok(()),
    }
}

// Count each kind separately. A second bookmark start cannot compensate for
// a lost end, and a section in one edit cannot mask a loss in another.
fn check_features(before: &str, after: &str) -> Result<(), String> {
    let mut counts = std::collections::BTreeMap::new();
    for (xml, delta) in [(before, 1i64), (after, -1)] {
        let mut reader = Reader::from_str(xml);
        loop {
            let tag = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
                Event::Start(tag) | Event::Empty(tag) => tag,
                Event::Eof => break,
                _ => continue,
            };
            let qname = tag.name();
            let name = xml_local_name(qname.as_ref());
            let feature = match name {
                b"hyperlink" => "リンク",
                b"footnoteReference" => "脚注",
                b"endnoteReference" => "文末脚注",
                b"ruby" => "ルビ",
                b"oMath" | b"oMathPara" => "数式",
                b"drawing" | b"pict" | b"shape" | b"blip" | b"imagedata" => "画像や図形",
                b"object" | b"altChunk" | b"AlternateContent" | b"OLEObject" => "埋め込みの資料",
                b"bookmarkStart" | b"bookmarkEnd" => "ブックマーク",
                b"numPr" => "段落番号",
                b"br" if xml_attr_value(&tag, b"type").is_some_and(|k| k != "textWrapping") => {
                    "改ページや段区切り"
                }
                b"sectPr" => "セクション区切り",
                _ => match shared_feature(name) {
                    Some(feature) => feature,
                    None => continue,
                },
            };
            let kind = if name == b"br" {
                xml_attr_value(&tag, b"type")
            } else {
                None
            };
            *counts.entry((feature, name.to_vec(), kind)).or_insert(0) += delta;
        }
    }
    if let Some(((feature, _, _), _)) = counts.iter().find(|(_, n)| **n > 0) {
        return Err(feature_error(feature));
    }
    Ok(())
}

fn inline_feature(name: &[u8]) -> Option<&'static str> {
    Some(match name {
        b"oMath" | b"oMathPara" => "数式",
        b"tab" | b"tabs" | b"ptab" => "タブ",
        b"footnoteReference" => "脚注",
        b"endnoteReference" => "文末脚注",
        b"drawing" | b"pict" => "画像や図形",
        b"object" | b"altChunk" | b"AlternateContent" => "埋め込みの資料",
        b"sym" | b"noBreakHyphen" | b"softHyphen" => "特殊文字",
        b"ruby" => "ルビ",
        b"sdt" => "入力欄",
        _ => return None,
    })
}

fn check_edit(xml: &str) -> Result<(), String> {
    let rebuild_table = xml.starts_with("<w:tbl");
    let mut seen_table = false;
    let mut reader = Reader::from_str(xml);
    let mut cell_paragraphs = 0;
    loop {
        let tag = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
            // Numbering and tab stops survive in the original pPr.
            Event::Start(tag) if !rebuild_table && tag.name().as_ref() == b"w:pPr" => {
                reader
                    .read_to_end(tag.name())
                    .map_err(|_| STRUCTURE_ERROR)?;
                continue;
            }
            Event::Start(tag) | Event::Empty(tag) => tag,
            Event::Eof => return Ok(()),
            _ => continue,
        };
        let qname = tag.name();
        let name = xml_local_name(qname.as_ref());
        if let Some(feature) = shared_feature(name).or_else(|| inline_feature(name)) {
            return Err(feature_error(feature));
        }
        let feature = match name {
            b"tbl" if seen_table || !rebuild_table => "入れ子の表",
            b"tbl" => {
                seen_table = true;
                continue;
            }
            b"numPr" if rebuild_table => "段落番号",
            b"gridSpan" | b"vMerge" | b"hMerge" if rebuild_table => "結合したセル",
            b"hyperlink" => "リンク",
            b"br" if xml_attr_value(&tag, b"type").is_some_and(|kind| kind != "textWrapping") => {
                "改ページや段区切り"
            }
            b"tc" => {
                cell_paragraphs = 0;
                continue;
            }
            b"p" => {
                cell_paragraphs += 1;
                if cell_paragraphs <= 1 {
                    continue;
                }
                "複数の段落を含むセル"
            }
            _ => continue,
        };
        return Err(feature_error(feature));
    }
}

#[derive(Clone)]
struct Block {
    line: Option<usize>,
    node: NodeRef,
    html: String,
    format: DocxParagraphFormat,
    list_item: bool,
}

impl Block {
    fn is_table(&self) -> bool {
        self.html.starts_with("<table")
    }

    fn xml(&self) -> Result<String, String> {
        // Pictures or MathML pasted into a previously plain paragraph cannot
        // be encoded by the inline text writer either.
        if self.node.select_first("img").is_ok() {
            return Err(feature_error("画像や図形"));
        }
        if self.node.select_first("math").is_ok() {
            return Err(feature_error("数式"));
        }
        if self.node.select_first("table table").is_ok() {
            return Err(feature_error("入れ子の表"));
        }
        if self.is_table() {
            docx_table_xml(&self.node).ok_or_else(|| STRUCTURE_ERROR.into())
        } else {
            Ok(docx_paragraph_xml(&self.node, &self.format))
        }
    }
}

const LINE: &str = "data-mycmux-line";

pub(super) fn numbered_html(fragment: &str, lines: Option<&[Option<usize>]>) -> String {
    let (body, notes) = blocks(fragment);
    if body.is_empty() {
        return fragment.to_owned();
    }
    let lines = lines.filter(|v| v.len() == body.len());
    let mut html = String::with_capacity(fragment.len());
    for (i, block) in body.into_iter().enumerate() {
        if let (Some(id), NodeData::Element(el)) =
            (lines.map_or(Some(i), |v| v[i]), block.node.data())
        {
            el.attributes.borrow_mut().insert(LINE, id.to_string());
        }
        html.push_str(&block.node.to_string());
        html.push('\n');
    }
    for note in notes {
        html.push_str(&note);
        html.push('\n');
    }
    html
}

fn html_body(fragment: &str) -> NodeRef {
    // HTML5 auto-closes a p before a list or div, inventing two empty lines.
    // Keep the browser's editable wrapper intact until we visit its children.
    let mut html = String::from("<!doctype html><html><body>");
    for part in fragment.split_inclusive("</p>") {
        if let Some(i) = part.rfind("<p") {
            let p = &part[i..];
            if p.ends_with("</p>")
                && (p.starts_with("<p ") || p.starts_with("<p>"))
                && ["<ul", "<ol", "<div", "<blockquote", "<table"]
                    .iter()
                    .any(|tag| p.contains(*tag))
            {
                html.push_str(&part[..i]);
                html.push_str("<div");
                html.push_str(&p[2..p.len() - 4]);
                html.push_str("</div>");
                continue;
            }
        }
        html.push_str(part);
    }
    html.push_str("</body></html>");
    let document = kuchikiki::parse_html().one(html).document_node;
    document.select_first("body").unwrap().as_node().clone()
}

fn push_block(
    content: &mut Vec<Block>,
    node: NodeRef,
    mut line: Option<usize>,
    format: DocxParagraphFormat,
) {
    // The preview exposes the label, not the hyperlink wrapper. WebKit
    // can also carry the previous paragraph's alignment onto inline spans.
    let mut unwrap = Vec::new();
    for child in node.inclusive_descendants() {
        let NodeData::Element(el) = child.data() else {
            continue;
        };
        let mut attrs = el.attributes.borrow_mut();
        if let Some(value) = attrs.get(LINE) {
            line = line.or_else(|| value.parse().ok());
            attrs.remove(LINE);
        }
        let name = el.name.local.as_ref();
        if matches!(name, "td" | "th") {
            if let Some(align) = attrs
                .get("style")
                .filter(|s| !s.trim_end_matches(';').contains(';'))
                .and_then(|s| super::html_style_property(s, "text-align"))
                .and_then(|v| super::normalize_alignment(&v))
            {
                attrs.insert("style", format!("text-align:{align};"));
            }
        }
        if matches!(
            name,
            "span" | "sup" | "sub" | "strong" | "em" | "b" | "i" | "a" | "font"
        ) && attrs
            .get("style")
            .is_some_and(|s| s.starts_with("text-align:") && !s.trim_end_matches(';').contains(';'))
        {
            attrs.remove("style");
            if name == "span" && attrs.map.is_empty() {
                unwrap.push(child.clone());
            }
        }
        if name == "a" {
            unwrap.push(child.clone());
        }
    }
    for child in unwrap {
        for inner in child.children().collect::<Vec<_>>() {
            child.insert_before(inner);
        }
        child.detach();
    }
    if format.alignment.is_some() || format.indent_twips.is_some() {
        node.as_element()
            .unwrap()
            .attributes
            .borrow_mut()
            .insert("style", docx_paragraph_style(&format));
    }
    let mut html = node.to_string();
    if html.contains('\r') {
        html = html.replace("\r\n", "\n").replace('\r', "\n");
    }
    if html != DOCX_EMPTY_HTML {
        content.push(Block {
            node,
            html,
            line,
            format,
            list_item: false,
        });
    }
}

fn paragraph(node: &NodeRef) -> NodeRef {
    let mut name = node.as_element().unwrap().name.clone();
    name.local = "p".into();
    NodeRef::new_element(name, [])
}

fn is_block(node: &NodeRef) -> bool {
    let Some(el) = node.as_element() else {
        return false;
    };
    match el.name.local.as_ref() {
        "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => true,
        "table" | "blockquote" | "ul" | "ol" | "li" => true,
        "section" | "article" | "main" | "aside" => true,
        _ => false,
    }
}

// Tables stay intact for splicing. Their rows and cells are compared separately.
fn blocks(fragment: &str) -> (Vec<Block>, Vec<String>) {
    fn visit(
        result: &mut (Vec<Block>, Vec<String>),
        node: NodeRef,
        parent: &DocxParagraphFormat,
        inherited: Option<usize>,
        in_list: bool,
        mut prefix: Option<String>,
    ) {
        let name = element_name(&node).unwrap_or_default();
        if name == "aside" {
            result.1.push(node.to_string());
            return;
        }
        let heading = match name.as_str() {
            "h1" => Some("Heading1"),
            "h2" => Some("Heading2"),
            "h3" | "h4" | "h5" | "h6" => Some("Heading3"),
            _ => None,
        };
        let line = html_attr(&node, LINE)
            .and_then(|s| s.parse().ok())
            .or(inherited);
        let list = matches!(name.as_str(), "ul" | "ol");
        let mut format = docx_paragraph_format_from_node(&node, heading);
        format.alignment = format.alignment.or_else(|| parent.alignment.clone());
        let indent = parent
            .indent_twips
            .unwrap_or(0)
            .saturating_add(format.indent_twips.unwrap_or(0))
            .saturating_add(if list && in_list { 600 } else { 0 });
        format.indent_twips = (indent > 0).then_some(indent);
        if name == "table"
            || (!matches!(
                name.as_str(),
                "body" | "div" | "li" | "blockquote" | "ul" | "ol"
            ) && !node.children().any(|n| is_block(&n)))
        {
            if let Some(label) = prefix.take() {
                node.prepend(NodeRef::new_text(label));
            }
            push_block(&mut result.0, node, line, format);
            return;
        }
        // Moving inline nodes invalidates a live child iterator.
        let children: Vec<_> = node.children().collect();
        let mut p = paragraph(&node);
        let mut item = 0;
        let mut emitted = false;
        for child in children {
            if is_block(&child) {
                if p.first_child().is_some() {
                    push_block(&mut result.0, p, line, format.clone());
                    p = paragraph(&node);
                }
                let child_name = element_name(&child).unwrap_or_default();
                let child_prefix = if child_name == "li" {
                    item += 1;
                    Some(if name == "ol" {
                        format!("{item}. ")
                    } else {
                        "- ".to_owned()
                    })
                } else {
                    prefix.take()
                };
                let marker = if emitted && child_name == "div" {
                    None
                } else {
                    line
                };
                let first = result.0.len();
                visit(
                    result,
                    child,
                    &format,
                    marker,
                    in_list || list,
                    child_prefix,
                );
                if child_name == "li" {
                    if let Some(item) = result.0.get_mut(first) {
                        item.list_item = true;
                    }
                }
                emitted = true;
            } else if !matches!(child.data(), NodeData::Comment(_))
                && !matches!(element_name(&child).as_deref(), Some("script" | "style"))
                && !(matches!(name.as_str(), "body" | "ul" | "ol" | "blockquote")
                    && matches!(child.data(), NodeData::Text(t) if t.borrow().trim().is_empty()))
            {
                if let Some(label) = prefix.take() {
                    p.append(NodeRef::new_text(label));
                }
                p.append(child);
            }
        }
        if p.first_child().is_some() || (!emitted && !list && name != "body") {
            push_block(&mut result.0, p, line, format);
        }
    }
    let mut result = (Vec::new(), Vec::new());
    visit(
        &mut result,
        html_body(fragment),
        &DocxParagraphFormat::default(),
        None,
        false,
        None,
    );
    result
}

const CONTENT_ERROR: &str =
    "保存すると行や文字が変わるため、保存できません。上の「既定のアプリで開く」を押してください。";
const ALIGN_ERROR: &str =
    "セルの文字の配置を保てないため、保存できません。上の「既定のアプリで開く」を押してください。";

// A table's concatenated text cannot detect a missing cell or a moved row.
fn contents(block: &Block) -> Result<(String, Vec<Option<String>>), String> {
    use kuchikiki::iter::NodeEdge;
    let mut text = String::new();
    let mut align = Vec::new();
    let mut in_cell = false;
    for edge in block.node.traverse() {
        let (n, start) = match edge {
            NodeEdge::Start(n) => (n, true),
            NodeEdge::End(n) => (n, false),
        };
        if let Some(t) = n.as_text() {
            if start && (in_cell || !block.is_table()) {
                for c in t.borrow().chars() {
                    match c {
                        '\u{200b}'..='\u{200d}' | '\u{2060}' | '\u{feff}' => (),
                        c if c.is_whitespace() => text.push(' '),
                        _ => text.push(c),
                    }
                }
            }
            continue;
        }
        match element_name(&n).as_deref() {
            Some("table" | "tr" | "th" | "td") => {
                let tag = element_name(&n).unwrap();
                text.push('\0');
                if !start {
                    text.push('/');
                }
                text.push_str(match tag.as_str() {
                    "th" => "td",
                    _ => &tag,
                });
                text.push('\0');
                in_cell = if tag == "table" {
                    !start
                } else {
                    start && tag != "tr"
                };
                if start && matches!(tag.as_str(), "td" | "th") {
                    let alignment = docx_paragraph_format_from_node(&n, None).alignment;
                    if alignment.is_none()
                        && html_attr(&n, "style")
                            .and_then(|s| super::html_style_property(&s, "text-align"))
                            .is_some()
                    {
                        return Err(ALIGN_ERROR.into());
                    }
                    align.push(alignment);
                }
            }
            Some("p" | "div")
                if in_cell
                    && start
                    && docx_paragraph_format_from_node(&n, None)
                        .alignment
                        .is_some() =>
            {
                return Err(ALIGN_ERROR.into())
            }
            Some("br") if start => text.push('\n'),
            Some("img") if start => text.push('\0'),
            _ => (),
        }
    }
    if text == "\n" {
        text.clear();
    }
    Ok((text, align))
}

fn verify_contents(xml: &str, after: &[Block], media: &MediaMap) -> Result<(), String> {
    let html = super::docx_xml_to_html_with_media(xml, media, &mut Vec::new());
    let (rendered, _) = blocks(&html);
    if rendered.len() != after.len() {
        return Err(CONTENT_ERROR.into());
    }
    for (saved, edited) in rendered.iter().zip(after) {
        if saved.html == edited.html && !edited.html.contains("<sup>") {
            continue;
        }
        let (a, left) = contents(saved)?;
        let (b, right) = contents(edited)?;
        if saved.is_table() != edited.is_table() || a != b {
            return Err(CONTENT_ERROR.into());
        }
        if left != right {
            return Err(ALIGN_ERROR.into());
        }
    }
    Ok(())
}

// Prefer the same occurrence of repeated paragraphs. Match from both ends
// before assigning the rest, so a new blank line cannot steal a later one.
fn original_indices(before: &[&str], after: &[&str]) -> (Vec<Option<usize>>, Vec<bool>) {
    let mut indices = vec![None; after.len()];
    let mut used = vec![false; before.len()];
    let mut left = 0;
    while left < before.len().min(after.len()) && before[left] == after[left] {
        indices[left] = Some(left);
        used[left] = true;
        left += 1;
    }
    let (mut old_end, mut new_end) = (before.len(), after.len());
    while old_end > left && new_end > left && before[old_end - 1] == after[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
        indices[new_end] = Some(old_end);
        used[old_end] = true;
    }
    let mut positions: HashMap<&str, Vec<usize>> = HashMap::new();
    for i in (left..old_end).rev() {
        if old_end == new_end && before[i] == after[i] {
            indices[i] = Some(i);
            used[i] = true;
        } else {
            positions.entry(before[i]).or_default().push(i);
        }
    }
    for i in left..new_end {
        if indices[i].is_none() {
            if let Some(index) = positions.get_mut(after[i]).and_then(Vec::pop) {
                indices[i] = Some(index);
                used[index] = true;
            }
        }
    }
    (indices, used)
}

// A page/section break is indistinguishable from a blank in the editor.
// Prefer to delete ordinary blanks, retaining the order of the other copies.
fn prefer_protected(
    html: &[&str],
    after: &[&str],
    raw: &[&str],
    indices: &mut [Option<usize>],
    used: &mut [bool],
) {
    let mut slots = vec![None; raw.len()];
    for (j, &index) in indices.iter().enumerate() {
        if let Some(i) = index {
            if html[i] == after[j] {
                slots[i] = Some(j);
            }
        }
    }
    let mut start = 0;
    while start < raw.len() {
        let mut end = start + 1;
        while end < raw.len() && html[end] == html[start] {
            end += 1;
        }
        let count = slots[start..end].iter().flatten().count();
        if count > 0 && used[start..end].contains(&false) {
            let mut order: Vec<_> = (start..end)
                .filter(|&i| !used[i] || slots[i].is_some())
                .collect();
            order.sort_by_cached_key(|&i| (check_removal(raw[i]).is_ok(), !used[i]));
            for &i in &order[count..] {
                used[i] = false;
            }
            let kept = &mut order[..count];
            kept.sort_unstable();
            for (&j, &i) in slots[start..end].iter().flatten().zip(kept.iter()) {
                indices[j] = Some(i);
                used[i] = true;
            }
        }
        start = end;
    }
}

fn block_indices(
    before: &[Block],
    after: &[Block],
    raw: &[&str],
    budget: &mut usize,
) -> Result<(Vec<Option<usize>>, Vec<bool>), String> {
    let old_html: Vec<_> = before.iter().map(|b| b.html.as_str()).collect();
    let new_html: Vec<_> = after.iter().map(|b| b.html.as_str()).collect();
    let (mut indices, mut used) = original_indices(&old_html, &new_html);
    let (mut left, mut start) = (0, 0);
    while start < after.len() {
        if let Some(i) = indices[start] {
            left = i + 1;
            start += 1;
            continue;
        }
        let end = (start..after.len())
            .find(|&j| indices[j].is_some())
            .unwrap_or(after.len());
        let right = indices.get(end).copied().flatten().unwrap_or(before.len());
        let old: Vec<_> = (left..right)
            .filter(|&i| !used[i])
            .map(|i| {
                (
                    i,
                    before[i].node.text_contents().chars().collect::<Vec<_>>(),
                )
            })
            .collect();
        let new: Vec<_> = (start..end)
            .map(|j| (j, after[j].node.text_contents().chars().collect::<Vec<_>>()))
            .collect();
        // Resolve the strongest matches first, so neither an insertion nor
        // a deletion can take the formatting of a neighbouring paragraph.
        if !lines::charge(budget, &old, &new) {
            lines::by_position(&old, &new, before, after, &mut indices, &mut used);
            start = end;
            continue;
        }
        let mut candidates = Vec::new();
        let only_text = old.iter().filter(|(_, s)| !s.is_empty()).count() == 1
            && new.iter().filter(|(_, s)| !s.is_empty()).count() == 1;
        for (i, a) in &old {
            for (j, b) in &new {
                if a.is_empty() != b.is_empty()
                    || raw[*i].starts_with("<w:tbl") != after[*j].html.starts_with("<table")
                {
                    continue;
                }
                let score = if only_text && !a.is_empty() {
                    1
                } else {
                    text::matches(a, b).len()
                };
                // At an unambiguous position even a single character may
                // have been replaced in full.
                if score > 0 || (old.len() == new.len() && i - left == j - start) {
                    candidates.push((
                        std::cmp::Reverse(score),
                        (i - left).abs_diff(j - start),
                        *i,
                        *j,
                    ));
                }
            }
        }
        candidates.sort_unstable();
        for (_, _, i, j) in candidates {
            if !used[i] && indices[j].is_none() {
                indices[j] = Some(i);
                used[i] = true;
            }
        }
        // Joining lines keeps their text but discards the markup of the
        // unmatched line. A split can likewise move text outside its markup.
        if old.len() != new.len()
            && (old.len() == 1 || new.len() == 1)
            && !old.is_empty()
            && old.iter().chain(&new).all(|(_, chars)| !chars.is_empty())
            && {
                let a: Vec<_> = old.iter().flat_map(|(_, v)| v.iter().copied()).collect();
                let b: Vec<_> = new.iter().flat_map(|(_, v)| v.iter().copied()).collect();
                // This additional comparison must fit the same total budget.
                let work = a.len().saturating_mul(b.len());
                let may_share_text = work > *budget || {
                    *budget -= work;
                    text::matches(&a, &b).len() * 2 > a.len().max(b.len())
                };
                may_share_text
                    && (new.len() > 1
                        || old.iter().filter(|(i, _)| !used[*i]).any(|(_, v)| {
                            v.len() <= b.len() && b.windows(v.len()).any(|part| part == v)
                        }))
            }
        {
            for &(i, _) in &old {
                if !used[i] || new.len() > 1 {
                    check_edit(raw[i])?;
                    if !used[i] && !first(raw[i], b"w:bookmarkStart")?.is_empty() {
                        return Err(feature_error("ブックマーク"));
                    }
                }
            }
        }
        // Typing over an empty-looking drawing would otherwise erase it.
        // A genuine empty paragraph keeps its existing settings.
        if old.len() == 1 && new.len() == 1 && !new[0].1.is_empty() && indices[start].is_none() {
            let i = old[0].0;
            check_edit(raw[i])?;
            if !raw[i].starts_with("<w:tbl") && !after[start].is_table() {
                indices[start] = Some(i);
                used[i] = true;
            }
        }
        start = end;
    }
    // Only now do we know which originals would actually be deleted.
    if used.contains(&false) {
        prefer_protected(&old_html, &new_html, raw, &mut indices, &mut used);
    }
    Ok((indices, used))
}

fn first<'a>(xml: &'a str, name: &[u8]) -> Result<&'a str, String> {
    Ok(ranges(xml, &[name])?
        .into_iter()
        .next()
        .map_or("", |range| &xml[range]))
}

// A text box can have its own paragraph properties inside a drawing.
fn property_span(xml: &str) -> Result<Range<usize>, String> {
    let start = opening_tag(xml)?.len();
    let rest = xml[start..].trim_start();
    if rest.starts_with("<w:pPr") {
        // Parse the complete paragraph so its closing tag has a matching start.
        let at = xml.len() - rest.len();
        ranges(xml, &[b"w:pPr"])?
            .into_iter()
            .next()
            .filter(|span| span.start == at)
            .ok_or_else(|| STRUCTURE_ERROR.to_owned())
    } else {
        Ok(start..start)
    }
}

// Only the three paragraph properties exposed by the editor can change.
// In particular, a rounded CSS indent must not replace the Word measurement.
fn paragraph_properties(original: &str, before: &str, after: &str) -> Result<String, String> {
    let mut properties = original[property_span(original)?].to_owned();
    let old = first(before, b"w:pPr")?;
    let new = first(after, b"w:pPr")?;
    if properties.is_empty() || properties.ends_with("/>") {
        return Ok(if old == new {
            properties
        } else {
            new.to_owned()
        });
    }
    for name in [b"w:pStyle".as_slice(), b"w:jc", b"w:ind"] {
        let value = first(new, name)?;
        if value != first(old, name)? {
            if let Some(range) = ranges(&properties, &[name])?.into_iter().next() {
                if name == b"w:ind" {
                    // Only the left margin is editable. Right and first-line
                    // offsets belong to the original paragraph.
                    let mut reader = Reader::from_str(&properties[range.clone()]);
                    let mut ind = value.strip_suffix("/>").unwrap_or("<w:ind").to_owned();
                    if let Ok(Event::Start(tag) | Event::Empty(tag)) = reader.read_event() {
                        for attr in tag.attributes() {
                            let attr = attr.map_err(|_| STRUCTURE_ERROR)?;
                            if xml_local_name(attr.key.as_ref()) != b"left" {
                                let key = std::str::from_utf8(attr.key.as_ref())
                                    .map_err(|_| STRUCTURE_ERROR)?;
                                let val = attr
                                    .decode_and_unescape_value(reader.decoder())
                                    .map_err(|_| STRUCTURE_ERROR)?;
                                ind.push_str(&format!(" {key}=\"{}\"", super::escape_html(&val)));
                            }
                        }
                    }
                    if ind != "<w:ind" {
                        ind.push_str("/>");
                    } else {
                        ind.clear();
                    }
                    properties.replace_range(range, &ind);
                } else {
                    properties.replace_range(range, value);
                }
            } else {
                let at = if name == b"w:pStyle" {
                    opening_tag(&properties)?.len()
                } else {
                    let following: &[&[u8]] = if name == b"w:ind" {
                        &[b"w:jc", b"w:rPr", b"w:sectPr", b"w:pPrChange"]
                    } else {
                        &[b"w:rPr", b"w:sectPr", b"w:pPrChange"]
                    };
                    ranges(&properties, following)?
                        .first()
                        .map(|range| range.start)
                        .or_else(|| properties.rfind("</"))
                        .ok_or(STRUCTURE_ERROR)?
                };
                properties.insert_str(at, value);
            }
        }
    }
    Ok(properties)
}

// Formatting a different run must not drop properties the editor cannot show.
fn paragraph_runs(xml: &str, before: &str, after: &str) -> Result<String, String> {
    let original = ranges(xml, &[b"w:r"])?;
    let old: Vec<_> = ranges(before, &[b"w:r"])?
        .into_iter()
        .map(|r| &before[r])
        .collect();
    let new: Vec<_> = ranges(after, &[b"w:r"])?
        .into_iter()
        .map(|r| &after[r])
        .collect();
    // Adjacent plain runs can collapse into a single DOM text node.
    if original.len() != old.len() {
        return Ok(new.concat());
    }
    for span in &original {
        if ranges(&xml[span.clone()], &[b"w:t", b"w:br"])?.len() != 1 {
            return Ok(new.concat());
        }
    }
    let (indices, _) = original_indices(&old, &new);
    let mut runs = String::new();
    for (run, index) in new.into_iter().zip(indices) {
        match index {
            Some(i) if old[i] == run => runs.push_str(&xml[original[i].clone()]),
            _ => runs.push_str(run),
        }
    }
    Ok(runs)
}

// Bookmarks are siblings of runs. Even if the editor merges runs across
// a bookmark, its endpoints must stay at character boundaries, not run indices.
fn with_bookmarks(xml: &str, runs: String) -> Result<String, String> {
    if !xml.contains("<w:bookmark") {
        return Ok(runs);
    }
    fn contents(raw: &str) -> Vec<char> {
        if raw.starts_with("<w:br") {
            return vec!['\n'];
        }
        let mut reader = Reader::from_str(raw);
        let mut s = String::new();
        if matches!(reader.read_event(), Ok(Event::Start(_))) {
            super::append_xml_text(&mut reader, &mut s);
        }
        s.chars().collect()
    }
    let mut previous = Vec::new();
    let mut marks = Vec::new();
    for span in ranges(
        xml,
        &[b"w:bookmarkStart", b"w:bookmarkEnd", b"w:t", b"w:br"],
    )? {
        let raw = &xml[span];
        if raw.starts_with("<w:bookmark") {
            marks.push((previous.len(), raw));
        } else {
            previous.extend(contents(raw));
        }
    }
    let mut text = Vec::new();
    let mut parts = Vec::new();
    for span in ranges(&runs, &[b"w:r"])? {
        let run = &runs[span];
        let start = text.len();
        for range in ranges(run, &[b"w:t", b"w:br"])? {
            text.extend(contents(&run[range]));
        }
        parts.push((run, start..text.len()));
    }
    if previous != text {
        let pairs = text::matches(&previous, &text);
        for (pos, _) in &mut marks {
            let k = pairs.partition_point(|&(i, _)| i < *pos);
            let (left, from) = if k == 0 {
                (0, 0)
            } else {
                (pairs[k - 1].0 + 1, pairs[k - 1].1 + 1)
            };
            let (right, to) = pairs
                .get(k)
                .copied()
                .unwrap_or((previous.len(), text.len()));
            *pos = if *pos == 0 {
                0
            } else if *pos == right {
                to
            } else {
                (from + *pos - left).min(to)
            };
        }
    }
    let mut marks = marks.into_iter().peekable();
    let mut result = String::new();
    for (run, span) in parts {
        let mut at = span.start;
        let emit = |from: usize, to: usize, out: &mut String| -> Result<(), String> {
            if from == span.start && to == span.end {
                out.push_str(run);
            } else if from < to {
                out.push_str(opening_tag(run)?);
                out.push_str(first(run, b"w:rPr")?);
                out.push_str(r#"<w:t xml:space="preserve">"#);
                out.push_str(&super::escape_docx_text(
                    &text[from..to].iter().collect::<String>(),
                ));
                out.push_str("</w:t></w:r>");
            }
            Ok(())
        };
        while let Some(&(pos, mark)) = marks.peek() {
            if pos >= span.end {
                break;
            }
            emit(at, pos, &mut result)?;
            result.push_str(mark);
            at = pos;
            marks.next();
        }
        emit(at, span.end, &mut result)?;
    }
    for (_, mark) in marks {
        result.push_str(mark);
    }
    Ok(result)
}

// A deleted label is different from the same label losing its Word markup.
// Measure the original ranges in the preview, including generated note numbers.
fn without_deleted(
    xml: &str,
    before: &Block,
    targets: &[usize],
    after: &mut [Block],
    media: &MediaMap,
) -> Result<Option<String>, String> {
    if before.is_table() {
        return Ok(None);
    }
    let old = before.node.text_contents();
    let new: String = targets
        .iter()
        .map(|&j| after[j].node.text_contents())
        .collect();
    let has = |tag: &str| targets.iter().any(|&j| after[j].html.contains(tag));
    let count = |tag: &str| {
        targets
            .iter()
            .map(|&j| after[j].html.matches(tag).count())
            .sum::<usize>()
    };
    let pictures = before.html.matches("<img").count() > count("<img");
    if !pictures && (old.is_empty() || new.contains(&old)) {
        return Ok(None);
    }
    let spans = ranges(
        xml,
        &[
            b"w:hyperlink",
            b"w:ruby",
            b"w:footnoteReference",
            b"m:oMath",
            b"m:oMathPara",
            b"w:drawing",
            b"w:pict",
            b"mc:AlternateContent",
            b"w:bookmarkStart",
            b"w:bookmarkEnd",
        ],
    )?;
    if spans.is_empty() {
        return Ok(None);
    }
    let Some(marker) = ('\u{e000}'..='\u{f8ff}').find(|c| !old.contains(*c)) else {
        return Ok(None);
    };
    let Some(measured) = text::measure(xml, before, media, &spans, marker) else {
        return Ok(None);
    };
    let mut parts = measured.split(marker);
    let matched = text::matches(
        &old.chars().collect::<Vec<_>>(),
        &new.chars().collect::<Vec<_>>(),
    );
    let gone = |start, end| {
        start < end
            && !matched
                .get(matched.partition_point(|&(pos, _)| pos < start))
                .is_some_and(|&(pos, _)| pos < end)
    };
    // A replacement can have no common characters either. Reuse its original
    // run (and any enclosing link or bookmark) when it still has a target.
    let new_len = new.chars().count();
    let erased = |start, end| {
        let k = matched.partition_point(|&(pos, _)| pos < start);
        let left = if k == 0 { 0 } else { matched[k - 1].1 + 1 };
        gone(start, end) && left == matched.get(k).map_or(new_len, |&(_, pos)| pos)
    };
    let mut images = before.node.select("img").unwrap();
    let mut remaining = HashMap::new();
    if pictures {
        for img in targets
            .iter()
            .flat_map(|&j| after[j].node.select("img").unwrap())
        {
            *remaining.entry(img.as_node().to_string()).or_insert(0usize) += 1;
        }
    }
    let mut pos = 0;
    let mut remove = Vec::new();
    let mut removed_note = false;
    let mut bookmarks = HashMap::new();
    for span in spans {
        let raw = &xml[span.clone()];
        pos += parts.next().ok_or(STRUCTURE_ERROR)?.chars().count();
        let label = parts.next().ok_or(STRUCTURE_ERROR)?;
        let end = pos + label.chars().count();
        if raw.starts_with("<w:bookmark") {
            let mut reader = Reader::from_str(raw);
            if let Ok(Event::Start(tag) | Event::Empty(tag)) = reader.read_event() {
                if let Some(id) = xml_attr_value(&tag, b"id") {
                    if raw.starts_with("<w:bookmarkStart") {
                        bookmarks.insert(id, (span, pos));
                    } else if let Some((start, offset)) = bookmarks.remove(&id) {
                        if erased(offset, end) {
                            remove.extend([start, span]);
                        }
                    }
                }
            }
        } else {
            let deleted = if raw.contains(":blip") || raw.contains(":imagedata") {
                pictures
                    && images.next().is_some_and(|img| {
                        let n = remaining.entry(img.as_node().to_string()).or_default();
                        if *n == 0 {
                            label.is_empty() || gone(pos, end)
                        } else {
                            *n -= 1;
                            false
                        }
                    })
            } else if raw.starts_with("<w:footnoteReference") {
                !has(&format!("<sup>{label}</sup>"))
                    && before.html.matches("<sup>").count() > count("<sup>")
                    && gone(pos, end)
            } else if raw.starts_with("<m:") {
                before.html.matches("mycmux-equation").count() > count("mycmux-equation")
                    && gone(pos, end)
            } else {
                erased(pos, end)
            };
            if deleted {
                removed_note |= raw.starts_with("<w:footnoteReference");
                check_removal(raw)?;
                remove.push(span);
            }
        }
        pos = end;
    }
    if remove.is_empty() {
        return Ok(None);
    }
    // The paragraph renderer numbers the surviving notes consecutively.
    // The original editor labels have already been recorded for the next save.
    if removed_note {
        let mut n = before
            .node
            .select_first("sup")
            .ok()
            .and_then(|first| first.as_node().text_contents().parse().ok())
            .ok_or_else(|| feature_error("脚注"))?;
        for &j in targets {
            let block = &mut after[j];
            for note in block.node.select("sup").unwrap() {
                set_number(note.as_node(), n);
                n += 1;
            }
            block.html = block.node.to_string();
        }
    }
    remove.sort_unstable_by_key(|s| s.start);
    let mut result = xml.to_owned();
    for span in remove.into_iter().rev() {
        result.replace_range(span, "");
    }
    Ok(Some(result))
}

fn with_format(xml: &str, before: &Block, after: &Block) -> Result<String, String> {
    let mut old = String::new();
    let mut new = String::new();
    super::push_docx_paragraph_properties(&mut old, &before.format);
    super::push_docx_paragraph_properties(&mut new, &after.format);
    let properties = paragraph_properties(xml, &old, &new)?;
    if let Some(tag) = xml.strip_suffix("/>") {
        return Ok(format!("{tag}>{properties}</w:p>"));
    }
    let mut candidate = xml.to_owned();
    candidate.replace_range(property_span(xml)?, &properties);
    Ok(candidate)
}

fn changed_paragraph(xml: &str, before: &Block, after: &Block) -> Result<String, String> {
    check_edit(xml)?;
    let runs = with_bookmarks(xml, paragraph_runs(xml, &before.xml()?, &after.xml()?)?)?;
    let start = opening_tag(xml)?;
    let start = start
        .strip_suffix("/>")
        .map_or_else(|| start.to_owned(), |tag| format!("{tag}>"));
    Ok(format!("{start}{}{runs}</w:p>", &xml[property_span(xml)?]))
}

fn cells(block: &Block) -> (Vec<usize>, Vec<Block>) {
    let mut widths = Vec::new();
    let mut cells = Vec::new();
    for row in block.node.select("tr").unwrap() {
        // A nested table belongs to its containing cell. Its rows and cells
        // must not be counted again in the outer grid.
        let table = row
            .as_node()
            .ancestors()
            .find(|n| element_name(n).as_deref() == Some("table"));
        if table.as_ref() != Some(&block.node) {
            continue;
        }
        let start = cells.len();
        for node in row
            .as_node()
            .children()
            .filter(|n| matches!(element_name(n).as_deref(), Some("td" | "th")))
        {
            cells.push(Block {
                line: None,
                html: node.to_string(),
                list_item: false,
                format: docx_paragraph_format_from_node(&node, None),
                node,
            });
        }
        widths.push(cells.len() - start);
    }
    (widths, cells)
}

fn same_children(a: &Block, b: &Block) -> bool {
    a.node
        .children()
        .map(|n| n.to_string())
        .eq(b.node.children().map(|n| n.to_string()))
}

fn changed_block(
    xml: &str,
    before: &Block,
    after: &Block,
    media: &MediaMap,
) -> Result<String, String> {
    if xml.starts_with("<w:p") {
        let formatted;
        let xml = if before.format != after.format {
            formatted = with_format(xml, before, after)?;
            &formatted
        } else {
            xml
        };
        if same_children(before, after) {
            return Ok(xml.to_owned());
        }
        if let Some(candidate) = text::edit_text(xml, before, after, media)? {
            return Ok(candidate);
        }
        return changed_paragraph(xml, before, after);
    }

    // A cell edit leaves the table grid, row settings and all other cells alone.
    let (old_widths, old) = cells(before);
    let (new_widths, new) = cells(after);
    let spans = ranges(xml, &[b"w:tc"])?;
    if old_widths != new_widths || old.len() != spans.len() {
        check_edit(xml)?;
        check_removal(xml)?;
        if !first(xml, b"w:bookmarkStart")?.is_empty() {
            return Err(feature_error("ブックマーク"));
        }
        return after.xml();
    }
    let mut result = String::new();
    let mut cursor = 0;
    for ((prev, next), span) in old.iter().zip(&new).zip(spans) {
        if prev.html == next.html {
            continue;
        }
        let cell = &xml[span.clone()];
        result.push_str(&xml[cursor..span.start]);
        let mut formatted;
        let cell = if prev.format.alignment != next.format.alignment {
            formatted = cell.to_owned();
            let mut found = false;
            for r in ranges(cell, &[b"w:p", b"w:tbl"])?.into_iter().rev() {
                let p = &cell[r.clone()];
                if p.starts_with("<w:p") {
                    formatted.replace_range(r, &with_format(p, prev, next)?);
                    found = true;
                }
            }
            if !found {
                return Err(ALIGN_ERROR.into());
            }
            &formatted
        } else {
            cell
        };
        if same_children(prev, next) {
            result.push_str(cell);
        } else if let Some(candidate) = text::edit_text(cell, prev, next, media)? {
            result.push_str(&candidate);
        } else {
            check_edit(cell)?;
            let paragraphs = ranges(cell, &[b"w:p"])?;
            let [p] = paragraphs.as_slice() else {
                return Err(STRUCTURE_ERROR.into());
            };
            result.push_str(&cell[..p.start]);
            result.push_str(&changed_paragraph(&cell[p.clone()], prev, next)?);
            result.push_str(&cell[p.end..]);
        }
        cursor = span.end;
    }
    result.push_str(&xml[cursor..]);
    Ok(result)
}

fn check_removal(xml: &str) -> Result<(), String> {
    let mut bookmarks = HashMap::<String, i32>::new();
    let mut reader = Reader::from_str(xml);
    loop {
        let tag = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
            Event::Start(tag) | Event::Empty(tag) => tag,
            Event::Eof => break,
            _ => continue,
        };
        let name = tag.name();
        let local = xml_local_name(name.as_ref());
        check_shared_range(local)?;
        let feature = match local {
            b"sectPr" => "セクション区切り",
            b"bookmarkStart" | b"bookmarkEnd" => {
                let id =
                    xml_attr_value(&tag, b"id").ok_or_else(|| feature_error("ブックマーク"))?;
                *bookmarks.entry(id).or_default() += if name.as_ref().ends_with(b"Start") {
                    1
                } else {
                    -1
                };
                continue;
            }
            b"br" if xml_attr_value(&tag, b"type").is_some_and(|kind| kind != "textWrapping") => {
                "改ページや段区切り"
            }
            _ => continue,
        };
        return Err(feature_error(feature));
    }
    if bookmarks.values().any(|&n| n != 0) {
        return Err(feature_error("ブックマーク"));
    }
    Ok(())
}

fn opening_tag(xml: &str) -> Result<&str, String> {
    let mut reader = Reader::from_str(xml);
    reader.read_event().map_err(|_| STRUCTURE_ERROR)?;
    Ok(&xml[..reader.buffer_position() as usize])
}

#[cfg(test)]
fn apply_with_lines(
    xml: &str,
    original: &str,
    edited: &str,
    media: &MediaMap,
    lines: &[Option<usize>],
) -> Result<(String, Vec<Option<usize>>), String> {
    apply_edits(xml, original, edited, media, Some(lines), None).map(|(xml, ids, _)| (xml, ids))
}

fn set_number(note: &NodeRef, n: usize) {
    if let Some(text) = note.first_child().filter(|t| t.as_text().is_some()) {
        *text.as_text().unwrap().borrow_mut() = n.to_string();
    }
}

pub(super) fn apply_edits(
    xml: &str,
    original: &str,
    edited: &str,
    media: &MediaMap,
    lines: Option<&[Option<usize>]>,
    previous_notes: Option<&super::WordNotes>,
) -> Result<(String, Vec<Option<usize>>, super::WordNotes), String> {
    let (mut before, notes) = blocks(original);
    let (mut after, edited_notes) = blocks(edited);
    let previous = if notes != edited_notes {
        Some(
            previous_notes
                .filter(|p| p.asides == edited_notes)
                .ok_or_else(|| feature_error("脚注"))?,
        )
    } else {
        None
    };
    let mut live = super::WordNotes {
        asides: edited_notes,
        numbers: Vec::new(),
    };
    // A removed reference renumbers later notes on disk, but not in the live DOM.
    let numbering: HashMap<_, _> = previous
        .into_iter()
        .flat_map(|p| p.numbers.iter().map(String::as_str))
        .zip(1..)
        .collect();
    let mut references = Vec::new();
    for block in after.iter_mut().filter(|b| b.html.contains("<sup>")) {
        for note in block.node.select("sup").unwrap() {
            let node = note.as_node();
            let label = node.text_contents();
            if previous.is_some() {
                let number = numbering
                    .get(label.as_str())
                    .ok_or_else(|| feature_error("脚注"))?;
                set_number(node, *number);
            }
            references.push(node.clone());
            live.numbers.push(label);
        }
        if previous.is_some() {
            block.html = block.node.to_string();
        }
    }
    if after.is_empty() {
        after = blocks("<p><br></p>").0;
    }
    let body = ranges(xml, &[b"w:body"])?
        .into_iter()
        .next()
        .ok_or(STRUCTURE_ERROR)?;
    let source = &xml[body.clone()];
    let spans = ranges(source, &[b"w:p", b"w:tbl"])?;
    if before.len() != spans.len() {
        return Err(STRUCTURE_ERROR.into());
    }

    let raw: Vec<_> = spans.iter().map(|r| &source[r.clone()]).collect();
    let lines = lines.map(|ids| {
        if ids.len() == before.len() {
            ids
        } else {
            &[][..]
        }
    });
    if let Some(lines) = lines {
        for (block, &id) in before.iter_mut().zip(lines) {
            block.line = id;
        }
    }
    let plan = lines::plan(&before, &after, &raw, lines)?;
    let mut changes = vec![None; after.len()];
    for i in 0..raw.len() {
        let targets = &plan.targets[i];
        if !plan.retained[i] {
            if i == 0 || plan.retained[i - 1] {
                let n = plan.retained[i..].iter().take_while(|&&kept| !kept).count();
                check_removal(&raw[i..i + n].concat())?;
            }
            continue;
        }
        if targets.is_empty()
            || (targets.len() == 1
                && plan.joined[i].is_empty()
                && before[i].html == after[targets[0]].html)
        {
            continue;
        }
        let output = paragraphs::rewrite(
            i,
            targets,
            &plan.joined[i],
            &raw,
            &before,
            &mut after,
            media,
        )?;
        for (&j, part) in targets.iter().zip(output) {
            changes[j] = Some(part);
        }
    }
    // Splice into the input, leaving section properties, namespace declarations
    // and the XML around each retained paragraph in their original scopes.
    let mut result = String::with_capacity(xml.len());
    result.push_str(&xml[..body.start]);
    let start = opening_tag(source)?;
    if let Some(empty) = start.strip_suffix("/>") {
        result.push_str(empty);
        result.push('>');
    } else {
        result.push_str(start);
    }
    let mut cursor = start.len();
    let mut skipped = 0;
    let mut next_lines = Vec::with_capacity(after.len());
    for (j, block) in after.iter().enumerate() {
        if let Some(i) = plan.indices[j] {
            while skipped <= i {
                let span = &spans[skipped];
                result.push_str(&source[cursor..span.start]);
                cursor = span.end;
                skipped += 1;
            }
            if changes[j].is_none() {
                result.push_str(raw[i]);
                next_lines.push(block.line);
                continue;
            }
        }
        let output = match changes[j].take() {
            Some(xml) => xml,
            None => block.xml()?,
        };
        result.push_str(&output);
        next_lines.push(block.line);
    }
    for span in &spans[skipped..] {
        result.push_str(&source[cursor..span.start]);
        cursor = span.end;
    }
    if source.ends_with("/>") {
        result.push_str("</w:body>");
    }
    result.push_str(&source[cursor..]);
    result.push_str(&xml[body.end..]);
    for (n, node) in references.iter().enumerate() {
        set_number(node, n + 1);
    }
    verify_contents(&result, &after, media)?;
    Ok((result, next_lines, live))
}
