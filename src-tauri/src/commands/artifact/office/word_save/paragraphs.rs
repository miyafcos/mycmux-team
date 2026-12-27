//! Reuse the original paragraph XML on both sides of Enter and Backspace.

use super::{
    changed_block, check_edit, check_features, opening_tag, property_span, ranges, text, Block,
    MediaMap, STRUCTURE_ERROR,
};
use quick_xml::{events::Event, Reader};

// Namespace prefixes declared on the paragraph's own tag.
fn declared(xml: &str) -> Result<Vec<(Vec<u8>, Vec<u8>)>, String> {
    let mut reader = Reader::from_str(xml);
    let tag = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
        Event::Start(tag) | Event::Empty(tag) => tag,
        _ => return Err(STRUCTURE_ERROR.into()),
    };
    let mut names = Vec::new();
    for attr in tag.attributes() {
        let attr = attr.map_err(|_| STRUCTURE_ERROR)?;
        if attr.key.as_namespace_binding().is_some() {
            names.push((attr.key.as_ref().to_vec(), attr.value.into_owned()));
        }
    }
    Ok(names)
}

fn join(i: usize, rest: &[usize], raw: &[&str], before: &[Block]) -> Result<String, String> {
    // Rejoining a previous split can put the original ID on a later piece.
    let owner = rest
        .iter()
        .copied()
        .find(|&k| {
            before[i].line.is_some()
                && before[i].line == before[k].line
                && ((!raw[i].contains("paraId=") && raw[k].contains("paraId="))
                    || (!raw[i].contains("<w:numPr") && raw[k].contains("<w:numPr")))
        })
        .unwrap_or(i);
    let start = opening_tag(raw[owner])?;
    let kept = declared(raw[owner])?;
    let mut xml = start
        .strip_suffix("/>")
        .map_or_else(|| start.to_owned(), |tag| format!("{tag}>"));
    xml.push_str(&raw[owner][property_span(raw[owner])?]);
    for k in std::iter::once(i).chain(rest.iter().copied()) {
        let p = raw[k];
        let props = property_span(p)?;
        if k != owner {
            check_features(&p[props.clone()], "")?;
            // The contents move out of the reach of what this tag declares.
            if !declared(p)?.iter().all(|name| kept.contains(name)) {
                return Err(STRUCTURE_ERROR.into());
            }
        }
        if !p.ends_with("/>") {
            xml.push_str(&p[props.end..p.rfind("</").ok_or(STRUCTURE_ERROR)?]);
        }
    }
    xml.push_str("</w:p>");
    Ok(xml)
}

// Keep local namespace declarations and non-unique paragraph attributes.
fn copy_start(xml: &str) -> Result<String, String> {
    let mut reader = Reader::from_str(xml);
    let tag = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
        Event::Start(tag) | Event::Empty(tag) => tag,
        _ => return Err(STRUCTURE_ERROR.into()),
    };
    let mut start = String::from("<w:p");
    for attr in tag.attributes() {
        let attr = attr.map_err(|_| STRUCTURE_ERROR)?;
        let key = attr.key.as_ref();
        if matches!(
            super::xml_local_name(key),
            b"paraId" | b"textId" | b"id" | b"durableId"
        ) {
            continue;
        }
        let value = attr
            .decode_and_unescape_value(reader.decoder())
            .map_err(|_| STRUCTURE_ERROR)?;
        start.push(' ');
        start.push_str(std::str::from_utf8(key).map_err(|_| STRUCTURE_ERROR)?);
        start.push_str("=\"");
        start.push_str(&super::super::escape_html(&value));
        start.push('"');
    }
    start.push('>');
    Ok(start)
}

fn split_properties(mut xml: String, owner: bool, last: bool) -> Result<String, String> {
    if !last {
        for r in ranges(&xml, &[b"w:sectPr"])?.into_iter().rev() {
            xml.replace_range(r, "");
        }
    }
    if !owner {
        // An empty numPr has no numbering instruction to duplicate.
        let props = property_span(&xml)?;
        if let Some(r) = ranges(&xml[props.clone()], &[b"w:numPr"])?.first() {
            let range = props.start + r.start..props.start + r.end;
            if !xml[range.clone()].ends_with("/>") {
                xml.replace_range(range, "");
            }
        }
        for r in ranges(&xml, &[b"w:bookmarkStart", b"w:bookmarkEnd"])?
            .into_iter()
            .rev()
        {
            xml.replace_range(r, "");
        }
        let tag = copy_start(&xml)?;
        let end = opening_tag(&xml)?.len();
        if end == xml.len() {
            return Ok(format!("{tag}</w:p>"));
        }
        xml.replace_range(..end, &tag);
    }
    Ok(xml)
}

