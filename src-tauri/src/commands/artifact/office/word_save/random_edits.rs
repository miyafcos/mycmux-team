//! Replay Word edits without a ZIP round trip or an external random generator.

use super::super::{docx_xml_to_html, docx_xml_to_html_with_media, MediaImage};
use super::{apply_with_lines, check_features, first, ranges, real_files::refusal, MediaMap};
use std::ops::Range;
use std::time::Instant;

struct Random(u32);

impl Random {
    fn pick(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0 as usize % n
    }
}

// Different spacing on every paragraph makes a misplaced pPr visible to the test.
fn samples() -> Vec<(String, String)> {
    [
        "<w:r><w:t>一行目の文です。</w:t></w:r>",
        "<w:r><w:t>第1章　はじめに</w:t></w:r>",
        r#"<w:hyperlink r:id="link"><w:r><w:t>リンク先</w:t></w:r></w:hyperlink>"#,
        r#"<w:r><w:t>参考資料</w:t><w:footnoteReference w:id="5"/></w:r>"#,
        "<w:r><w:ruby><w:rt><w:r><w:t>かんじ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase></w:ruby></w:r>",
        "<w:r><w:t>計算式</w:t></w:r><m:oMath><m:r><m:t>42</m:t></m:r></m:oMath>",
        "<w:r><w:t>氏名</w:t><w:tab/><w:t>点数</w:t></w:r>",
        "<w:r><w:t>番号付き</w:t></w:r>",
        r#"<w:bookmarkStart w:id="8" w:name="mark"/><w:r><w:t>目印</w:t></w:r><w:bookmarkEnd w:id="8"/>"#,
        "",
        "<w:r><w:t>甲乙丙</w:t></w:r>",
        r#"<w:r><w:t>改頁前</w:t><w:br w:type="page"/></w:r>"#,
    ]
    .into_iter()
    .enumerate()
    .map(|(i, content)| {
        let props = match i {
            1 => r#"<w:pStyle w:val="Heading2"/>"#,
            7 => r#"<w:numPr><w:numId w:val="1"/></w:numPr>"#,
            _ => "",
        };
        let mut raw = format!(
            r#"<w:p w14:paraId="{:08X}"><w:pPr>{props}<w:spacing w:line="{}"/></w:pPr>{content}</w:p>"#,
            i + 1, 240 + i
        );
        if i == 10 {
            raw = format!("<w:tbl><w:tr><w:tc>{raw}</w:tc></w:tr></w:tbl>");
        }
        let html = docx_xml_to_html(&raw);
        (raw, html)
    })
    .collect()
}

#[derive(Clone)]
struct Row {
    // The editor marker can move independently of the paragraph on disk.
    marker: usize,
    source: usize,
    html: String,
    untouched: bool,
    // Byte offset of the surviving suffix from source + 1 after a selection.
    tail: Option<usize>,
}

impl Row {
    fn contents(&self) -> Range<usize> {
        if self.html.starts_with("<table") {
            self.html.find("<td>").unwrap() + 4..self.html.find("</td>").unwrap()
        } else {
            self.html.find('>').unwrap() + 1..self.html.rfind("</").unwrap()
        }
    }

    fn inner(&self) -> &str {
        match &self.html[self.contents()] {
            "<br>" => "",
            s => s,
        }
    }

    // Choose carets in actual text, never in a tag, a formula or a footnote label.
    fn text(&self) -> &str {
        self.inner().split('<').next().unwrap()
    }

    fn middle(&self, rng: &mut Random) -> usize {
        let n = self.text().chars().count();
        self.text()
            .char_indices()
            .nth(1 + rng.pick(n - 1))
            .unwrap()
            .0
    }

    fn replace(&mut self, value: &str) {
        let span = self.contents();
        self.html
            .replace_range(span, if value.is_empty() { "<br>" } else { value });
        self.untouched = false;
    }

    fn type_char(&mut self, rng: &mut Random) {
        let mut inner = self.inner().to_owned();
        let n = rng.pick(self.text().chars().count() + 1);
        let pos = self
            .text()
            .char_indices()
            .nth(n)
            .map_or(self.text().len(), |(i, _)| i);
        if let Some(at) = &mut self.tail {
            if pos < *at {
                *at += '追'.len_utf8();
            }
        }
        inner.insert(pos, '追');
        self.replace(&inner);
    }
}

