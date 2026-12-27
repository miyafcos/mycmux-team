use super::super::super::write_docx_document_xml_atomic;
use super::super::{
    append_xml_text, docx_xml_to_html_with_media, escape_docx_text, html_attr,
    html_fragment_to_docx_document_xml, read_docx_with_html, xml_attr_value, MediaMap,
};
use super::{
    blocks, check_features, element_name, feature_error, first, html_body, numbered_html,
    property_span, ranges, Block, LINE, STRUCTURE_ERROR,
};
use kuchikiki::{NodeData, NodeRef};
use quick_xml::{events::Event, Reader};
use std::collections::BTreeMap;
use std::fmt::Write;
use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};

fn documents(dir: &Path, paths: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_dir() {
            documents(&path, paths)?;
        } else if kind.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("docx"))
        {
            paths.push(path);
        }
    }
    Ok(())
}

type Edit = (Range<usize>, String);

// Count the editable characters of a cell across all its paragraphs.
// A nested table supplies its own cells, separate from the surrounding text.
fn collect_edits(xml: &str, base: usize, groups: &mut [Vec<Edit>; 2]) -> Result<(), String> {
    for block in ranges(xml, &[b"w:p", b"w:tc"])? {
        let part = &xml[block.clone()];
        let mut texts = Vec::new();
        for span in ranges(part, &[b"w:t", b"w:tbl"])? {
            let raw = &part[span.clone()];
            let start = base + block.start + span.start;
            if raw.starts_with("<w:tbl") {
                collect_edits(raw, start, groups)?;
                continue;
            }
            let mut reader = Reader::from_str(raw);
            if !matches!(reader.read_event(), Ok(Event::Start(_))) {
                continue;
            }
            let content_start = start + reader.buffer_position() as usize;
            let content_end = start + raw.rfind("</").ok_or(STRUCTURE_ERROR)?;
            let mut text = String::new();
            append_xml_text(&mut reader, &mut text);
            if !text.is_empty() {
                texts.push((content_start..content_end, text));
            }
        }
        if texts.iter().all(|(_, text)| text.trim().is_empty()) {
            continue;
        }
        let mut middle = texts.iter().map(|(_, s)| s.chars().count()).sum::<usize>() / 2;
        for (span, mut text) in texts {
            if let Some((at, _)) = text.char_indices().nth(middle) {
                text.insert(at, '追');
                groups[usize::from(part.starts_with("<w:tc"))]
                    .push((span, escape_docx_text(&text)));
                break;
            }
            middle -= text.chars().count();
        }
    }
    Ok(())
}

// At a run boundary either adjacent w:t may receive the character.
fn only_one_text_changed(before: &str, after: &str) -> bool {
    let (Ok(old), Ok(new)) = (ranges(before, &[b"w:t"]), ranges(after, &[b"w:t"])) else {
        return false;
    };
    if old.len() != new.len() {
        return false;
    }
    for (a, b) in old.into_iter().zip(new) {
        if before[a.clone()] != after[b.clone()] {
            return before[..a.start] == after[..b.start] && before[a.end..] == after[b.end..];
        }
    }
    false
}

// Never print a file name, a raw error or text from a document.
pub(super) fn refusal(error: &str) -> Option<&'static str> {
    if error == STRUCTURE_ERROR {
        return Some("段落や表の特定");
    }
    [
        "フィールド",
        "コメント",
        "変更履歴",
        "数式",
        "タブ",
        "脚注",
        "文末脚注",
        "画像や図形",
        "埋め込みの資料",
        "特殊文字",
        "ルビ",
        "入れ子の表",
        "段落番号",
        "結合したセル",
        "リンク",
        "入力欄",
        "改ページや段区切り",
        "複数の段落を含むセル",
        "ブックマーク",
        "セクション区切り",
    ]
    .into_iter()
    .find(|name| feature_error(name) == error)
}

