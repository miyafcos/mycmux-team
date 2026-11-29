use std::collections::HashSet;
use std::fmt;
use std::ops::Range;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpliceError {
    InvalidSourceJson,
    InvalidReplacementJson,
    ExpectedRootObject,
    UnexpectedSyntax,
    DuplicateMember,
}
impl fmt::Display for SpliceError { fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "JSON splice error: {:?}", self) } }
impl std::error::Error for SpliceError {}

fn ws(bytes: &[u8], mut i: usize) -> usize { while i < bytes.len() && bytes[i].is_ascii_whitespace() { i += 1; } i }
fn string_end(bytes: &[u8], mut i: usize) -> Result<usize, SpliceError> {
    if bytes.get(i) != Some(&b'"') { return Err(SpliceError::UnexpectedSyntax); }
    i += 1;
    while i < bytes.len() { match bytes[i] { b'\\' => { i += 2; }, b'"' => return Ok(i + 1), 0..=31 => return Err(SpliceError::UnexpectedSyntax), _ => i += 1 } }
    Err(SpliceError::UnexpectedSyntax)
}
fn value_end(bytes: &[u8], start: usize) -> Result<usize, SpliceError> {
    if start >= bytes.len() { return Err(SpliceError::UnexpectedSyntax); }
    if bytes[start] == b'"' { return string_end(bytes, start); }
    if bytes[start] != b'{' && bytes[start] != b'[' {
        let mut i = start;
        while i < bytes.len() && !matches!(bytes[i], b',' | b'}' | b']') { i += 1; }
        let end = ws_back(bytes, i);
        return if end > start { Ok(end) } else { Err(SpliceError::UnexpectedSyntax) };
    }
    let mut stack = vec![bytes[start]];
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'"' { i = string_end(bytes, i)?; continue; }
        match bytes[i] { b'{' | b'[' => stack.push(bytes[i]), b'}' => { if stack.pop() != Some(b'{') { return Err(SpliceError::UnexpectedSyntax); } if stack.is_empty() { return Ok(i + 1); } }, b']' => { if stack.pop() != Some(b'[') { return Err(SpliceError::UnexpectedSyntax); } if stack.is_empty() { return Ok(i + 1); } }, _ => {} }
        i += 1;
    }
    Err(SpliceError::UnexpectedSyntax)
}
fn ws_back(bytes: &[u8], mut i: usize) -> usize { while i > 0 && bytes[i - 1].is_ascii_whitespace() { i -= 1; } i }
fn root_open(text: &str) -> Result<usize, SpliceError> { let i = ws(text.as_bytes(), 0); if text.as_bytes().get(i) == Some(&b'{') { Ok(i) } else { Err(SpliceError::ExpectedRootObject) } }

struct ObjectMember {
    key: String,
    key_start: usize,
    value: (usize, usize),
    comma: Option<usize>,
}

fn next_object_member(text: &str, position: &mut usize) -> Result<Option<ObjectMember>, SpliceError> {
    let bytes = text.as_bytes();
    let key_start = ws(bytes, *position);
    if bytes.get(key_start) == Some(&b'}') {
        return Ok(None);
    }
    let key_end = string_end(bytes, key_start)?;
    let key = serde_json::from_str(&text[key_start..key_end])
        .map_err(|_| SpliceError::UnexpectedSyntax)?;
    let colon = ws(bytes, key_end);
    if bytes.get(colon) != Some(&b':') {
        return Err(SpliceError::UnexpectedSyntax);
    }
    let start = ws(bytes, colon + 1);
    let end = value_end(bytes, start)?;
    let separator = ws(bytes, end);
    let comma = match bytes.get(separator) {
        Some(b',') => Some(separator),
        Some(b'}') => None,
        _ => return Err(SpliceError::UnexpectedSyntax),
    };
    *position = comma.map_or(separator, |comma| comma + 1);
    Ok(Some(ObjectMember { key, key_start, value: (start, end), comma }))
}

pub fn find_top_level_member(text: &str, key: &str) -> Result<Option<(usize, usize)>, SpliceError> {
    let mut position = root_open(text)? + 1;
    while let Some(member) = next_object_member(text, &mut position)? {
        if member.key == key {
            return Ok(Some(member.value));
        }
    }
    Ok(None)
}