#[derive(Clone, Copy, Debug)]
enum Edit {
    Type,
    Delete,
    Enter,
    Join,
    Across,
    Whole,
    Blank,
    Move,
}

fn edit(rows: &mut Vec<Row>, removed: &mut Vec<usize>, rng: &mut Random) -> Edit {
    use Edit::*;
    let op = [Type, Delete, Enter, Join, Across, Whole, Blank, Move][rng.pick(8)];
    let start = rng.pick(rows.len());
    let at = (0..rows.len())
        .map(|n| (start + n) % rows.len())
        .find(|&i| {
            let row = &rows[i];
            if row.marker != row.source {
                return false;
            }
            let paragraph = row.untouched && !row.html.starts_with("<table");
            match op {
                Type => true,
                Delete => !row.text().is_empty(),
                Enter => paragraph && row.text().chars().count() > 1,
                Blank => paragraph && !row.text().is_empty(),
                Whole | Move => row.untouched,
                Join | Across => {
                    paragraph
                        && row.text().chars().count() > 1
                        && rows.get(i + 1).is_some_and(|next| {
                            next.untouched
                                && next.marker == next.source
                                && row.source + 1 == next.source
                                && !next.html.starts_with("<table")
                                && next.text().chars().count() > 1
                        })
                }
            }
        });
    let Some(i) = at else {
        rows.iter_mut()
            .find(|r| r.marker == r.source)
            .unwrap()
            .type_char(rng);
        return Type;
    };
    match op {
        Type => rows[i].type_char(rng),
        Delete => {
            let mut inner = rows[i].inner().to_owned();
            let n = rng.pick(rows[i].text().chars().count());
            let pos = rows[i].text().char_indices().nth(n).unwrap().0;
            let ch = inner.remove(pos);
            if let Some(mut at) = rows[i].tail {
                if pos < at {
                    at -= ch.len_utf8();
                }
                if inner[at..].chars().all(|c| c == '追') {
                    removed.push(rows[i].source + 1);
                    rows[i].tail = None;
                } else {
                    rows[i].tail = Some(at);
                }
            }
            rows[i].replace(&inner);
        }
        Enter | Blank => {
            let mut right = rows[i].clone();
            let pos = if matches!(op, Blank) {
                0
            } else {
                right.middle(rng)
            };
            let inner = right.inner().to_owned();
            rows[i].replace(&inner[..pos]);
            right.replace(&inner[pos..]);
            rows.insert(i + 1, right);
        }
        Join | Across => {
            let right = rows.remove(i + 1);
            let (head, tail) = if matches!(op, Across) {
                (
                    &rows[i].inner()[..rows[i].middle(rng)],
                    &right.inner()[right.middle(rng)..],
                )
            } else {
                (rows[i].inner(), right.inner())
            };
            let at = head.len();
            let value = format!("{head}{tail}");
            rows[i].tail = Some(at);
            rows[i].replace(&value);
        }
        Whole => {
            let gone = rows.remove(i);
            removed.push(gone.source);
            // A selection from one line start to the next leaves the first marker.
            if let Some(next) = rows.get_mut(i) {
                if next.source == gone.source + 1
                    && next.marker == next.source
                    && next.untouched
                    && gone.html.starts_with("<p>")
                    && next.html.starts_with("<p>")
                    && !next.text().is_empty()
                    && rng.pick(2) == 0
                {
                    next.marker = gone.marker;
                }
            }
        }
        Move => {
            let row = rows.remove(i);
            let j = (i + 1 + rng.pick(rows.len())) % (rows.len() + 1);
            rows.insert(j, row);
        }
    }
    op
}

// Reassemble each source's surviving text from the edits, not from the saved
// XML. Enter splits one source across rows; a join puts two in the same row.
fn deleted_labels(rows: &[Row], source: usize) -> impl Iterator<Item = &'static str> {
    let content: String = rows
        .iter()
        .filter_map(|row| match row.tail {
            Some(at) if row.source + 1 == source => Some(&row.inner()[at..]),
            Some(at) if row.source == source => Some(&row.inner()[..at]),
            None if row.source == source => Some(row.inner()),
            _ => None,
        })
        .collect();
    // In these samples the bookmark, link and ruby each cover all the text
    // in their paragraph. Formula and note labels have their own boundaries.
    let cleared = content.is_empty();
    [
        ("w:bookmarkStart", cleared),
        ("w:bookmarkEnd", cleared),
        ("w:hyperlink", cleared),
        ("w:ruby", cleared),
        ("w:footnoteReference", !content.contains("<sup>")),
        ("m:oMath", !content.contains("mycmux-equation")),
    ]
    .into_iter()
    .filter_map(|(tag, deleted)| deleted.then_some(tag))
}

