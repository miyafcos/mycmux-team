use super::super::docx_xml_to_html;
use super::*;

fn document(body: &str) -> String {
    format!("<w:document><w:body>{body}</w:body></w:document>")
}

fn save(body: &str, edited: &str) -> Result<String, String> {
    let xml = document(body);
    apply_with_lines(
        &xml,
        &docx_xml_to_html(&xml),
        edited,
        &MediaMap::empty(),
        &[],
    )
    .map(|(xml, _)| xml)
}

fn paragraphs(xml: &str) -> Vec<&str> {
    ranges(xml, &[b"w:p", b"w:tbl"])
        .unwrap()
        .into_iter()
        .map(|r| &xml[r])
        .collect()
}

const LINK_LINE: &str = r#"<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>三行目に</w:t></w:r><w:hyperlink r:id="link"><w:r><w:rPr><w:spacing w:val="30"/><w:shd w:fill="FFFF00"/></w:rPr><w:t>リンク</w:t></w:r></w:hyperlink><w:r><w:t>があります</w:t><w:footnoteReference w:id="8"/><w:t>。</w:t></w:r></w:p>"#;
const BOLD_LINE: &str = "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>太字</w:t></w:r><w:r><w:t>の四行目です。</w:t></w:r></w:p>";
const LEAD: &str = r#"<p data-mycmux-line="0">一行目の文です。</p><h2 data-mycmux-line="1">第1章　はじめに</h2><p data-mycmux-line="2"><br></p>"#;
const PREFIX: &str = r#"<w:p><w:r><w:t>一行目の文です。</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>第1章　はじめに</w:t></w:r></w:p><w:p/>"#;