// Enter clones inline ancestors at the caret, including a link or a bold run.
fn keep_half(node: &NodeRef, mut at: usize, left: bool) {
    for child in node.children().collect::<Vec<_>>() {
        let text = child.text_contents();
        let len = text.chars().count();
        if at == 0 || len <= at {
            if left == (at == 0) {
                child.detach();
            }
        } else if let NodeData::Text(_) = child.data() {
            let pos = text.char_indices().nth(at).unwrap().0;
            let part = if left { &text[..pos] } else { &text[pos..] };
            child.insert_before(NodeRef::new_text(part.to_owned()));
            child.detach();
        } else {
            keep_half(&child, at, left);
        }
        at = at.saturating_sub(len);
    }
}

fn split(html: &str, middle: usize) -> String {
    let mut result = String::new();
    for left in [true, false] {
        let (parts, _) = blocks(html);
        let node = &parts[0].node;
        keep_half(node, middle, left);
        result.push_str(&node.to_string());
    }
    result
}

#[test]
fn word_save_real_edit_splits_the_inline_style_at_the_caret() {
    let edited = split("<p><strong>太字</strong>の四行目です。</p>", 1);
    assert_eq!(
        numbered_html(&edited, Some(&[Some(4), Some(4)])).replace('\n', ""),
        r#"<p data-mycmux-line="4"><strong>太</strong></p><p data-mycmux-line="4"><strong>字</strong>の四行目です。</p>"#
    );
}

fn content(html: &str) -> Range<usize> {
    html.find('>').unwrap() + 1..html.rfind("</").unwrap()
}

fn row_spans(xml: &str) -> Result<Vec<Range<usize>>, String> {
    let body = ranges(xml, &[b"w:body"])?
        .into_iter()
        .next()
        .ok_or(STRUCTURE_ERROR)?;
    Ok(ranges(&xml[body.clone()], &[b"w:p", b"w:tbl"])?
        .into_iter()
        .map(|r| body.start + r.start..body.start + r.end)
        .collect())
}

#[derive(Clone, Copy)]
enum Action {
    Split { owner: usize },
    Join,
    Indent,
    Delete(usize),
}

#[derive(Clone, Copy)]
struct RowEdit {
    at: usize,
    action: Action,
}

// Edge wraps all three lines together, then wraps each line separately.
// Add the actual DOM wrappers *after* numbering to exercise their parsing.
fn indent_three(marked: &str, at: usize) -> String {
    const OPEN: &str = r#"<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px;">"#;
    let mut html = String::new();
    for node in html_body(marked).children() {
        let line = html_attr(&node, LINE).and_then(|s| s.parse::<usize>().ok());
        if let Some(i) = line.filter(|i| (at..at + 3).contains(i)) {
            if i == at {
                html.push_str(OPEN);
            }
            html.push_str(OPEN);
            html.push_str(&node.to_string());
            html.push_str("</blockquote>");
            if i == at + 2 {
                html.push_str("</blockquote>");
            }
        } else {
            html.push_str(&node.to_string());
        }
    }
    html
}

#[test]
fn word_save_real_edit_indents_each_selected_line_twice() {
    let marked = numbered_html("<p>A</p><h2>B</h2><p>C</p><p>D</p><p>E</p>", None);
    let edited = indent_three(&marked, 1);
    assert_eq!(edited.matches("<blockquote ").count(), 4);
    let rows = blocks(&edited).0;
    assert_eq!(rows.len(), 5);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row.line, Some(i));
        assert_eq!(
            row.html.contains("margin-left:0.83in;"),
            (1..4).contains(&i)
        );
    }
}

fn normalized(html: &str, include_notes: bool) -> String {
    let (blocks, notes) = blocks(html);
    let mut view: String = blocks.into_iter().map(|block| block.html).collect();
    if include_notes {
        view.push_str(&notes.concat());
    }
    view
}

// Compare the actual Word measurement independently of the HTML parser.
fn indent_properties(row: &str) -> Result<(u32, String), String> {
    let props = &row[property_span(row)?];
    let ind = first(props, b"w:ind")?;
    let mut reader = Reader::from_str(ind);
    let value = match reader.read_event().map_err(|_| STRUCTURE_ERROR)? {
        Event::Empty(tag) | Event::Start(tag) => xml_attr_value(&tag, b"left")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        _ => 0,
    };
    let rest = if props.is_empty() || props.ends_with("/>") {
        "<w:pPr></w:pPr>".to_owned()
    } else {
        props.replacen(ind, "", 1)
    };
    Ok((value, rest))
}