pub(crate) fn ensure_unique_top_level_members(text: &str) -> Result<(), SpliceError> {
    ensure_unique_members_matching(text, |_| true)
}

pub(crate) fn ensure_unique_top_level_member(text: &str, key: &str) -> Result<(), SpliceError> {
    ensure_unique_members_matching(text, |name| name == key)
}

fn ensure_unique_members_matching(
    text: &str, matches: impl Fn(&str) -> bool,
) -> Result<(), SpliceError> {
    let mut position = root_open(text)? + 1;
    let mut seen = HashSet::new();
    while let Some(member) = next_object_member(text, &mut position)? {
        if matches(&member.key) && !seen.insert(member.key) {
            return Err(SpliceError::DuplicateMember);
        }
    }
    Ok(())
}

/// Remove members from an already validated JSON object, preserving the
/// original spelling of retained entries and the surrounding whitespace.
pub(crate) fn without_top_level_members(
    text: &str,
    remove: impl Fn(&str) -> bool,
) -> Result<Option<String>, SpliceError> {
    let mut members = Vec::new();
    let mut position = root_open(text)? + 1;
    while let Some(member) = next_object_member(text, &mut position)? {
        let remove = remove(&member.key);
        members.push((member, remove));
    }
    if members.iter().all(|(_, remove)| !*remove) {
        return Ok(None);
    }

    let last_retained = members.iter().rposition(|(_, remove)| !*remove);
    let mut updated = String::with_capacity(text.len());
    let mut cursor = 0;
    for (index, (member, remove)) in members.into_iter().enumerate() {
        if remove {
            updated.push_str(&text[cursor..member.key_start]);
            cursor = member.value.1;
        }
        // Keep a comma only when its member and a later member both survive.
        if let Some(comma) = member.comma.filter(|_| remove || Some(index) == last_retained) {
            updated.push_str(&text[cursor..comma]);
            cursor = comma + 1;
        }
    }
    updated.push_str(&text[cursor..]);
    Ok(Some(updated))
}

/// Locate each value of an already validated JSON array.
pub(crate) fn array_element_ranges(text: &str) -> Result<Vec<Range<usize>>, SpliceError> {
    let bytes = text.as_bytes();
    let open = ws(bytes, 0);
    if bytes.get(open) != Some(&b'[') {
        return Err(SpliceError::UnexpectedSyntax);
    }
    let mut elements = Vec::new();
    let mut start = ws(bytes, open + 1);
    while bytes.get(start) != Some(&b']') {
        let end = value_end(bytes, start)?;
        elements.push(start..end);
        let separator = ws(bytes, end);
        match bytes.get(separator) {
            Some(b',') => start = ws(bytes, separator + 1),
            Some(b']') => break,
            _ => return Err(SpliceError::UnexpectedSyntax),
        }
    }
    Ok(elements)
}
pub(crate) fn extract_top_level_member<'a>(text: &'a str, key: &str) -> Result<Option<&'a str>, SpliceError> { Ok(find_top_level_member(text, key)?.map(|(s,e)| &text[s..e])) }
pub(crate) fn replace_top_level_member(text: &str, key: &str, new_value_text: &str) -> Result<String, SpliceError> {
    let source: serde_json::Value = serde_json::from_str(text).map_err(|_| SpliceError::InvalidSourceJson)?;
    if !source.is_object() { return Err(SpliceError::ExpectedRootObject); }
    serde_json::from_str::<serde_json::Value>(new_value_text).map_err(|_| SpliceError::InvalidReplacementJson)?;
    if let Some((s,e)) = find_top_level_member(text, key)? { let mut out = String::with_capacity(text.len() - (e-s) + new_value_text.len()); out.push_str(&text[..s]); out.push_str(new_value_text); out.push_str(&text[e..]); return Ok(out); }
    let open = root_open(text)?; let b = text.as_bytes(); let next = ws(b, open + 1); let encoded = serde_json::to_string(key).map_err(|_| SpliceError::UnexpectedSyntax)?;
    let insertion = if b.get(next) == Some(&b'}') { format!("{encoded}:{new_value_text}") } else { format!("{encoded}:{new_value_text},") };
    let mut out = String::with_capacity(text.len() + insertion.len()); out.push_str(&text[..open+1]); out.push_str(&insertion); out.push_str(&text[open+1..]); Ok(out)
}
