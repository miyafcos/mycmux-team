//! Map an edit of the rendered text back to the original Word text elements.

use super::super::{docx_xml_to_html_with_media, escape_docx_text, MediaMap};
use super::{blocks, cells, opening_tag, ranges, Block, STRUCTURE_ERROR};
use kuchikiki::NodeData;
use std::ops::Range;

// Hirschberg's split keeps the space linear even for distant edits.
fn lengths(a: &[char], b: &[char], reverse: bool) -> Vec<usize> {
    let mut row = vec![0; b.len() + 1];
    for i in 0..a.len() {
        let ch = a[if reverse { a.len() - i - 1 } else { i }];
        let mut diagonal = 0;
        for j in 0..b.len() {
            let above = row[j + 1];
            row[j + 1] = if ch == b[if reverse { b.len() - j - 1 } else { j }] {
                diagonal + 1
            } else {
                row[j].max(above)
            };
            diagonal = above;
        }
    }
    row
}

#[cfg(test)]
thread_local! {
    pub(super) static MATCH_WORK: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// Return pairs of character offsets in a longest common subsequence.
pub(super) fn matches(a: &[char], b: &[char]) -> Vec<(usize, usize)> {
    #[cfg(test)]
    MATCH_WORK.with(|work| work.set(work.get().saturating_add(a.len().saturating_mul(b.len()))));
    fn collect(
        mut a: &[char],
        mut b: &[char],
        mut x: usize,
        mut y: usize,
        pairs: &mut Vec<(usize, usize)>,
    ) {
        while !a.is_empty() && a.first() == b.first() {
            pairs.push((x, y));
            a = &a[1..];
            b = &b[1..];
            x += 1;
            y += 1;
        }
        let tail = a
            .iter()
            .rev()
            .zip(b.iter().rev())
            .take_while(|(l, r)| l == r)
            .count();
        a = &a[..a.len() - tail];
        b = &b[..b.len() - tail];
        if a.len() == 1 {
            if let Some(j) = b.iter().position(|c| *c == a[0]) {
                pairs.push((x, y + j));
            }
        } else if !a.is_empty() && !b.is_empty() {
            let mid = a.len() / 2;
            let split = {
                let left = lengths(&a[..mid], b, false);
                let right = lengths(&a[mid..], b, true);
                (0..=b.len())
                    .max_by_key(|&j| left[j] + right[b.len() - j])
                    .unwrap()
            };
            collect(&a[..mid], &b[..split], x, y, pairs);
            collect(&a[mid..], &b[split..], x + mid, y + split, pairs);
        }
        pairs.extend((0..tail).map(|n| (x + a.len() + n, y + b.len() + n)));
    }
    let mut pairs = Vec::new();
    collect(a, b, 0, 0, &mut pairs);
    pairs
}

pub(super) fn render(
    xml: &str,
    before: &Block,
    media: &MediaMap,
    previous: usize,
) -> Option<Block> {
    // The preview uses sup only for note references, numbered across blocks.
    let first = before
        .node
        .select("sup")
        .ok()?
        .next()
        .and_then(|n| n.as_node().text_contents().parse::<usize>().ok())
        .unwrap_or(1);
    let mut ids = vec![String::new(); first.saturating_sub(1) + previous];
    let table;
    let is_cell = xml.starts_with("<w:tc");
    let input = if is_cell {
        table = format!("<w:tbl><w:tr>{xml}</w:tr></w:tbl>");
        &table
    } else {
        xml
    };
    let (mut rendered, _) = blocks(&docx_xml_to_html_with_media(input, media, &mut ids));
    if rendered.len() != 1 {
        return None;
    }
    let block = rendered.pop()?;
    if is_cell {
        cells(&block).1.pop()
    } else {
        Some(block)
    }
}

fn text_nodes(block: &Block) -> Vec<String> {
    block
        .node
        .inclusive_descendants()
        .filter_map(|node| match node.data() {
            NodeData::Text(text) => Some(text.borrow().to_string()),
            _ => None,
        })
        .collect()
}

// Multiple w:t elements may share a DOM text node. Characters outside the
// marked ranges belong to tabs, formulas, references or other fixed content.
fn replacements(marked: &str, new: &str, marker: char) -> Option<Vec<(String, String)>> {
    let mut values = Vec::new();
    let mut old = Vec::new();
    let mut owners = Vec::new();
    for (n, part) in marked.split(marker).enumerate() {
        let owner = if n % 2 == 1 {
            values.push((part.to_owned(), String::new()));
            Some(values.len() - 1)
        } else {
            None
        };
        old.extend(part.chars());
        owners.resize(old.len(), owner);
    }
    if old.iter().copied().eq(new.chars()) {
        return Some(values.into_iter().map(|(s, _)| (s.clone(), s)).collect());
    }
    let new: Vec<_> = new.chars().collect();
    let mut pairs = matches(&old, &new);
    // A tie can align ordinary letters instead of a note number or a
    // formula. Retry with the fixed characters as mandatory anchors.
    if pairs.iter().filter(|&&(i, _)| owners[i].is_none()).count()
        != owners.iter().filter(|o| o.is_none()).count()
    {
        pairs.clear();
        let (mut a, mut b) = (0, 0);
        for (i, owner) in owners.iter().enumerate() {
            if owner.is_some() {
                continue;
            }
            let j = b + new[b..].iter().position(|&c| c == old[i])?;
            pairs.extend(
                matches(&old[a..i], &new[b..j])
                    .into_iter()
                    .map(|(x, y)| (x + a, y + b)),
            );
            pairs.push((i, j));
            a = i + 1;
            b = j + 1;
        }
        pairs.extend(
            matches(&old[a..], &new[b..])
                .into_iter()
                .map(|(x, y)| (x + a, y + b)),
        );
    }
    let (mut from, mut to) = (0, 0);
    for (i, j) in pairs.into_iter().chain([(old.len(), new.len())]) {
        for (offset, &ch) in new[to..j].iter().enumerate() {
            let id = if from == i {
                i.checked_sub(1)
                    .and_then(|prev| owners[prev])
                    .or_else(|| owners.get(i).copied().flatten())?
            } else {
                owners[(from + offset).min(i - 1)]?
            };
            values[id].1.push(ch);
        }
        if let Some(&Some(id)) = owners.get(i) {
            values[id].1.push(old[i]);
        }
        from = i + 1;
        to = j + 1;
    }
    Some(values)
}

// A tab looks like a space but cannot be reassigned to a space in w:t.
// A missing tab must be a deletion, never a replacement by another character.
fn tab_at(pairs: &[(usize, usize)], i: usize, end: usize) -> Option<(usize, bool)> {
    let k = pairs.partition_point(|&(x, _)| x < i);
    if let Some(&(x, j)) = pairs.get(k) {
        if x == i {
            return Some((j, true));
        }
    }
    let left = if k == 0 { 0 } else { pairs[k - 1].1 + 1 };
    let right = pairs.get(k).map_or(end, |&(_, j)| j);
    (left == right).then_some((left, false))
}

fn tab_replacements(
    marked: &str,
    new: &str,
    marker: char,
    tab: char,
) -> Option<Vec<(String, String)>> {
    if !marked.contains(tab) {
        return replacements(marked, new, marker);
    }
    let mut old: Vec<_> = marked.chars().filter(|&ch| ch != marker).collect();
    let mut tabs = Vec::new();
    for (i, ch) in old.iter_mut().enumerate() {
        if *ch == tab {
            tabs.push(i);
            *ch = ' ';
        }
    }
    let new: Vec<_> = new.chars().collect();
    let pairs = matches(&old, &new);
    // Matching from both ends distinguishes deleting a particular tab from
    // shrinking a sequence of visually identical spaces.
    let backwards: Vec<_> = matches(
        &old.iter().rev().copied().collect::<Vec<_>>(),
        &new.iter().rev().copied().collect::<Vec<_>>(),
    )
    .into_iter()
    .rev()
    .map(|(x, y)| (old.len() - x - 1, new.len() - y - 1))
    .collect();
    let mut space_targets = Vec::new();
    let mut pieces = marked.split(tab);
    let mut start = 0;
    let mut values = Vec::new();
    for i in tabs {
        let a = tab_at(&pairs, i, new.len());
        let b = tab_at(&backwards, i, new.len());
        let (end, kept) = if a == b && a.is_some() {
            a?
        } else {
            // Swapping words can leave the space between them unmatched.
            // Use space order only if no space was added or lost and neither
            // alignment assigns the target to another word's space.
            if space_targets.is_empty() {
                let mut spaces = new
                    .iter()
                    .enumerate()
                    .filter_map(|(j, &c)| (c == ' ').then_some(j));
                for &ch in &old {
                    space_targets.push(if ch == ' ' {
                        Some(spaces.next()?)
                    } else {
                        None
                    });
                }
                if spaces.next().is_some()
                    || pairs
                        .iter()
                        .chain(&backwards)
                        .any(|&(x, y)| old[x] == ' ' && space_targets[x] != Some(y))
                {
                    return None;
                }
            }
            (space_targets[i]?, true)
        };
        if end < start {
            return None;
        }
        values.extend(replacements(
            pieces.next()?,
            &new[start..end].iter().collect::<String>(),
            marker,
        )?);
        values.push((" ".to_string(), if kept { " " } else { "" }.to_string()));
        start = end + usize::from(kept);
    }
    values.extend(replacements(
        pieces.next()?,
        &new[start..].iter().collect::<String>(),
        marker,
    )?);
    Some(values)
}

fn write_text(target: &mut String, raw: &str, new: &str) -> Result<(), String> {
    let tag = opening_tag(raw)?;
    if new.trim() != new && !tag.contains("xml:space") {
        target.push_str(&tag[..tag.len() - 1]);
        target.push_str(r#" xml:space="preserve">"#);
    } else {
        target.push_str(tag);
    }
    target.push_str(&escape_docx_text(new));
    target.push_str(&raw[raw.rfind("</").ok_or(STRUCTURE_ERROR)?..]);
    Ok(())
}

pub(super) fn measure(
    xml: &str,
    before: &Block,
    media: &MediaMap,
    spans: &[Range<usize>],
    marker: char,
) -> Option<String> {
    let mark = format!("<w:t>{marker}</w:t>");
    let mut marked = String::with_capacity(xml.len());
    let mut cursor = 0;
    for s in spans {
        marked.push_str(&xml[cursor..s.start]);
        marked.push_str(&mark);
        marked.push_str(&xml[s.clone()]);
        marked.push_str(&mark);
        cursor = s.end;
    }
    marked.push_str(&xml[cursor..]);
    let measured = render(&marked, before, media, 0)?.node.text_contents();
    (measured.replace(marker, "") == before.node.text_contents()).then_some(measured)
}

// Range boundaries are in the editor's text, including the rendered note
// numbers. Measure objects with the same renderer so a drawing, its fallback
// and its text box stay together, even when the object has no text.
pub(super) fn slice(
    xml: &str,
    before: &Block,
    media: &MediaMap,
    keep: Range<usize>,
    last: bool,
    images: Range<usize>,
) -> Result<Option<String>, String> {
    let old = before.node.text_contents();
    if last && images.start == 0 && !keep.is_empty() && keep == (0..old.chars().count()) {
        return Ok(Some(xml.to_owned()));
    }
    let Some(marker) = ('\u{e000}'..='\u{f8ff}').find(|ch| !old.contains(*ch)) else {
        return Ok(None);
    };
    let atomic = |name: &[u8]| {
        let local = super::xml_local_name(name);
        super::shared_feature(local).is_some()
            || super::inline_feature(local).is_some()
            || matches!(
                name,
                b"w:pPr" | b"w:rPr" | b"w:t" | b"w:br" | b"w:cr" | b"w:delText"
            )
    };
    let mut spans = super::matching_ranges(xml, atomic)?;
    spans.retain(|s| {
        let raw = &xml[s.clone()];
        !raw.starts_with("<w:pPr") && !raw.starts_with("<w:rPr")
    });
    let Some(measured) = measure(xml, before, media, &spans, marker) else {
        return Ok(None);
    };
    let mut parts = measured.split(marker);
    let mut result = String::with_capacity(xml.len());
    let (mut pos, mut cursor, mut image) = (0, 0, 0);
    for s in spans {
        let (Some(""), Some(text)) = (parts.next(), parts.next()) else {
            return Ok(None);
        };
        let end = pos + text.chars().count();
        let raw = &xml[s.clone()];
        let retain = if pos != end {
            !keep.is_empty() && pos < keep.end && end > keep.start
        } else if raw.contains(":blip") || raw.contains(":imagedata") {
            image += 1;
            images.contains(&(image - 1))
        } else if pos > 0
            && (raw.starts_with("<w:commentRangeEnd")
                || raw.starts_with("<w:commentReference")
                || (raw.starts_with("<w:fldChar") && raw.contains("end")))
        {
            keep.start < pos && pos <= keep.end
        } else {
            keep.contains(&pos) || (last && pos == keep.end)
        };
        result.push_str(&xml[cursor..s.start]);
        if retain {
            if pos >= keep.start && end <= keep.end {
                result.push_str(raw);
            } else if raw.starts_with("<w:t") {
                let value: String = text
                    .chars()
                    .take(keep.end - pos)
                    .skip(keep.start.saturating_sub(pos))
                    .collect();
                write_text(&mut result, raw, &value)?;
            } else {
                // A cut inside a formula, field or reference is not lossless.
                return Ok(None);
            }
        }
        cursor = s.end;
        pos = end;
    }
    if parts.next() != Some("") || parts.next().is_some() {
        return Ok(None);
    }
    result.push_str(&xml[cursor..]);
    // Empty hyperlink wrappers must not create a second link on the other
    // side of the split. Keep any bookmark endpoints for the caller.
    for s in ranges(&result, &[b"w:hyperlink"])?.into_iter().rev() {
        let link = &result[s.clone()];
        if !link.contains("<w:bookmark")
            && super::matching_ranges(link, atomic)?
                .iter()
                .all(|r| link[r.clone()].starts_with("<w:rPr"))
        {
            result.replace_range(s, "");
        }
    }
    Ok(Some(result))
}

pub(super) fn edit_text(
    xml: &str,
    before: &Block,
    after: &Block,
    media: &MediaMap,
) -> Result<Option<String>, String> {
    let old = before.node.text_contents();
    if old == after.node.text_contents() && text_nodes(before) == text_nodes(after) {
        return Ok(None);
    }
    // Mark only a temporary copy. Using the actual renderer also accounts for
    // text boxes, missing pictures and nested tables without another decoder.
    let mut available = ('\u{e000}'..='\u{f8ff}').filter(|ch| !old.contains(*ch));
    let (Some(marker), Some(tab)) = (available.next(), available.next()) else {
        return Ok(None);
    };
    // Markers would expose the spaces trimmed at the edge of a text box.
    // Leave unchanged figures entirely outside the editable ranges.
    let box_text = |block: &Block| {
        block
            .node
            .select(".office-textbox")
            .unwrap()
            .map(|n| n.as_node().text_contents())
            .collect::<Vec<_>>()
    };
    let names: &[&[u8]] = if xml.contains("txbxContent") && box_text(before) == box_text(after) {
        &[
            b"w:t",
            b"w:tab",
            b"w:pPr",
            b"w:drawing",
            b"w:pict",
            b"w:object",
        ]
    } else {
        &[b"w:t", b"w:tab", b"w:pPr"]
    };
    let mut marked = String::new();
    let mut spans: Vec<Range<usize>> = Vec::new();
    let mut cursor = 0;
    for span in ranges(xml, names)? {
        let raw = &xml[span.clone()];
        if raw.starts_with("<w:tab") {
            marked.push_str(&xml[cursor..span.start]);
            marked.push_str(&format!("<w:t>{tab}</w:t>"));
            cursor = span.end;
            spans.push(span);
            continue;
        }
        if !raw.starts_with("<w:t") {
            continue;
        }
        let start = opening_tag(raw)?.len();
        if start == raw.len() {
            continue;
        }
        let end = raw.rfind("</").ok_or(STRUCTURE_ERROR)?;
        if start == end {
            continue;
        }
        marked.push_str(&xml[cursor..span.start + start]);
        marked.push(marker);
        marked.push_str(&raw[start..end]);
        marked.push(marker);
        cursor = span.start + end;
        spans.push(span);
    }
    if spans.is_empty() {
        return Ok(None);
    }
    marked.push_str(&xml[cursor..]);
    let Some(probe) = render(&marked, before, media, 0) else {
        return Ok(None);
    };
    let mut previous = text_nodes(&probe);
    let mut edited = text_nodes(after);
    if previous.concat().replace(marker, "").replace(tab, " ") != old {
        return Ok(None);
    }
    // Respect style boundaries on insertions. Removing a whole run may
    // coalesce two neighbouring DOM nodes.
    if previous.len() != edited.len() {
        previous = vec![previous.concat()];
        edited = vec![edited.concat()];
    }
    let mut values = Vec::new();
    for (a, b) in previous.iter().zip(&edited) {
        let Some(parts) = tab_replacements(a, b, marker, tab) else {
            return Ok(None);
        };
        values.extend(parts);
    }
    if values.len() != spans.len() {
        return Ok(None);
    }
    let mut candidate = String::with_capacity(xml.len());
    let mut cursor = 0;
    for (span, (old, new)) in spans.into_iter().zip(values) {
        if old == new {
            continue;
        }
        let raw = &xml[span.clone()];
        candidate.push_str(&xml[cursor..span.start]);
        if !raw.starts_with("<w:tab") {
            write_text(&mut candidate, raw, &new)?;
        }
        cursor = span.end;
    }
    candidate.push_str(&xml[cursor..]);
    Ok(render(&candidate, before, media, 0)
        .filter(|block| block.html == after.html)
        .map(|_| candidate))
}

#[cfg(test)]
mod tests {
    use super::super::apply_with_lines;
    use super::*;

    fn save_line(body: &str, edited: &str) -> Result<String, String> {
        let xml = format!("<w:document><w:body>{body}</w:body></w:document>");
        let media = MediaMap::empty();
        let original = docx_xml_to_html_with_media(&xml, &media, &mut Vec::new());
        let edited = format!(r#"<p data-mycmux-line="0">{edited}</p>"#);
        apply_with_lines(&xml, &original, &edited, &media, &[]).map(|(xml, _)| xml)
    }

    #[test]
    fn word_save_deletes_a_tab_without_moving_it_to_a_word_space() {
        let body = r#"<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>1.</w:t><w:tab/><w:t>Read the passage</w:t></w:r></w:p>"#;
        let saved = save_line(body, "1.Read the passage").unwrap();
        assert!(saved.contains(&body.replace("<w:tab/>", "")));
        assert!(saved.contains("Read the passage"));
        let body = "<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:tab/><w:t>C D</w:t></w:r></w:p>";
        let saved = save_line(body, "AB C D").unwrap();
        assert!(saved.contains(&body.replacen("<w:tab/>", "", 1)));
        let body = "<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B C</w:t></w:r></w:p>";
        let saved = save_line(body, "B A C").unwrap();
        assert!(saved.contains("<w:t>B</w:t><w:tab/><w:t>A C</w:t>"));
    }

    #[test]
    fn word_save_refuses_an_ambiguous_tab_deletion() {
        for middle in ["<w:t> </w:t>", "<w:tab/>"] {
            let body = format!("<w:p><w:r><w:t>A</w:t><w:tab/>{middle}<w:t>B</w:t></w:r></w:p>");
            assert!(save_line(&body, "A B").unwrap_err().contains("タブ"));
        }
    }

    #[test]
    fn word_save_slices_fixed_content_once_and_keeps_both_link_halves() {
        let xml = r#"<w:p><w:r><w:t>ABC</w:t><w:tab/></w:r><w:hyperlink r:id="rel"><w:r><w:rPr><w:spacing w:val="10"/></w:rPr><w:t>link</w:t></w:r></w:hyperlink><w:r><w:footnoteReference w:id="4"/></w:r><m:oMath><m:r><m:t>42</m:t></m:r></m:oMath></w:p>"#;
        let media = MediaMap::empty();
        let html = docx_xml_to_html_with_media(xml, &media, &mut Vec::new());
        let before = blocks(&html).0.pop().unwrap();
        assert_eq!(before.node.text_contents(), "ABC link142");
        let left = slice(xml, &before, &media, 0..5, false, 0..0)
            .unwrap()
            .unwrap();
        let right = slice(xml, &before, &media, 5..11, true, 0..0)
            .unwrap()
            .unwrap();
        for part in [&left, &right] {
            assert!(part.contains("<w:hyperlink") && part.contains("<w:spacing"));
        }
        assert!(left.contains(">l</w:t>") && left.contains("<w:tab/>"));
        assert!(right.contains(">ink</w:t>") && !right.contains("<w:tab/>"));
        for tag in ["<w:footnoteReference", "<m:oMath>"] {
            assert!(!left.contains(tag) && right.contains(tag));
        }
    }
}