impl Action {
    fn sizes(self) -> (usize, usize) {
        match self {
            Action::Split { .. } => (1, 2),
            Action::Join => (2, 1),
            Action::Indent => (3, 3),
            Action::Delete(n) => (n, 1),
        }
    }
}

impl RowEdit {
    // The location comes from the simulated action, never from the matching
    // decision in the converter.
    fn check(&self, before: &[&str], saved: &str) -> Result<(bool, bool), String> {
        let after: Vec<_> = row_spans(saved)?.into_iter().map(|r| &saved[r]).collect();
        let i = self.at;
        let (from, to) = self.action.sizes();
        if before.len() < i + from || after.len() < i + to {
            return Err(STRUCTURE_ERROR.into());
        }
        let untouched = before[..i] == after[..i] && before[i + from..] == after[i + to..];
        let old = &before[i..i + from];
        let new = &after[i..i + to];
        let props = &old[0][property_span(old[0])?];
        let mut protected = old.concat();
        let properties = match self.action {
            Action::Split { owner } => {
                let section = first(props, b"w:sectPr")?;
                let number = first(props, b"w:numPr")?;
                let mut kept = true;
                for (k, row) in new.iter().enumerate() {
                    let mut expected = props.to_owned();
                    if k == 0 {
                        expected = expected.replacen(section, "", 1);
                    }
                    if k != owner && !number.is_empty() && !number.ends_with("/>") {
                        expected = expected.replacen(number, "", 1);
                    }
                    kept &= &row[property_span(row)?] == expected.as_str();
                }
                kept
            }
            Action::Join => &new[0][property_span(new[0])?] == props,
            Action::Indent => {
                let mut kept = true;
                for (a, b) in old.iter().zip(new) {
                    let (left, other) = indent_properties(a)?;
                    let (right, saved_other) = indent_properties(b)?;
                    // The original indent is displayed to the nearest 0.01 inch.
                    kept &= other == saved_other && right.abs_diff(left.saturating_add(1200)) <= 7;
                }
                kept
            }
            Action::Delete(_) => {
                // Only invisible breaks must survive the selected content.
                protected = ranges(&protected, &[b"w:br", b"w:sectPr"])?
                    .into_iter()
                    .map(|r| &protected[r])
                    .collect();
                &new[0][property_span(new[0])?] == props
            }
        };
        let features = check_features(&protected, &new.concat());
        Ok((untouched, properties && features.is_ok()))
    }
}

const OPERATIONS: [&str; 7] = [
    "1字追記",
    "行の中央でEnter",
    "次の行とつなぐ",
    "空行の追加",
    "3行を2回字下げ",
    "複数行の削除",
    "画像の行の後ろでEnter",
];

#[derive(Default)]
struct Counts {
    attempts: [usize; 2],
    skipped: usize,
    saved: usize,
    refused: usize,
    differences: [usize; 4],
    failed: usize,
    errors: usize,
    reasons: BTreeMap<&'static str, usize>,
}

impl Counts {
    fn issue(&mut self, reason: &'static str) {
        self.errors += 1;
        *self.reasons.entry(reason).or_default() += 1;
    }

    fn add(&mut self, other: Counts) {
        for (a, b) in self.attempts.iter_mut().zip(other.attempts) {
            *a += b;
        }
        for (a, b) in self.differences.iter_mut().zip(other.differences) {
            *a += b;
        }
        self.skipped += other.skipped;
        self.saved += other.saved;
        self.refused += other.refused;
        self.failed += other.failed;
        self.errors += other.errors;
        for (reason, n) in other.reasons {
            *self.reasons.entry(reason).or_default() += n;
        }
    }