#[test]
fn word_save_join_with_punctuation_and_split_inside_a_link_preserve_references() {
    let body = format!("{PREFIX}{LINK_LINE}{BOLD_LINE}");
    let edited = format!(
        r#"{LEAD}<p data-mycmux-line="3" style="text-align:center">三行目に<a href="https://example.com/">リンク</a>があります<sup>1</sup>。、<strong>太字</strong>の四行目です。</p>"#
    );
    let saved = save(&body, &edited).unwrap();
    assert!(saved.contains(r#"<w:footnoteReference w:id="8"/>"#));
    assert!(saved.contains(r#"<w:hyperlink r:id="link">"#));
    assert!(docx_xml_to_html(&saved).contains("。、<strong>太字</strong>"));
    let split = format!(
        r#"{LEAD}<p data-mycmux-line="3" style="text-align:center">三行目に<a href="https://example.com/">リ</a></p><p data-mycmux-line="3" style="text-align:center"><a href="https://example.com/">ンク</a>があります<sup>1</sup>。</p>"#
    );
    for edit in [split.clone(), split.replace("三行目に", "三行目にも")] {
        let saved = save(&format!("{PREFIX}{LINK_LINE}"), &edit).unwrap();
        assert_eq!(saved.matches("<w:footnoteReference").count(), 1);
        for p in &paragraphs(&saved)[3..] {
            assert!(p.contains(r#"<w:hyperlink r:id="link">"#));
            assert!(p.contains("<w:spacing") && p.contains("<w:shd"));
        }
    }
    // The shorter second paragraph must contribute its XML, too.
    for tail in [
        r#"<w:hyperlink r:id="l"><w:r><w:t>短</w:t></w:r></w:hyperlink>"#,
        r#"<w:r><w:footnoteReference w:id="4"/></w:r>"#,
        "<w:r><w:ruby><w:rt><w:r><w:t>あ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>亜</w:t></w:r></w:rubyBase></w:ruby></w:r>",
        "<m:oMath><m:r><m:t>12</m:t></m:r></m:oMath>",
    ] {
        let body = format!("<w:p><w:r><w:t>一行目の文です。</w:t></w:r></w:p><w:p>{tail}</w:p>");
        let html = docx_xml_to_html(&body);
        let rest = html.trim().split_once("</p>\n<p>").unwrap().1;
        let edit = format!(r#"<p data-mycmux-line="0">一行目の文です。、{rest}"#);
        let saved = save(&body, &edit).unwrap();
        assert!(saved.contains(tail), "{saved}");
        assert_eq!(paragraphs(&saved).len(),1);
    }
}

#[test]
fn word_save_refuses_to_join_a_line_that_alone_declares_a_namespace() {
    let first = r#"<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>甲</w:t></w:r></w:p>"#;
    let link = r#"<w:hyperlink r:id="rId1"><w:r><w:t>乙</w:t></w:r></w:hyperlink></w:p>"#;
    let try_join = |first: &str, tag: &str| {
        let body = format!("{first}{tag}{link}");
        let html = docx_xml_to_html(&document(&body));
        let rest = html.trim().split_once("</p>\n<p>").unwrap().1;
        save(&body, &format!(r#"<p data-mycmux-line="0">甲{rest}"#))
    };
    let own = r#"<w:p xmlns:r="relationships">"#;
    assert_eq!(try_join(first, own), Err(STRUCTURE_ERROR.into()));
    // Declared by the document or by both lines, the prefix keeps its meaning.
    assert_eq!(paragraphs(&try_join(first, "<w:p>").unwrap()).len(), 1);
    let both = first.replacen("<w:p>", own, 1);
    let saved = try_join(&both, own).unwrap();
    assert_eq!(paragraphs(&saved).len(), 1);
    assert!(saved.contains(own) && saved.contains(link));
    assert_eq!(try_join(&both, &own.replace("relationships", "other")), Err(STRUCTURE_ERROR.into()));
}

#[test]
fn word_save_tracks_heading_and_another_edit_across_repeated_blanks() {
    let heading = r#"<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:numPr/><w:spacing w:line="380"/></w:pPr><w:r><w:t>第1章　はじめに</w:t></w:r></w:p>"#;
    let body = format!(
        "<w:p><w:r><w:t>P</w:t></w:r></w:p>{heading}<w:p/><w:p><w:r><w:t>R</w:t></w:r></w:p>"
    );
    let after = r#"<p data-mycmux-line="0">P</p><h2 data-mycmux-line="1"><br></h2><h2 data-mycmux-line="1">第2章　はじめに</h2><p data-mycmux-line="2"><br></p><p data-mycmux-line="3">R追</p>"#;
    let xml = save(&body, after).unwrap();
    let p = paragraphs(&xml);
    assert_eq!(p.len(), 5);
    assert!(p[1].contains("<w:numPr/>"));
    assert_eq!(p[2], heading.replace("第1章", "第2章"));
    assert_eq!(p[3], "<w:p/>");
    assert!(p[4].contains("R追"));
    let body = body.replace("</w:p><w:p><w:pPr>", "</w:p><w:p/><w:p><w:pPr>");
    let after = r#"<p data-mycmux-line="0">P</p><h2 data-mycmux-line="2">第2章　はじめに</h2><p data-mycmux-line="3"><br></p><p data-mycmux-line="4">R追</p>"#;
    let xml = save(&body, after).unwrap();
    assert_eq!(paragraphs(&xml)[1], heading.replace("第1章", "第2章"));
}

#[test]
fn word_save_fills_the_original_blank_even_at_a_section_boundary() {
    let props = r#"<w:pPr><w:pStyle w:val="Custom"/><w:numPr/><w:spacing w:line="360"/><w:ind w:firstLine="150"/><w:sectPr/></w:pPr>"#;
    let body = format!("<w:p/><w:p/><w:p>{props}</w:p>");
    let edited = r#"<p data-mycmux-line="0"><br></p><p data-mycmux-line="1"><br></p><p data-mycmux-line="2">空行に打った字</p>"#;
    let xml = save(&body, edited).unwrap();
    assert_eq!(paragraphs(&xml).len(), 3);
    assert!(paragraphs(&xml)[2].contains(props));
    assert!(docx_xml_to_html(&xml).contains("<p>空行に打った字</p>"));
}

#[test]
fn word_save_split_and_join_keep_leading_number_and_only_one_section_and_id() {
    let props = r#"<w:pStyle w:val="Heading2"/><w:numPr/><w:spacing w:line="360"/>"#;
    let body = format!(
        r#"<w:p/><w:p w14:paraId="01234567" w14:textId="76543210"><w:pPr>{props}<w:sectPr/></w:pPr><w:bookmarkStart w:id="3"/><w:r><w:t>第1章　はじめに</w:t></w:r><w:bookmarkEnd w:id="3"/></w:p>"#
    );
    let edited = r#"<p data-mycmux-line="0"><br></p><h2 data-mycmux-line="1">第1章　は</h2><h2 data-mycmux-line="1">じめに</h2>"#;
    let saved = save(&body, edited).unwrap();
    let p = paragraphs(&saved);
    assert_eq!(p.len(), 3);
    for part in &p[1..] {
        assert!(part.contains(props));
    }
    for marker in [
        "w14:paraId",
        "w14:textId",
        "w:bookmarkStart",
        "w:bookmarkEnd",
    ] {
        assert!(p[1].contains(marker) && !p[2].contains(marker));
    }
    assert!(!p[1].contains("w:sectPr") && p[2].contains("w:sectPr"));
    let body = format!("<w:p><w:pPr>{props}</w:pPr><w:r><w:t>第1章</w:t></w:r></w:p><w:p><w:r><w:t>　はじめに</w:t></w:r></w:p>");
    let saved = save(&body, r#"<h2 data-mycmux-line="0">第1章　はじめに</h2>"#).unwrap();
    assert_eq!(paragraphs(&saved).len(), 1);
    assert!(saved.contains(props));
    let saved = save(PREFIX, r#"<p data-mycmux-line="0">一行目の文です。第1章　はじめに</p><p data-mycmux-line="2"><br></p>"#).unwrap();
    assert!(!saved.contains("Heading2"));
}

#[test]
fn word_save_deleting_text_or_its_entire_line_never_drops_a_page_or_column_break() {
    for kind in ["page", "column"] {
        let br = format!(r#"<w:br w:type="{kind}"/>"#);
        let body = format!("<w:p><w:r><w:t>章末の行</w:t>{br}</w:r></w:p><w:p/>");
        let last = r#"<p data-mycmux-line="1"><br></p>"#;
        let empty = format!(r#"<p data-mycmux-line="0"><br></p>{last}"#);
        let saved = save(&body, &empty).unwrap();
        assert!(saved.contains(&br));
        assert!(!saved.contains("章末の行"));
        assert!(save(&body, last)
            .unwrap_err()
            .contains("改ページや段区切り"));
    }
}

#[test]
fn word_save_font_change_avoids_all_pairs_of_a_thousand_paragraphs() {
    let mut original = String::new();
    let mut edited = String::new();
    let mut raw = Vec::new();
    for i in 0..1000 {
        let text = format!("{i:04}{}", "文".repeat(96));
        original.push_str(&format!("<p>{text}</p>"));
        edited.push_str(&format!(
            r#"<p data-mycmux-line="{i}"><font size="5">{text}</font></p>"#
        ));
        raw.push("<w:p/>");
    }
    let before = blocks(&original).0;
    let after = blocks(&edited).0;
    let expected: Vec<_> = (0..1000).map(Some).collect();
    for lines in [Some(&[][..]), None] {
        text::MATCH_WORK.with(|work| work.set(0));
        let plan = lines::plan(&before, &after, &raw, lines).unwrap();
        assert_eq!(plan.indices, expected);
        assert_eq!(text::MATCH_WORK.with(|work| work.get()), 0);
    }
    let edited = r#"<p data-mycmux-line="0"><font size="5">一行目の文です。</font></p><h2 data-mycmux-line="1"><font size="5">第1章　はじめに</font></h2><p data-mycmux-line="2"><br></p>"#;
    let saved = save(PREFIX, edited).unwrap();
    assert_eq!(saved.matches("<w:sz ").count(), 2);
    assert!(saved.contains("Heading2"));
}

#[test]
fn word_save_uses_the_following_lines_contents_after_selecting_to_its_start() {
    let body = format!("{PREFIX}{LINK_LINE}{BOLD_LINE}");
    let edited = format!(
        r#"{LEAD}<p data-mycmux-line="3" style="text-align:center"><strong>太字</strong>の四行目です。</p>"#
    );
    let xml = save(&body, &edited).unwrap();
    assert!(!xml.contains("hyperlink"));
    assert!(xml.contains("<w:b/>") && xml.contains(r#"<w:jc w:val="center"/>"#));
    assert!(paragraphs(&xml)[3].contains("の四行目です。"));
    let body = format!("{PREFIX}{BOLD_LINE}{LINK_LINE}");
    let edited =
        format!(r#"{LEAD}<p data-mycmux-line="3">三行目にリンクがあります<sup>1</sup>。</p>"#);
    let xml = save(&body, &edited).unwrap();
    assert!(xml.contains("w:hyperlink") && xml.contains("w:footnoteReference"));
}

#[test]
fn word_save_indenting_a_middle_line_keeps_the_following_table_and_text() {
    let end = "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>最後の行です。</w:t></w:r></w:p>";
    let body = format!("{PREFIX}{LINK_LINE}{BOLD_LINE}{end}");
    let edited = numbered_html(&docx_xml_to_html(&body), None);
    let line = r#"<p data-mycmux-line="4"><strong>太字</strong>の四行目です。</p>"#;
    let indent = r#"<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px;"><p data-mycmux-line="4"><strong>太字</strong>の四行目です。</p></blockquote>"#;
    assert!(edited.contains(line));
    let xml = save(&body, &edited.replace(line, indent)).unwrap();
    let p = paragraphs(&xml);
    assert_eq!(p.len(), 7);
    assert!(p[4].contains("<w:ind") && p[4].contains("<w:b/>"));
    assert!(xml.contains(end));
}

#[test]
fn word_save_checks_each_protected_feature_and_rejects_a_lost_number_on_join() {
    for (tag, feature) in [
        ("w:hyperlink", "リンク"),
        ("w:footnoteReference", "脚注"),
        ("w:endnoteReference", "文末脚注"),
        ("w:ruby", "ルビ"),
        ("m:oMath", "数式"),
        ("w:drawing", "画像や図形"),
        ("w:object", "埋め込みの資料"),
        ("w:bookmarkEnd", "ブックマーク"),
        ("w:numPr", "段落番号"),
        (r#"w:br w:type="page""#, "改ページや段区切り"),
        ("w:sectPr", "セクション区切り"),
        ("w:fldChar", "フィールド"),
        ("w:commentRangeEnd", "コメント"),
        ("w:ins", "変更履歴"),
    ] {
        let part = format!("<{tag}/>");
        assert_eq!(
            check_features(&part.repeat(2), &part),
            Err(feature_error(feature))
        );
    }
    let body = "<w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>B</w:t></w:r></w:p>";
    assert_eq!(
        save(body, r#"<p data-mycmux-line="0">A、B</p>"#),
        Err(feature_error("段落番号"))
    );
}

#[test]
fn word_save_reads_only_the_outer_paragraph_properties() {
    let drawing = "<w:r><w:drawing><w:txbxContent><w:p><w:pPr><w:numPr/></w:pPr></w:p></w:txbxContent></w:drawing></w:r>";
    for properties in ["<w:pPr/>", "<w:pPr><w:sectPr/></w:pPr>", ""] {
        let xml = format!("<w:p>\n  {properties}{drawing}</w:p>");
        let span = property_span(&xml).unwrap();
        assert_eq!(&xml[span], properties);
    }
}

#[test]
fn word_save_reads_every_list_item_before_moving_inline_nodes() {
    let (items, _) = blocks(
        r#"<ol data-mycmux-line="4"><li><strong>A</strong></li><li>B</li><li><em>C</em></li></ol>"#,
    );
    let actual: Vec<_> = items.iter().map(|b| (b.line, b.html.as_str())).collect();
    assert_eq!(
        actual,
        [
            (Some(4), "<p>1. <strong>A</strong></p>"),
            (Some(4), "<p>2. B</p>"),
            (Some(4), "<p>3. <em>C</em></p>"),
        ]
    );
}

#[test]
fn word_save_lists_and_unmarked_lines_keep_one_entry_per_saved_paragraph() {
    let body =
        "<w:p><w:r><w:t>一行目の文です。</w:t></w:r></w:p><w:p><w:r><w:t>次</w:t></w:r></w:p>";
    let xml = document(body);
    let edited =
        r#"<ul data-mycmux-line="0"><li>一行目の文です。</li><li>次</li></ul><div>足した行</div>"#;
    let (saved, lines) = apply_with_lines(
        &xml,
        &docx_xml_to_html(&xml),
        edited,
        &MediaMap::empty(),
        &[],
    )
    .unwrap();
    assert_eq!(lines, vec![Some(0), Some(0), None]);
    assert_eq!(paragraphs(&saved).len(), 3);
    let (again, ids) = apply_with_lines(
        &saved,
        &docx_xml_to_html(&saved),
        &edited.replace("足した行", "直した行"),
        &MediaMap::empty(),
        &lines,
    )
    .unwrap();
    assert_eq!(lines, ids);
    assert_eq!(again, saved.replace("足した行", "直した行"));
}

#[test]
fn word_save_overwrite_ignores_stale_numbers_and_numbering_excludes_footnotes() {
    let body = r#"<w:p><w:pPr><w:spacing w:line="240"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:t>B</w:t></w:r></w:p>"#;
    let original = format!(
        "{}<aside><strong>脚注 1</strong><p>説明</p></aside>",
        docx_xml_to_html(body)
    );
    let numbered = numbered_html(&original, None);
    assert_eq!(numbered.matches(LINE).count(), 2);
    assert!(!numbered.split_once("<aside>").unwrap().1.contains(LINE));
    let wrong = numbered
        .replace(r#"line="0""#, r#"line="2""#)
        .replace(r#"line="1""#, r#"line="0""#)
        .replace(r#"line="2""#, r#"line="1""#);
    let (saved, ids, _) = apply_edits(
        &document(body),
        &original,
        &wrong,
        &MediaMap::empty(),
        None,
        None,
    )
    .unwrap();
    assert_eq!(saved, document(body));
    assert_eq!(ids, vec![Some(1), Some(0)]);
}

#[test]
fn word_save_rejoins_an_earlier_split_without_moving_the_heading_id() {
    let xml = document(
        r#"<w:p w14:paraId="12345678"><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:bookmarkStart w:id="5"/><w:r><w:t>第1章　はじめに</w:t></w:r><w:bookmarkEnd w:id="5"/></w:p>"#,
    );
    let split = r#"<h2 data-mycmux-line="0">第1章</h2><h2 data-mycmux-line="0">　はじめに</h2>"#;
    let media = MediaMap::empty();
    let (saved, ids) = apply_with_lines(&xml, &docx_xml_to_html(&xml), split, &media, &[]).unwrap();
    let pieces = paragraphs(&saved);
    for mark in ["w14:paraId", "w:bookmarkStart", "w:bookmarkEnd"] {
        assert!(!pieces[0].contains(mark) && pieces[1].contains(mark));
    }
    let (joined, ids) = apply_with_lines(
        &saved,
        &docx_xml_to_html(&saved),
        r#"<h2 data-mycmux-line="0">第1章、　はじめに</h2>"#,
        &media,
        &ids,
    )
    .unwrap();
    assert_eq!(ids, vec![Some(0)]);
    assert_eq!(docx_xml_to_html(&joined), "<h2>第1章、　はじめに</h2>\n");
    for tag in ["w14:paraId", "w:bookmarkStart", "w:bookmarkEnd"] {
        assert_eq!(joined.matches(tag).count(), 1);
    }
}

#[test]
fn word_save_checks_missing_features_after_cutting_the_previous_lines_end() {
    let head = "<w:p><w:r><w:t>一行目の文です。</w:t></w:r></w:p>";
    let tail = r#"<w:p><w:bookmarkStart w:id="8" w:name="mark"/><w:r><w:t>目印</w:t></w:r><w:bookmarkEnd w:id="8"/></w:p>"#;
    let body = format!("{head}{tail}");
    for text in ["一行", "追一行", "<br>"] {
        let edit = format!(r#"<p data-mycmux-line="0">{text}</p>"#);
        let saved = save(&body, &edit).unwrap();
        assert!(!saved.contains("bookmark"));
        assert_eq!(docx_xml_to_html(&saved), format!("<p>{text}</p>\n"));
    }
    // An intact boundary still permits a whole-line deletion.
    let edit = r#"<p data-mycmux-line="0">追一行目の文です。</p>"#;
    let saved = save(&body, edit).unwrap();
    assert_eq!(saved, document(&head.replace("一行", "追一行")));
}

#[test]
fn word_save_retains_the_surviving_tail_of_a_selection_across_three_lines() {
    let body = format!("{PREFIX}{LINK_LINE}");
    let edited = r#"<p data-mycmux-line="0">一行目の文です。</p><h2 data-mycmux-line="1">第1章<span style="text-align: center;">に</span><a href="https://example.com/" style="text-align: center;">リンク</a><span style="text-align: center;">があります</span><sup style="text-align: center;">1</sup><span style="text-align: center;">。</span></h2>"#;
    let saved = save(&body, edited).unwrap();
    assert_eq!(paragraphs(&saved).len(), 2);
    assert!(
        saved.contains(r#"<w:hyperlink r:id="link">"#)
            && saved.contains(r#"<w:footnoteReference w:id="8"/>"#)
    );
    assert!(docx_xml_to_html(&saved).contains("<h2>第1章にリンクがあります<sup>1</sup>。</h2>"));
}

#[test]
fn word_save_deletes_selected_numbered_and_linked_lines() {
    let tail = r#"<w:p><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr><w:bookmarkStart w:id="2"/><w:hyperlink r:id="h"><w:r><w:t>項目</w:t></w:r></w:hyperlink><w:bookmarkEnd w:id="2"/></w:p>"#;
    let body = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>章の見出し</w:t></w:r></w:p>{tail}{LINK_LINE}{BOLD_LINE}"#
    );
    for content in ["<br>", "章の", "置換"] {
        let edit = format!(
            r#"<h2 data-mycmux-line="0">{content}</h2><p data-mycmux-line="3"><strong>太字</strong>の四行目です。</p>"#
        );
        let saved = save(&body, &edit).unwrap();
        let p = paragraphs(&saved);
        assert_eq!(p.len(), 2);
        assert!(p[0].contains("Heading2"));
        assert_eq!(p[1], BOLD_LINE);
        assert!(!saved.contains("numPr") && !saved.contains("bookmark"));
        assert!(!saved.contains("hyperlink") && !saved.contains("footnoteReference"));
    }
}

#[test]
fn word_save_enter_keeps_pictures_and_end_marks_on_their_lines() {
    use super::super::{docx_xml_to_html_with_media, MediaImage};
    let mut media = MediaMap::empty();
    media.images.insert(
        "i".into(),
        MediaImage::Ready("data:image/png;base64,YQ==".into()),
    );
    let pic = r#"<w:drawing><a:blip r:embed="i"/></w:drawing>"#;
    for head in ["", "<w:t>図</w:t>"] {
        let xml = document(&format!("<w:p><w:r>{head}{pic}</w:r></w:p>"));
        let original = docx_xml_to_html_with_media(&xml, &media, &mut Vec::new());
        let row = numbered_html(&original, None);
        assert!(row.contains("<img "));
        for extra in ["<br>", "説明"] {
            let other = format!(r#"<p data-mycmux-line="0">{extra}</p>"#);
            for (edit, owner) in [(format!("{row}{other}"), 0), (format!("{other}{row}"), 1)] {
                let (saved, _) = apply_with_lines(&xml, &original, &edit, &media, &[]).unwrap();
                assert_eq!(saved.matches(pic).count(), 1);
                assert!(paragraphs(&saved)[owner].contains(pic));
            }
        }
    }
    for end in [
        r#"<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>"#,
        r#"<w:r><w:fldChar w:fldCharType="end"/></w:r>"#,
    ] {
        let xml = format!("<w:p><w:r><w:t>A</w:t></w:r>{end}</w:p>");
        let saved = save(
            &xml,
            r#"<p data-mycmux-line="0">A</p><p data-mycmux-line="0">説明</p>"#,
        )
        .unwrap();
        assert!(paragraphs(&saved)[0].contains(end));
        assert_eq!(saved.matches(end).count(), 1);
    }
}

#[test]
fn word_save_walks_indented_lines_and_nested_lists_in_order() {
    let edit = format!(
        "<blockquote>{}</blockquote>",
        LEAD.replace("<p ", "<blockquote><p ")
            .replace("</p>", "</p></blockquote>")
            .replace("<h2 ", "<blockquote><h2 ")
            .replace("</h2>", "</h2></blockquote>")
    );
    let saved = save(PREFIX, &edit).unwrap();
    assert_eq!(paragraphs(&saved).len(), 3);
    assert_eq!(saved.matches(r#"<w:ind w:left="1440"/>"#).count(), 3);
    let edit = r#"<blockquote><div>追加</div><p data-mycmux-line="1">本文</p><table><tr><td>表</td></tr></table></blockquote>"#;
    let blocks_in_order = |s| {
        blocks(s)
            .0
            .into_iter()
            .map(|b| b.node.text_contents())
            .collect::<Vec<_>>()
    };
    assert_eq!(blocks_in_order(edit), ["追加", "本文", "表"]);
    let list = r#"<p data-mycmux-line="0"><ul><ul><li>A</li><li style="text-align: center;">B</li></ul></ul><div>C</div></p>"#;
    assert_eq!(blocks_in_order(list), ["- A", "- B", "C"]);
    let saved = save(
        "<w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:t>B</w:t></w:r></w:p>",
        list,
    )
    .unwrap();
    assert_eq!(paragraphs(&saved).len(), 3);
    assert_eq!(saved.matches(r#"<w:ind w:left="600"/>"#).count(), 2);
    assert!(paragraphs(&saved)[1].contains(r#"<w:jc w:val="center"/>"#));
    assert_eq!(
        blocks_in_order("<ol><li>A<ul><li>B</li></ul></li><li>C</li></ol>"),
        ["1. A", "- B", "2. C"]
    );
}

#[test]
fn word_save_cell_alignment_survives_reopening_and_reset_to_left() {
    let other = "<w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc>";
    let link = r#"<w:hyperlink r:id="rel"><w:r><w:t>A</w:t></w:r></w:hyperlink>"#;
    let mut xml = document(&format!(
        r#"<w:tbl><w:tr><w:tc><w:p><w:pPr><w:spacing w:line="320"/></w:pPr>{link}</w:p><w:p/></w:tc>{other}</w:tr></w:tbl>"#
    ));
    for align in ["center", "right", "left"] {
        let edit = format!(
            r#"<table data-mycmux-line="0"><tr><td style="text-align: {align};">A</td><td>B</td></tr></table>"#
        );
        xml = apply_with_lines(
            &xml,
            &docx_xml_to_html(&xml),
            &edit,
            &MediaMap::empty(),
            &[],
        )
        .unwrap()
        .0;
        assert_eq!(
            xml.matches(&format!(r#"<w:jc w:val="{align}"/>"#)).count(),
            2
        );
        assert!(xml.contains(other) && xml.contains(link) && xml.contains("w:spacing"));
        assert!(
            docx_xml_to_html(&xml).contains(&format!(r#"<td style="text-align:{align};">A</td>"#))
        );
    }
    let edit = r#"<table data-mycmux-line="0"><tr><td style="text-align: justify;">A</td><td>B</td></tr></table>"#;
    assert!(
        apply_with_lines(&xml, &docx_xml_to_html(&xml), edit, &MediaMap::empty(), &[]).is_err()
    );
}

#[test]
fn word_save_reuses_indented_links_on_the_second_live_edit() {
    let xml = document(LINK_LINE);
    let media = MediaMap::empty();
    let view = docx_xml_to_html(&xml);
    let edit = format!(
        r#"<blockquote style="margin: 0 0 0 40px;">{}</blockquote>"#,
        numbered_html(&view, None)
    );
    let (saved, ids) = apply_with_lines(&xml, &view, &edit, &media, &[]).unwrap();
    assert!(saved.contains(r#"<w:ind w:left="600"/>"#));
    let (second, _) = apply_with_lines(
        &saved,
        &docx_xml_to_html(&saved),
        &edit.replace("リンク", "リンク先"),
        &media,
        &ids,
    )
    .unwrap();
    assert_eq!(second, saved.replace("リンク", "リンク先"));
    let single = document(&LINK_LINE.replace("リンク", "甲"));
    let view = docx_xml_to_html(&single);
    let edit = edit.replace("リンク", "甲");
    let (saved, ids) = apply_with_lines(&single, &view, &edit, &media, &[]).unwrap();
    let (second, _) = apply_with_lines(
        &saved,
        &docx_xml_to_html(&saved),
        &edit.replace('甲', "乙"),
        &media,
        &ids,
    )
    .unwrap();
    assert_eq!(second, saved.replace('甲', "乙"));
}

#[test]
fn word_save_keeps_heading_identity_on_the_largest_surviving_piece() {
    let body = r#"<w:p w14:paraId="12345678"><w:pPr><w:pStyle w:val="Heading2"/><w:numPr><w:numId w:val="5"/></w:numPr><w:spacing w:line="300"/></w:pPr><w:bookmarkStart w:id="2"/><w:r><w:t>章の見出し</w:t></w:r><w:bookmarkEnd w:id="2"/></w:p>"#;
    for (a, b) in [
        ("<br>", "章の見出し"),
        ("章", "の見出し"),
        ("写し", "章の見出し"),
        ("追加分", "章の見出し改"),
    ] {
        let edit = format!(r#"<h2 data-mycmux-line="0">{a}</h2><h2 data-mycmux-line="0">{b}</h2>"#);
        let saved = save(body, &edit).unwrap();
        let p = paragraphs(&saved);
        for mark in ["w14:paraId", "w:bookmarkStart", "w:bookmarkEnd", "w:numPr"] {
            assert!(
                !p[0].contains(mark) && p[1].contains(mark),
                "{mark} {saved}"
            );
        }
        assert_eq!(saved.matches("w:spacing").count(), 2);
    }
}

#[test]
fn word_save_enter_after_a_numbered_heading_starts_plain_body_text() {
    let heading = r#"<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:numPr><w:numId w:val="1"/></w:numPr><w:spacing w:line="400"/></w:pPr><w:r><w:t>章</w:t></w:r></w:p>"#;
    let xml = document(&format!("{heading}{BOLD_LINE}"));
    let view = docx_xml_to_html(&xml);
    let edit = numbered_html(&view, None).replace("</h2>", "</h2><div><br></div>");
    let typed = edit.replace("<br>", "本文");
    let media = MediaMap::empty();
    let (saved, lines) = apply_with_lines(&xml, &view, &edit, &media, &[]).unwrap();
    let (second, _) =
        apply_with_lines(&saved, &docx_xml_to_html(&saved), &typed, &media, &lines).unwrap();
    let (direct, _) = apply_with_lines(&xml, &view, &typed, &media, &[]).unwrap();
    for result in [&saved, &second, &direct] {
        let p = paragraphs(result);
        assert_eq!(p[0], heading);
        assert!(!p[1].contains("<w:pPr"));
        assert_eq!(p[2], BOLD_LINE);
    }
    assert!(second.contains("本文"));
}

#[test]
fn word_save_checks_line_order_blank_lines_and_table_boundaries_before_writing() {
    let check = |xml: &str, edit: &str| {
        verify_contents(&document(xml), &blocks(edit).0, &MediaMap::empty())
    };
    let row = "<w:p><w:r><w:t>AB</w:t></w:r></w:p>";
    assert_eq!(check(row, "<p>A</p><p>B</p>"), Err(CONTENT_ERROR.into()));
    assert_eq!(
        check(row, "<p><br></p><p>AB</p>"),
        Err(CONTENT_ERROR.into())
    );
    assert_eq!(check(row, "<p>BA</p>"), Err(CONTENT_ERROR.into()));
    let table = format!("<w:tbl><w:tr><w:tc>{row}</w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>");
    for html in [
        "<table><tr><td>A</td><td>B</td></tr></table>",
        "<table><tr><td>AB</td></tr><tr><td></td></tr></table>",
    ] {
        assert_eq!(check(&table, html), Err(CONTENT_ERROR.into()));
    }
    check(
        "<w:p><w:r><w:t>A B</w:t></w:r></w:p>",
        "<p>A&nbsp;\u{200b}B</p>",
    )
    .unwrap();
}

#[test]
fn word_save_removes_only_the_selected_inline_objects() {
    let body = r#"<w:p><w:r><w:t>A</w:t></w:r><w:bookmarkStart w:id="3"/><w:hyperlink r:id="h"><w:r><w:t>link</w:t></w:r></w:hyperlink><w:r><w:ruby><w:rt><w:r><w:t>あ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>亜</w:t></w:r></w:rubyBase></w:ruby></w:r><w:bookmarkEnd w:id="3"/><m:oMath><m:r><m:t>42</m:t></m:r></m:oMath><w:r><w:footnoteReference w:id="5"/><w:t>B</w:t></w:r></w:p>"#;
    let saved = save(body, r#"<p data-mycmux-line="0">AB</p>"#).unwrap();
    assert_eq!(docx_xml_to_html(&saved), "<p>AB</p>\n");
    for gone in [
        "bookmark",
        "hyperlink",
        "ruby",
        "oMath",
        "footnoteReference",
    ] {
        assert!(!saved.contains(gone), "{gone}");
    }
    let old = r#"<w:p><w:r><w:t>A</w:t></w:r><w:hyperlink r:id="h"><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>"#;
    assert_eq!(
        save(old, r#"<p data-mycmux-line="0"><strong>Alink</strong></p>"#),
        Err(feature_error("リンク"))
    );
}

#[test]
fn word_save_tracks_renumbered_notes_in_the_live_editor() {
    let body = r#"<w:p><w:r><w:t>A</w:t><w:footnoteReference w:id="5"/></w:r></w:p><w:p><w:r><w:t>B</w:t><w:footnoteReference w:id="6"/></w:r></w:p>"#;
    let media = MediaMap::empty();
    let notes = "<aside><strong>脚注 1</strong><p>一</p></aside><aside><strong>脚注 2</strong><p>二</p></aside>";
    let edited = format!(r#"<p data-mycmux-line="1">B<sup>2</sup></p>{notes}"#);
    let (saved, ids, live) = apply_edits(
        &document(body),
        &(docx_xml_to_html(body) + notes),
        &edited,
        &media,
        Some(&[]),
        None,
    )
    .unwrap();
    let reopened = docx_xml_to_html(&saved);
    assert_eq!(reopened, "<p>B<sup>1</sup></p>\n");
    let (next, _, _) = apply_edits(
        &saved,
        &(reopened + "<aside><strong>脚注 1</strong><p>二</p></aside>"),
        &edited.replace('B', "BC"),
        &media,
        Some(&ids),
        Some(&live),
    )
    .unwrap();
    assert_eq!(next, saved.replace(">B<", ">BC<"));

    let same_line = body.replace("</w:p><w:p>", "");
    let edit = format!(r#"<p data-mycmux-line="0">AB<sup>2</sup></p>{notes}"#);
    let (saved, _, _) = apply_edits(
        &document(&same_line),
        &(docx_xml_to_html(&same_line) + notes),
        &edit,
        &media,
        Some(&[]),
        None,
    )
    .unwrap();
    assert_eq!(docx_xml_to_html(&saved), "<p>AB<sup>1</sup></p>\n");
    assert!(saved.contains(r#"<w:footnoteReference w:id="6"/>"#));
}

#[test]
fn word_save_preserves_the_other_indents_and_edited_cell_link() {
    let body = r#"<w:p><w:pPr><w:ind w:left="720" w:hanging="240" w:right="120"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:hyperlink r:id="l"><w:r><w:t>B</w:t></w:r></w:hyperlink></w:p></w:tc></w:tr></w:tbl>"#;
    let edit = r#"<blockquote><p data-mycmux-line="0" style="margin-left:0.50in;">A</p></blockquote><table data-mycmux-line="1"><tr><td style="text-align: center;">B</td></tr></table>"#;
    let (saved, ids) = apply_with_lines(
        &document(body),
        &docx_xml_to_html(body),
        edit,
        &MediaMap::empty(),
        &[],
    )
    .unwrap();
    assert!(saved.contains(r#"w:left="1440" w:hanging="240" w:right="120""#));
    let (next, _) = apply_with_lines(
        &saved,
        &docx_xml_to_html(&saved),
        &edit.replace('B', "BC"),
        &MediaMap::empty(),
        &ids,
    )
    .unwrap();
    assert_eq!(next, saved.replace(">B<", ">BC<"));
}