// Project the edited line boundaries back through any simultaneous typing.
// For a plain Enter the two streams of characters are identical.
fn split_offsets(before: &Block, after: &[Block], targets: &[usize]) -> (usize, Vec<usize>) {
    let old: Vec<_> = before.node.text_contents().chars().collect();
    let whole = |owner: usize| {
        (
            owner,
            (0..=targets.len())
                .map(|k| if k <= owner { 0 } else { old.len() })
                .collect(),
        )
    };
    if let Some(owner) = targets.iter().position(|&j| after[j].html == before.html) {
        return whole(owner);
    }
    let mut new = Vec::new();
    let mut offsets = vec![0];
    for &j in targets {
        new.extend(after[j].node.text_contents().chars());
        offsets.push(new.len());
    }
    let unchanged = old == new;
    let mut owner = 0;
    let mut best = 0;
    for (k, span) in offsets.windows(2).enumerate() {
        let part = &new[span[0]..span[1]];
        let score = if unchanged {
            part.len()
        } else {
            text::matches(&old, part).len()
        };
        if score > best {
            best = score;
            owner = k;
        }
    }
    if best == old.len() && !old.is_empty() {
        return whole(owner);
    }
    if !unchanged {
        let matches = text::matches(&old, &new);
        for offset in offsets.iter_mut().skip(1).take(targets.len() - 1) {
            if *offset == 0 {
                continue;
            }
            let n = matches.partition_point(|&(_, j)| j < *offset);
            *offset = if *offset == new.len() {
                old.len()
            } else if n == 0 {
                matches.first().map_or(0, |&(i, _)| i)
            } else {
                let (i, j) = matches[n - 1];
                (i + *offset - j).min(matches.get(n).map_or(old.len(), |&(k, _)| k))
            };
        }
        *offsets.last_mut().unwrap() = old.len();
    }
    (owner, offsets)
}

pub(super) fn rewrite(
    i: usize,
    targets: &[usize],
    joined: &[usize],
    raw: &[&str],
    before: &[Block],
    after: &mut [Block],
    media: &MediaMap,
) -> Result<Vec<String>, String> {
    let combined;
    let rendered;
    let (xml, prev) = if joined.is_empty() {
        (raw[i], &before[i])
    } else {
        combined = join(i, joined, raw, before)?;
        let reference = std::iter::once(i)
            .chain(joined.iter().copied())
            .find(|&k| raw[k].contains("footnoteReference"))
            .unwrap_or(i);
        rendered = text::render(&combined, &before[reference], media, 0).ok_or(STRUCTURE_ERROR)?;
        (combined.as_str(), &rendered)
    };
    let trimmed;
    let view;
    let (xml, prev) = if let Some(part) = super::without_deleted(xml, prev, targets, after, media)?
    {
        trimmed = part;
        view = text::render(&trimmed, prev, media, 0).ok_or(STRUCTURE_ERROR)?;
        (trimmed.as_str(), &view)
    } else {
        (xml, prev)
    };
    let mut out = Vec::with_capacity(targets.len());
    if let [j] = targets {
        let block = &after[*j];
        out.push(if prev.html == block.html {
            xml.to_owned()
        } else {
            changed_block(xml, prev, block, media)?
        });
    } else {
        if prev.is_table() {
            return Err(STRUCTURE_ERROR.into());
        }
        let (owner, offsets) = split_offsets(prev, after, targets);
        let mut images = 0;
        let mut notes = 0;
        for (k, &j) in targets.iter().enumerate() {
            let last = k + 1 == targets.len();
            let span = offsets[k]..offsets[k + 1];
            let first_image = images;
            images += after[j].node.select("img").unwrap().count();
            let Some(piece) = text::slice(xml, prev, media, span, last, first_image..images)?
            else {
                check_edit(xml)?;
                return Err(STRUCTURE_ERROR.into());
            };
            let piece = split_properties(piece, k == owner, last)?;
            let origin = text::render(&piece, prev, media, notes).ok_or(STRUCTURE_ERROR)?;
            notes += origin.node.select("sup").unwrap().count();
            out.push(if origin.html == after[j].html {
                piece
            } else {
                changed_block(&piece, &origin, &after[j], media)?
            });
        }
    }
    check_features(xml, &out.concat())?;
    Ok(out)
}