    fn row(&self, table: &mut String, id: &str, operation: &str) {
        let issues = self
            .reasons
            .iter()
            .map(|(label, count)| format!("{label} {count}"))
            .collect::<Vec<_>>()
            .join("、");
        let [view, xml, properties, refusal] = self.differences;
        writeln!(
            table,
            "{id} | {operation} | {} | {} | {} | {} | {} | {}/{view} | {}/{xml} | {properties} | {refusal} | {} | {} | {issues}",
            self.attempts[0],
            self.attempts[1],
            self.skipped,
            self.saved,
            self.refused,
            self.saved - view,
            self.saved - xml,
            self.failed,
            self.errors,
        )
        .unwrap();
    }
}

struct Sample<'a> {
    work: &'a Path,
    bytes: &'a [u8],
    xml: &'a str,
    media: &'a MediaMap,
    rows: Vec<&'a str>,
    ids: Vec<Option<usize>>,
}

impl Sample<'_> {
    // Exercise the production converter and writer on a fresh copy, without
    // creating backups or previews in the user's profile.
    fn attempt(&self, counts: &mut Counts, expected: &str, edit: Option<RowEdit>) {
        if fs::write(self.work, self.bytes).is_err() {
            counts.issue("作業用コピー失敗");
            return;
        }
        let mut ids = self.ids.clone();
        if let Some(RowEdit { at, action }) = edit {
            match action {
                Action::Split { .. } => ids.insert(at, Some(at)),
                Action::Join => {
                    ids.remove(at + 1);
                }
                Action::Delete(n) => {
                    ids.drain(at + 1..at + n);
                }
                Action::Indent => {}
            }
        }
        let mut edited = numbered_html(expected, Some(&ids));
        if let Some(RowEdit {
            at,
            action: Action::Indent,
        }) = edit
        {
            edited = indent_three(&edited, at);
        }
        let result = html_fragment_to_docx_document_xml(self.work, &edited, Some(&self.ids), None);
        let (body, saved_ids, _) = match result {
            Ok(pair) => pair,
            Err(error) => {
                counts.refused += 1;
                let reason = refusal(&error);
                let label = if error == super::CONTENT_ERROR {
                    "行や文字の差異"
                } else {
                    reason.unwrap_or("想定外の拒否")
                };
                *counts.reasons.entry(label).or_default() += 1;
                let unchanged = fs::read(self.work).is_ok_and(|b| b == self.bytes);
                if !unchanged || reason.is_none() {
                    counts.differences[3] += 1;
                    counts.failed += 1;
                }
                return;
            }
        };
        if write_docx_document_xml_atomic(self.work, &body).is_err() {
            counts.issue("書込失敗");
            return;
        }
        counts.saved += 1;
        let Ok((saved, reopened, _)) = read_docx_with_html(self.work) else {
            counts.issue("再読失敗");
            counts.differences[0] += 1;
            counts.differences[1] += 1;
            counts.differences[2] += 1;
            counts.failed += 1;
            return;
        };
        let (view, xml, properties) = if let Some(change) = edit {
            let view = match change.action {
                Action::Indent => normalized(&reopened, true) == normalized(&edited, true),
                Action::Delete(n) => {
                    // The live editor keeps the old notes; reopening must only
                    // number references that remain in the document.
                    let i = change.at;
                    let mut rows = self.rows.clone();
                    let props = property_span(rows[i]).unwrap_or_default();
                    let blank = format!("<w:p>{}</w:p>", &rows[i][props]);
                    rows.splice(i..i + n, [blank.as_str()]);
                    let body =
                        docx_xml_to_html_with_media(&rows.concat(), self.media, &mut Vec::new());
                    normalized(&reopened, false) == normalized(&body, false)
                }
                _ => normalized(&reopened, true) == expected,
            };
            let (untouched, kept) = change.check(&self.rows, &saved).unwrap_or((false, false));
            (view, untouched, kept)
        } else {
            // Requiring the entire XML outside a single w:t to be identical
            // also verifies paragraph properties inside nested tables.
            (
                reopened == expected,
                only_one_text_changed(self.xml, &saved),
                check_features(self.xml, &saved).is_ok(),
            )
        };
        let properties = properties && ids == saved_ids;
        counts.differences[0] += usize::from(!view);
        counts.differences[1] += usize::from(!xml);
        counts.differences[2] += usize::from(!properties);
        counts.failed += usize::from(!view || !xml || !properties);
    }
}