// Compare with the edit history, independently of which originals the writer matched.
fn check_rows(before: &str, saved: &str, rows: &[Row], removed: &[usize], case: &str) {
    let old = ranges(before, &[b"w:p", b"w:tbl"]).unwrap();
    let new = ranges(saved, &[b"w:p", b"w:tbl"]).unwrap();
    assert_eq!(new.len(), rows.len(), "{case}");
    // Untouched rows cancel byte for byte; only count features in the remaining XML.
    let mut skip = vec![false; old.len()];
    let mut changed = String::new();
    for &i in removed {
        assert!(
            !before[old[i].clone()].contains(r#"w:type="page""#),
            "{case}"
        );
        // Each feature occurs on just one of these samples.
        for tag in [
            "<w:hyperlink",
            "<w:ruby>",
            "<w:bookmarkStart",
            "<w:bookmarkEnd",
            "<w:numPr",
            "<w:footnoteReference",
            "<m:oMath>",
        ] {
            if before[old[i].clone()].contains(tag) {
                assert!(!saved.contains(tag), "{case}: deleted {tag}");
            }
        }
        skip[i] = true;
    }
    for (row, span) in rows.iter().zip(new) {
        let previous = &before[old[row.source].clone()];
        let current = &saved[span];
        if row.untouched {
            assert_eq!(previous, current, "{case}: source {}", row.source);
            skip[row.source] = true;
        } else {
            changed.push_str(current);
            let original = first(previous, b"w:pPr").unwrap();
            let props = first(current, b"w:pPr").unwrap();
            if original.contains("<w:numPr")
                && !props.contains("<w:numPr")
                && rows.iter().filter(|r| r.source == row.source).count() > 1
            {
                let number = first(original, b"w:numPr").unwrap();
                assert_eq!(original.replace(number, ""), props, "{case}");
            } else {
                assert_eq!(original, props, "{case}: source {}", row.source);
            }
        }
    }
    let mut retained = String::new();
    for (i, span) in old.into_iter().enumerate() {
        if skip[i] {
            continue;
        }
        let mut original = before[span].to_owned();
        for tag in deleted_labels(rows, i) {
            if original.contains(tag) {
                let object = first(&original, tag.as_bytes()).unwrap();
                assert!(
                    !object.is_empty() && !saved.contains(tag),
                    "{case}: source {i} retained deleted {tag}"
                );
                original = original.replace(object, "");
            }
        }
        retained.push_str(&original);
    }
    check_features(&retained, &changed).unwrap_or_else(|reason| panic!("{case}: {reason}"));
    assert_eq!(
        retained.matches("<w:numPr").count(),
        changed.matches("<w:numPr").count(),
        "{case}"
    );
}

// The samples have at most one instance of each protected feature. A refusal
// must name one affected by the edit, never a different or deleted paragraph.
fn at_risk(reason: &str, xml: &str, rows: &[Row], removed: &[usize]) -> bool {
    let tag = match refusal(reason) {
        Some("リンク") => "<w:hyperlink",
        Some("ルビ") => "<w:ruby>",
        Some("脚注") => "<w:footnoteReference",
        Some("ブックマーク") => "<w:bookmarkStart",
        Some("段落番号") => "<w:numPr",
        Some("数式") => "<m:oMath>",
        Some("タブ") => "<w:tab/",
        Some("改ページや段区切り") => "<w:br ",
        _ => return false,
    };
    let Some(i) = ranges(xml, &[b"w:p", b"w:tbl"])
        .unwrap()
        .into_iter()
        .position(|s| xml[s].contains(tag))
    else {
        return false;
    };
    if deleted_labels(rows, i).any(|name| tag.contains(name)) {
        return false;
    }
    if removed.contains(&i) {
        return tag == "<w:br ";
    }
    rows.iter().any(|row| {
        let joined = row.source + 1 == i && row.tail.is_some();
        (joined || (row.source == i && !row.untouched && tag != "<w:numPr"))
            && (tag == "<w:br " || !row.inner().is_empty())
    })
}

fn run(seed: u32, samples: &[(String, String)]) -> bool {
    let mut rng = Random(seed.wrapping_mul(0x9e37_79b9));
    let mut order: Vec<_> = (0..samples.len()).collect();
    for i in (1..order.len()).rev() {
        order.swap(i, rng.pick(i + 1));
    }
    let mut xml =
        String::from(r#"<w:document xmlns:w="w" xmlns:r="r" xmlns:m="m" xmlns:w14="w14"><w:body>"#);
    let mut original = String::new();
    let mut rows = Vec::new();
    for (i, k) in order.into_iter().enumerate() {
        let (raw, html) = &samples[k];
        xml.push_str(raw);
        original.push_str(html);
        rows.push(Row {
            source: i,
            marker: i,
            html: html.clone(),
            untouched: true,
            tail: None,
        });
    }
    xml.push_str("</w:body></w:document>");
    let mut lines = Vec::new();
    let mut history = Vec::new();
    let mut first_saved = false;
    for pass in 1..=2 {
        let starting_xml = xml.clone();
        let mut removed = Vec::new();
        let mut changes = rows.clone();
        if pass == 1 {
            for _ in 0..=rng.pick(6) {
                history.push(edit(&mut changes, &mut removed, &mut rng));
            }
        } else {
            // Keep the live editor's markers, including any copies left by Enter.
            // On refusal, undo the first batch and make a valid edit on the original.
            let start = rng.pick(changes.len());
            let i = (0..changes.len())
                .map(|n| (start + n) % changes.len())
                .filter(|&i| {
                    !changes[i].text().trim().is_empty() && !changes[i].text().contains(' ')
                })
                .max_by_key(|&i| {
                    changes
                        .iter()
                        .filter(|r| r.marker == changes[i].marker)
                        .count()
                })
                .unwrap();
            changes[i].type_char(&mut rng);
        }
        let case = format!("seed {seed}, save {pass}, edits {history:?}");
        let mut edited = String::new();
        for row in &changes {
            edited.push_str(&row.html.replacen(
                '>',
                &format!(r#" data-mycmux-line="{}">"#, row.marker),
                1,
            ));
        }
        match apply_with_lines(&xml, &original, &edited, &MediaMap::empty(), &lines) {
            Err(reason) => {
                assert_eq!(xml, starting_xml, "{case}");
                assert_ne!(reason, super::CONTENT_ERROR, "{case}");
                assert!(
                    at_risk(&reason, &xml, &changes, &removed),
                    "{case}: {reason}"
                );
                assert!(
                    pass == 1
                        && history
                            .iter()
                            .any(|op| !matches!(op, Edit::Type | Edit::Move)),
                    "{case}: {reason}"
                );
            }
            Ok((saved, markers)) => {
                let view = docx_xml_to_html(&saved);
                let expected: String = changes.iter().map(|r| r.html.as_str()).collect();
                assert_eq!(view, expected, "{case}");
                assert!(
                    markers
                        .iter()
                        .copied()
                        .eq(changes.iter().map(|r| Some(r.marker))),
                    "{case}"
                );
                check_rows(&starting_xml, &saved, &changes, &removed, &case);
                if pass == 1 {
                    first_saved = true;
                    for (i, row) in changes.iter_mut().enumerate() {
                        row.source = i;
                        row.untouched = true;
                        row.tail = None;
                    }
                    xml = saved;
                    original = view;
                    rows = changes;
                    lines = markers;
                }
            }
        }
    }
    first_saved
}

#[test]
fn word_save_replays_typing_into_a_blank_with_paragraph_properties() {
    let samples = samples();
    for seed in [224, 397, 1050] {
        assert!(run(seed, &samples), "seed {seed}");
    }
}

#[test]
fn word_save_replays_deleting_the_last_survivor_of_a_cross_line_selection() {
    let samples = samples();
    for seed in [233, 504, 1286] {
        assert!(run(seed, &samples), "seed {seed}");
    }
}

#[test]
fn word_save_replays_clearing_bookmarked_text_in_place() {
    let samples = samples();
    for seed in [40, 1835] {
        assert!(run(seed, &samples), "seed {seed}");
    }
}

// Exercise the browser's wrappers separately so the original random sequence
// (including the positions of all its carets) stays reproducible.
const DOM_VARIANTS: u32 = 27;
const DOM_CASES: u32 = 3 * DOM_VARIANTS;

fn replay_dom(seed: u32, samples: &[(String, String)]) {
    let variant = (seed - 1) % DOM_VARIANTS;
    let mut rng = Random(seed.wrapping_mul(0x9e37_79b9));
    let word = ["甲", "甲乙", "丙甲丁"][rng.pick(3)];
    let plain = format!("<w:p><w:r><w:t>{word}</w:t></w:r></w:p>");
    let mut media = MediaMap::empty();
    let mut note = "";
    let (body, mut edited, mut expected) = match variant {
        0..=7 => {
            let depth = match variant % 4 {
                3 => 1, // Outdent a previously saved double indent.
                d => d + 1,
            };
            let old = if variant % 4 == 3 {
                r#"<w:pPr><w:ind w:left="1200"/></w:pPr>"#
            } else {
                ""
            };
            let quote = r#"<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px;">"#;
            let margin = ["", "0.42", "0.83", "1.25"][depth as usize];
            let mut body = String::new();
            let mut edited = quote.to_owned();
            let mut expected = String::new();
            for (i, value) in [word, "次", "末尾"]
                .iter()
                .take(if variant < 4 { 1 } else { 3 })
                .enumerate()
            {
                body.push_str(&format!(r#"<w:p>{old}<w:hyperlink r:id="link"><w:r><w:t>{value}</w:t></w:r></w:hyperlink></w:p>"#));
                edited.push_str(&quote.repeat(depth as usize - 1));
                edited.push_str(&format!(r#"<p data-mycmux-line="{i}">{value}</p>"#));
                edited.push_str(&"</blockquote>".repeat(depth as usize - 1));
                expected.push_str(&format!(
                    r#"<p style="margin-left:{margin}in;">{value}</p>"#
                ));
            }
            edited.push_str("</blockquote>");
            (body, edited, expected)
        }
        8..=10 => {
            let left = ["<br>", "第1章", "入れ替え"][(variant - 8) as usize];
            let mut body: String = [1usize, 7, 10, 8, 2]
                .iter()
                .map(|&i| samples[i].0.as_str())
                .collect();
            body.push_str(&plain);
            (
                body,
                format!(
                    r#"<h2 data-mycmux-line="0">{left}</h2><p data-mycmux-line="5">{word}</p>"#
                ),
                format!("<h2>{left}</h2><p>{word}</p>"),
            )
        }
        11..=18 => {
            media
                .images
                .insert("img".to_owned(), MediaImage::Ready("picture".to_owned()));
            let lead = if variant & 1 == 0 { "図" } else { "" };
            let extra = if variant & 2 == 0 { "<br>" } else { word };
            let body = format!(
                r#"<w:p><w:r><w:t>{lead}</w:t><w:drawing><a:blip r:embed="img"/></w:drawing></w:r></w:p>"#
            );
            let picture = format!(r#"<p>{lead}<img src="picture" alt=""></p>"#);
            let expected = if variant & 4 == 0 {
                format!("<p>{extra}</p>{picture}")
            } else {
                format!("{picture}<p>{extra}</p>")
            };
            let edited = expected.replace("<p>", r#"<p data-mycmux-line="0">"#);
            (body, edited, expected)
        }
        19..=22 => {
            let (tag, a, b) = if variant % 2 == 0 {
                ("ol", "1. ", "2. ")
            } else {
                ("ul", "- ", "- ")
            };
            let depth = if variant > 20 { 2 } else { 1 };
            let start = format!("<{tag}>").repeat(depth);
            let end = format!("</{tag}>").repeat(depth);
            let style = if depth == 2 {
                r#" style="margin-left:0.42in;""#
            } else {
                ""
            };
            (
                format!("{plain}<w:p><w:r><w:t>次</w:t></w:r></w:p>"),
                format!(
                    r#"<p data-mycmux-line="0">{start}<li>{word}</li><li>次</li>{end}<div>抜けた行</div></p>"#
                ),
                format!("<p{style}>{a}{word}</p><p{style}>{b}次</p><p>抜けた行</p>"),
            )
        }
        23..=25 => {
            let align = ["center", "right", "left"][(variant - 23) as usize];
            let old = if align == "left" {
                r#"<w:pPr><w:jc w:val="center"/></w:pPr>"#
            } else {
                ""
            };
            let p = plain.replace("<w:p>", &format!("<w:p>{old}"));
            (
                format!("{p}<w:tbl><w:tr><w:tc>{p}</w:tc></w:tr></w:tbl>"),
                format!(
                    r#"<p data-mycmux-line="0" style="text-align: {align};">{word}</p><table data-mycmux-line="1"><tbody><tr><td style="text-align: {align};">{word}</td></tr></tbody></table>"#
                ),
                format!(
                    r#"<p style="text-align:{align};">{word}</p><table><tbody><tr><td style="text-align:{align};">{word}</td></tr></tbody></table>"#
                ),
            )
        }
        _ => {
            note = "<aside><strong>脚注 1</strong><p>説明</p></aside>";
            (
                format!("{}{plain}", samples[3].0),
                format!(r#"<p data-mycmux-line="1">{word}</p>{note}"#),
                format!("<p>{word}</p>"),
            )
        }
    };
    let mut xml = format!("<w:document><w:body>{body}</w:body></w:document>");
    let render = |xml: &str| docx_xml_to_html_with_media(xml, &media, &mut Vec::new());
    let mut original = render(&xml) + note;
    let mut lines = Vec::new();
    let mut notes = None;
    for pass in 1..=2 {
        let case = format!("DOM seed {seed}, variant {variant}, save {pass}");
        let (saved, ids, asides) = super::apply_edits(
            &xml,
            &original,
            &edited,
            &media,
            Some(&lines),
            notes.as_ref(),
        )
        .unwrap_or_else(|reason| panic!("{case}: {reason}"));
        original = render(&saved);
        assert_eq!(original.replace('\n', ""), expected, "{case}");
        let blocks = super::blocks(&edited).0;
        assert!(
            ids.iter().copied().eq(blocks.iter().map(|b| b.line)),
            "{case}"
        );
        match variant {
            0..=7 => assert_eq!(saved.matches("<w:hyperlink").count(), ids.len(), "{case}"),
            8..=10 => assert!(
                !saved.contains("numPr")
                    && !saved.contains("bookmark")
                    && !saved.contains("hyperlink"),
                "{case}"
            ),
            11..=18 => assert_eq!(saved.matches("<w:drawing>").count(), 1, "{case}"),
            19..=22 => assert_eq!(ids, [Some(0), Some(0), None], "{case}"),
            23..=25 => assert_eq!(saved.matches("<w:jc ").count(), 2, "{case}"),
            _ => {
                assert!(!saved.contains("footnoteReference"), "{case}");
                assert_eq!(asides.asides.len(), 1, "{case}");
            }
        }
        xml = saved;
        lines = ids;
        notes = Some(asides);
        // Keep the live editor DOM, even when the saved preview is different.
        if pass == 1 {
            let (from, to) = if edited.contains('甲') {
                ("甲", if rng.pick(2) == 0 { "甲追" } else { "追甲" })
            } else {
                ("<br>", "追")
            };
            edited = edited.replace(from, to);
            expected = expected.replace(from, to);
        }
    }
}

#[test]
fn word_save_replays_seeded_edits_and_a_second_save() {
    const CASES: u32 = 2048;
    const WORKERS: usize = 4;
    let start = Instant::now();
    let samples = samples();
    let saved = std::thread::scope(|scope| {
        let samples = &samples;
        let workers: Vec<_> = (1..=WORKERS as u32)
            .map(|first| {
                scope.spawn(move || {
                    (first..=CASES)
                        .step_by(WORKERS)
                        .filter(|&seed| {
                            if seed <= DOM_CASES {
                                replay_dom(seed, samples);
                            }
                            run(seed, samples)
                        })
                        .count()
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .sum::<usize>()
    });
    eprintln!(
        "Word: {saved}/{CASES} first saves, {CASES} second saves, {DOM_CASES} extra DOM pairs in {:?}",
        start.elapsed()
    );
    assert!(saved > 0 && saved < CASES as usize);
}