fn try_document(
    copy: &Path,
    work: &Path,
    counts: &mut [Counts; OPERATIONS.len()],
) -> Result<(), &'static str> {
    let (xml, html, media) = read_docx_with_html(copy).map_err(|_| "読込失敗")?;
    let bytes = fs::read(copy).map_err(|_| "読込失敗")?;
    let (parts, asides) = blocks(&html);
    let spans = row_spans(&xml).map_err(|_| "XML読込失敗")?;
    if spans.len() != parts.len() {
        return Err("元の行数と表示の差異");
    }
    let mut sampled = Vec::new();
    let sample = Sample {
        work,
        bytes: &bytes,
        xml: &xml,
        media: &media,
        rows: spans.iter().map(|r| &xml[r.clone()]).collect(),
        ids: (0..parts.len()).map(Some).collect(),
    };
    let notes = html.find("<aside>").map_or("", |at| &html[at..]);
    let mut groups = [Vec::new(), Vec::new()];
    collect_edits(&xml, 0, &mut groups).map_err(|_| "XML読込失敗")?;
    for (kind, edits) in groups.iter().enumerate() {
        let count = edits.len().min(40 - groups[1 - kind].len().min(20));
        for i in 0..count {
            let (span, replacement) = &edits[(2 * i + 1) * edits.len() / (2 * count)];
            if kind == 0 {
                sampled.push(spans.partition_point(|r| r.end <= span.start));
            }
            let mut expected = xml.clone();
            expected.replace_range(span.clone(), replacement);
            let mut edited = docx_xml_to_html_with_media(&expected, &media, &mut Vec::new());
            edited.push_str(notes);
            if edited == html {
                counts[0].issue("表示に反映されない文字");
                continue;
            }
            counts[0].attempts[kind] += 1;
            sample.attempt(&mut counts[0], &edited, None);
        }
    }

    // Only body paragraphs and headings get a caret between two characters.
    // Cells share a single table ID and remain in the text-edit sample above.
    let paragraph = |part: &Block| {
        matches!(
            element_name(&part.node).as_deref(),
            Some("p" | "h1" | "h2" | "h3")
        )
    };
    let mut selected = Vec::new();
    let mut extra = Vec::new();
    let mut source = String::new();
    let mut offsets = vec![0];
    for (i, part) in parts.iter().enumerate() {
        source.push_str(&part.html);
        offsets.push(source.len());
        if paragraph(part) {
            let middle = part.node.text_contents().chars().count() / 2;
            if middle > 0 {
                if sampled.contains(&i) {
                    selected.push((i, middle));
                } else {
                    extra.push((i, middle));
                }
            }
        }
    }
    source.push_str(&asides.concat());
    // Include the same locations as the text test, then fill unused slots.
    let n = extra.len().min(40 - selected.len());
    selected.extend((0..n).map(|k| extra[(2 * k + 1) * extra.len() / (2 * n)]));
    let attempt = |result: &mut Counts, at: usize, action: Action, replacement: &str| {
        let mut edited = source.clone();
        let (from, _) = action.sizes();
        edited.replace_range(offsets[at]..offsets[at + from], replacement);
        result.attempts[0] += 1;
        sample.attempt(result, &edited, Some(RowEdit { at, action }));
    };
    for (at, middle) in selected {
        let row = &parts[at].html;
        let owner = parts[at].node.text_contents().chars().count() % 2;
        attempt(
            &mut counts[1],
            at,
            Action::Split { owner },
            &split(row, middle),
        );
        if let Some(next) = parts
            .get(at + 1)
            .filter(|p| paragraph(p) && !p.node.text_contents().is_empty())
        {
            let mut joined = row.clone();
            joined.insert_str(content(row).end, &next.html[content(&next.html)]);
            attempt(&mut counts[2], at, Action::Join, &joined);
        } else {
            counts[2].skipped += 1;
        }
        let mut blank = row.clone();
        blank.replace_range(content(row), "<br>");
        blank.push_str(row);
        attempt(&mut counts[3], at, Action::Split { owner: 1 }, &blank);
    }

    // Sample each operation independently so a picture-only line or a short
    // paragraph does not need an editable character in the middle.
    let mut candidates = [Vec::new(), Vec::new(), Vec::new()];
    for (at, part) in parts.iter().enumerate().filter(|(_, p)| paragraph(p)) {
        if parts
            .get(at..at + 3)
            .is_some_and(|rows| rows.iter().all(paragraph))
        {
            candidates[0].push((at, Action::Indent));
        }
        // A table may fall between the selection endpoints.
        if let Some(n) = (2..=3)
            .rev()
            .find(|&n| parts.get(at + n - 1).is_some_and(paragraph))
        {
            candidates[1].push((at, Action::Delete(n)));
        }
        // A page break after the picture is shown as a line break too. Enter
        // after it is refused with a reason, so such a row is not a sample.
        if part.node.select_first("img").is_ok() && !part.html.contains("<br>") {
            candidates[2].push((at, Action::Split { owner: 0 }));
        }
    }
    for (result, choices) in counts[4..].iter_mut().zip(candidates) {
        let count = choices.len().min(10);
        for k in 0..count {
            let (at, action) = choices[(2 * k + 1) * choices.len() / (2 * count)];
            if matches!(action, Action::Indent) {
                result.attempts[0] += 1;
                sample.attempt(result, &source, Some(RowEdit { at, action }));
            } else {
                let row = &parts[at].html;
                let mut blank = row.clone();
                blank.replace_range(content(row), "<br>");
                if matches!(action, Action::Split { .. }) {
                    blank.insert_str(0, row);
                }
                attempt(result, at, action, &blank);
            }
        }
    }
    Ok(())
}

#[test]
#[ignore]
fn word_save_on_real_files() -> Result<(), &'static str> {
    let folder =
        std::env::var_os("MYCMUX_WORD_FOLDER").ok_or("MYCMUX_WORD_FOLDER を指定してください")?;
    let mut paths = Vec::new();
    documents(Path::new(&folder), &mut paths).map_err(|_| "フォルダを読めません")?;
    paths.sort();
    let dir = tempfile::tempdir().map_err(|_| "一時フォルダを作れません")?;
    let copies: Vec<_> = paths
        .iter()
        .enumerate()
        .map(|(index, source)| {
            let dest = dir.path().join(format!("{}.docx", index + 1));
            fs::copy(source, &dest)
                .map(|_| dest)
                .map_err(|_| "コピー失敗")
        })
        .collect();

    let mut table = String::from("番号 | 操作 | 段落 | セル | 対象外 | 保存 | 拒否 | 表示一致/差異 | XML一致/差異 | 要素・段落設定・行番号の差異 | 拒否時の原本・理由違反 | 4条件違反 | 試験失敗 | 拒否理由・試験エラーと件数\n");
    let mut total: [Counts; OPERATIONS.len()] = Default::default();
    let work = dir.path().join("edit.docx");
    for (index, copy) in copies.into_iter().enumerate() {
        let mut counts = Default::default();
        if let Err(reason) = copy.and_then(|path| try_document(&path, &work, &mut counts)) {
            for count in &mut counts {
                count.issue(reason);
            }
        }
        for (op, count) in counts.into_iter().enumerate() {
            count.row(&mut table, &(index + 1).to_string(), OPERATIONS[op]);
            total[op].add(count);
        }
    }
    for (op, count) in total.iter().enumerate() {
        count.row(&mut table, "合計", OPERATIONS[op]);
    }
    println!("{table}");
    assert!(total[0].saved > 0 && total[0].refused == 0);
    for op in [4, 6] {
        assert_eq!(total[op].refused, 0, "{}", OPERATIONS[op]);
    }
    assert!(total.iter().all(|c| c.failed == 0 && c.errors == 0));
    Ok(())
}
