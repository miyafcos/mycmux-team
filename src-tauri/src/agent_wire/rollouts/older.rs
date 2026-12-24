//! A history page is one interval of committed source bytes, including rows
//! that do not belong on screen. Only the selected rows cross the IPC boundary.
use super::{decimal, invalid, Boundary, History};
use serde::Serialize;
use serde_json::{json, Value};
use std::io;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OlderPage {
    pub boundary: Boundary,
    #[serde(serialize_with = "decimal")]
    pub start: u64,
    #[serde(serialize_with = "decimal")]
    pub next: u64,
    pub records: Vec<Record>,
}

#[derive(Debug, Serialize)]
pub(crate) struct Record {
    #[serde(serialize_with = "decimal")]
    pub start: u64,
    #[serde(serialize_with = "decimal")]
    pub end: u64,
    pub row: Value,
}
use crate::livebrief::archive_projection::{bounded_value, project};
use crate::livebrief::archive_scan::{self, Budget, Next, Scan, Scanner, Span};
use serde::Deserialize;
use std::fs::File;
use std::io::{BufReader, Read};

const MESSAGE_TARGET: usize = 30;
const MAX_PAGE_ROWS: usize = 2_048;
const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_DETAIL_BYTES: usize = 2 * 1024;
const OMITTED: &str = "（長い内容を省略しました）";

impl History {
    pub(crate) fn older(&mut self, end: Option<u64>) -> io::Result<OlderPage> {
        let next = end.unwrap_or(self.boundary.fixed_end);
        if next > self.boundary.fixed_end { return Err(invalid("invalid history end")); }
        let (start, records) = self.read_page(|file| {
            if next > 0 {
                let mut last = [0];
                super::read_at(file, next - 1, &mut last)?;
                if last[0] != b'\n' { return Err(invalid("history end splits a record")); }
            }
            older_records(file, next)
        })?;
        Ok(OlderPage { boundary: self.boundary.clone(), start, next, records })
    }
}

fn older_records(file: &mut File, next: u64) -> io::Result<(u64, Vec<Record>)> {
    let mut budget = Budget::new();
    let mut scan = Scan::older(next);
    // Scanner and read_span both seek to the requested byte explicitly. A cloned
    // handle lets Scanner keep its 64 KiB block between individual record reads.
    let mut source = file.try_clone()?;
    let mut scanner = Scanner::new(&mut source, next);
    let mut start = next;
    let mut records = Vec::new();
    let (mut count, mut bytes) = (0, 0);
    let mut at_context = false;
    let mut saw_turn = false;
    loop {
        let span = match scanner.next(&mut scan, &mut budget).map_err(|_| invalid("history scan failed"))? {
            Next::End => break,
            Next::Pending => { budget = Budget::new(); continue; }
            Next::Record(span) => span,
        };
        let projected = match decode_row(file, span, &mut budget)? {
            DecodedRow::Valid(row) | DecodedRow::OmittedMessage(row) => compact(&row),
            DecodedRow::Malformed => None,
        };
        let Some(row) = projected else {
            start = span.start;
            continue;
        };
        let payload = &row["payload"];
        let context = row["type"] == "turn_context";
        let started = row["type"] == "event_msg" && payload["type"] == "task_started";
        let message = payload["type"] == "message";
        if count >= MESSAGE_TARGET {
            // A turn_context often immediately follows task_started. Keep both
            // in the same page. Old records may not mark the start of a turn.
            if at_context && !started { break; }
            if matches!(payload["type"].as_str(), Some("task_complete" | "turn_aborted")) { break; }
            if message && !saw_turn { break; }
        }
        let size = serde_json::to_vec(&row)?.len();
        if !records.is_empty() && (records.len() == MAX_PAGE_ROWS || bytes + size > MAX_PAGE_BYTES) { break; }
        if message { count += 1; }
        bytes += size;
        saw_turn |= started || context;
        records.push(Record { start: span.start, end: span.end, row });
        start = span.start;
        if count >= MESSAGE_TARGET && started { break; }
        at_context = count >= MESSAGE_TARGET && context;
    }
    records.reverse();
    Ok((start, records))
}

// Do not materialize a giant output, image, tool input or settings object.
// The deserializer skips unknown members directly from the buffered file.
// A message is read separately so an image cannot crowd out its actual text.
#[derive(Deserialize, Serialize)]
struct LargeRow {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<String>,
    payload: Option<LargePayload>,
}

// Skip the rest of the metadata and the second copy of the user's text.
#[derive(Deserialize, Serialize)]
struct LargeMessageMetadata {
    turn_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct LargeItem {
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct LargePayload {
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
    item_id: Option<String>,
    turn_id: Option<String>,
    internal_chat_message_metadata_passthrough: Option<LargeMessageMetadata>,
    item: Option<LargeItem>,
    call_id: Option<String>,
    name: Option<String>,
    role: Option<String>,
    success: Option<bool>,
    duration_ms: Option<i64>,
    started_at_ms: Option<i64>,
    completed_at_ms: Option<i64>,
}

enum DecodedRow {
    Valid(Value),
    Malformed,
    OmittedMessage(Value),
}

fn large_row(file: &mut File, span: Span) -> io::Result<DecodedRow> {
    fn decode<T: serde::de::DeserializeOwned>(file: &mut File, span: Span) -> io::Result<Option<T>> {
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(span.start))?;
        let mut part = BufReader::with_capacity(64 * 1024, file.take(span.end - span.start));
        let value = match serde_json::from_reader(&mut part) {
            Ok(value) => Some(value),
            Err(error) if error.is_syntax() || error.is_eof() || error.is_data() => {
                // A parser may stop before the end of the row. Verify that all
                // its bytes are readable before treating the damage as local.
                io::copy(&mut part, &mut io::sink())?;
                None
            }
            Err(error) if error.is_io() => return Err(error.into()),
            Err(_) => return Err(invalid("invalid large history row")),
        };
        if part.get_ref().limit() != 0 { return Err(invalid("history row unavailable")); }
        Ok(value)
    }
    let Some(info) = decode::<LargeRow>(file, span)? else { return Ok(DecodedRow::Malformed); };
    let mut row = serde_json::to_value(info)?;
    let p = &mut row["payload"];
    match p["type"].as_str() {
        Some("message") if p["role"] == "user" || p["role"] == "assistant" => {
            #[derive(Deserialize)]
            struct Message { payload: Content }
            #[derive(Deserialize)]
            struct Content { #[serde(deserialize_with = "text_only")] content: Option<Value> }
            let Some(message) = decode::<Message>(file, span)? else { return Ok(DecodedRow::Malformed); };
            let Some(content) = message.payload.content else {
                p["content"] = json!(OMITTED);
                return Ok(DecodedRow::OmittedMessage(row));
            };
            p["content"] = content;
        }
        Some("function_call" | "custom_tool_call") => p["arguments"] = json!(OMITTED),
        Some("function_call_output" | "custom_tool_call_output") => p["output"] = json!(OMITTED),
        Some("patch_apply_end") => p["changes"] = json!({(OMITTED):{"type":"update","diff":OMITTED}}),
        _ => {}
    }
    Ok(DecodedRow::Valid(row))
}

// None means the text or part count exceeded its limit. A large attachment
// alone is no reason to omit the text.
fn text_only<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<Value>, D::Error> {
    struct Text;
    impl<'de> serde::de::Visitor<'de> for Text {
        type Value = Option<Value>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a message or a list of message parts")
        }
        fn visit_str<E: serde::de::Error>(self, text: &str) -> Result<Self::Value, E> {
            Ok((text.len() <= MAX_PAGE_BYTES).then(|| Value::String(text.to_owned())))
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut parts: A) -> Result<Self::Value, A::Error> {
            #[derive(Deserialize)]
            struct Part { text: Option<String> }
            let mut result = Vec::new();
            let mut n = 0;
            for _ in 0..4096 {
                let Some(part) = parts.next_element::<Part>()? else { return Ok(Some(Value::Array(result))); };
                if let Some(text) = part.text {
                    if !result.is_empty() { n += 1; } // Newline between text parts.
                    n += text.len();
                    if n > MAX_PAGE_BYTES { break; }
                    result.push(json!({"text":text}));
                }
            }
            // Exactly 4096 parts fit. Drain any excess without collecting their text.
            let mut omitted = n > MAX_PAGE_BYTES;
            while parts.next_element::<serde::de::IgnoredAny>()?.is_some() { omitted = true; }
            Ok((!omitted).then_some(Value::Array(result)))
        }
    }
    de.deserialize_any(Text)
}

// Matching a sequence of live messages requires the original text. A
// skipped line or a display placeholder must not establish a match.
pub(super) fn read_row(file: &mut File, span: Span, budget: &mut Budget) -> io::Result<Value> {
    match decode_row(file, span, budget)? {
        DecodedRow::Valid(row) => Ok(row),
        DecodedRow::Malformed | DecodedRow::OmittedMessage(_) => Err(invalid("incomplete history row")),
    }
}

fn decode_row(file: &mut File, span: Span, budget: &mut Budget) -> io::Result<DecodedRow> {
    loop {
        match archive_scan::read_span(file, span, budget) {
            Ok(Some(bytes)) => return match bounded_value(&bytes) {
                Ok(row) => Ok(DecodedRow::Valid(row)),
                Err("invalidRecord") => Ok(DecodedRow::Malformed),
                Err("complexRecord") => large_row(file, span),
                Err(reason) => Err(invalid(reason)),
            },
            Ok(None) => return large_row(file, span),
            Err(reason) if reason == "slicePending" => *budget = Budget::new(),
            Err(_) => return Err(invalid("history row unavailable")),
        }
    }
}

fn short(text: &str) -> &str {
    if text.len() > MAX_DETAIL_BYTES { OMITTED } else { text }
}

// Preserve identifiers in full or omit them. An abbreviated id could falsely
// identify another action when the archived and the live side are combined.
fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| id.len() <= 512)
}

fn identifiers(from: &Value, into: &mut Value, keys: &[&str]) {
    for &key in keys {
        if let Some(id) = identifier(&from[key]) {
            into[key] = json!(id);
        }
    }
}

fn compact(row: &Value) -> Option<Value> {
    let outer = row["type"].as_str()?;
    let p = &row["payload"];
    let inner = p["type"].as_str().unwrap_or_default();
    let mut q = json!({});
    match (outer, inner) {
        ("turn_context", _) => {}
        ("event_msg", "task_started" | "task_complete" | "turn_aborted") => {
            for key in ["duration_ms","started_at_ms","completed_at_ms"] {
                if p[key].is_i64() { q[key] = p[key].clone(); }
            }
        }
        ("event_msg", "item_completed") if p["item"]["type"] == "UserMessage" => {
            // Only this marker carries the live id of the preceding user message.
            let turn = identifier(&p["turn_id"]).filter(|id| !id.is_empty())?;
            let id = identifier(&p["item"]["id"]).filter(|id| !id.is_empty())?;
            return Some(json!({"type":outer,"payload":{
                "type":inner,"turn_id":turn,"item":{"type":"UserMessage","id":id}
            }}));
        }
        ("response_item", "message") if p["role"] == "user" || p["role"] == "assistant" => {
            // Read the speech once, from response_item. Its id may differ from the live one.
            let draft = project("codex", row).into_iter().find(|d| matches!(d.kind, "user" | "assistant"))?;
            q["role"] = p["role"].clone();
            q["content"] = Value::String(draft.text);
            identifiers(p, &mut q, &["phase"]);
        }
        ("response_item", "function_call" | "custom_tool_call") => {
            identifiers(p, &mut q, &["name","status"]);
            for key in ["arguments","input","command"] {
                if let Some(text) = p[key].as_str() { q[key] = json!(short(text)); }
            }
            if let Some([action]) = p["commandActions"].as_array().map(Vec::as_slice) {
                if let Some(command) = action["command"].as_str() {
                    q["commandActions"] = json!([{"command":short(command)}]);
                }
            }
        }
        ("response_item", "function_call_output" | "custom_tool_call_output") => {
            let output = if p["output"].is_null() { &p["content"] } else { &p["output"] };
            if let Some(text) = output.as_str() {
                q["output"] = json!(short(text));
            } else if output.is_array() {
                q["output"] = json!(OMITTED);
            }
        }
        ("event_msg", "patch_apply_end") => {
            if let Some(success) = p["success"].as_bool() { q["success"] = json!(success); }
            let mut changes = serde_json::Map::new();
            if let Some(map) = p["changes"].as_object() {
                for (path, change) in map {
                    if changes.len() >= 32 || path.len() > MAX_DETAIL_BYTES {
                        changes.insert(OMITTED.into(), json!({"type":"update","diff":OMITTED}));
                        break;
                    }
                    let mut entry = json!({});
                    identifiers(change, &mut entry, &["type"]);
                    for key in ["move_path", "movePath", "unified_diff", "diff", "content"] {
                        if let Some(text) = change[key].as_str() { entry[key] = json!(short(text)); }
                    }
                    changes.insert(path.clone(), entry);
                }
            }
            q["changes"] = Value::Object(changes);
        }
        _ => return None,
    }
    if outer != "turn_context" { q["type"] = json!(inner); }
    identifiers(p, &mut q, &["turn_id","call_id","id","item_id"]);
    if outer == "response_item" && q["turn_id"].as_str().is_none_or(str::is_empty) {
        // A page can start inside a turn, without task_started or turn_context.
        let hint = &p["internal_chat_message_metadata_passthrough"]["turn_id"];
        if let Some(turn) = identifier(hint).filter(|id| !id.is_empty()) {
            q["turn_id"] = json!(turn);
        }
    }
    let mut value = json!({"type":outer});
    value["payload"] = q;
    identifiers(row, &mut value, &["timestamp"]);
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_wire::protocol::{Role, SnapshotText};
    use std::{fs, io::Write};
    use uuid::Uuid;

    fn messages(page: &OlderPage) -> Vec<&str> {
        page.records.iter().filter_map(|record| {
            let p = &record.row["payload"];
            (p["type"] == "message").then(|| p["content"].as_str().unwrap())
        }).collect()
    }

    fn write_row(file: &mut fs::File, kind: &str, payload: Value) {
        writeln!(file, "{}\r", json!({"timestamp":"2026-12-22T00:00:00Z","type":kind,"payload":payload})).unwrap();
    }

    #[test]
    fn reads_the_latest_thirty_messages_by_turn_and_continues_without_an_overlap() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        let mut expected_start = 0;
        for turn in 0..18 {
            if turn == 3 { expected_start = file.metadata().unwrap().len(); }
            let id = format!("t{turn}");
            write_row(&mut file,"event_msg",json!({"type":"task_started","turn_id":id}));
            write_row(&mut file,"turn_context",json!({"turn_id":id,"cwd":"private-setting"}));
            let user = format!("質問{turn}");
            write_row(&mut file,"response_item",json!({"type":"message","role":"user","item_id":format!("u{turn}"),
                "content":[{"type":"input_text","text":user},{"type":"input_image","image_url":"private-image"}]}));
            write_row(&mut file,"event_msg",json!({"type":"user_message","message":user}));
            write_row(&mut file,"response_item",json!({"type":"function_call","call_id":"cmd","name":"exec_command",
                "arguments":"x".repeat(12_000)}));
            write_row(&mut file,"response_item",json!({"type":"function_call_output","call_id":"cmd","output":"y".repeat(35_000)}));
            write_row(&mut file,"event_msg",json!({"type":"patch_apply_end","success":true,
                "changes":{"a.txt":{"type":"update","move_path":"b.txt","unified_diff":"+line"}}}));
            let reply = format!("返事{turn}");
            write_row(&mut file,"response_item",json!({"type":"message","role":"assistant","id":format!("a{turn}"),"content":reply}));
            write_row(&mut file,"event_msg",json!({"type":"agent_message","message":reply}));
            write_row(&mut file,"event_msg",json!({"type":"task_complete","turn_id":id,"last_agent_message":reply}));
        }
        let size = file.metadata().unwrap().len();
        file.write_all(b"{\"incomplete\":true}").unwrap();
        drop(file);
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let latest = history.older(None).unwrap();
        assert_eq!((latest.start, latest.next), (expected_start, size));
        assert_eq!(messages(&latest).len(), 30);
        assert_eq!(messages(&latest)[0], "質問3");
        assert_eq!(messages(&latest)[29], "返事17");
        assert_eq!(latest.records[0].row["payload"]["type"], "task_started");
        assert_eq!(latest.records[2].row["payload"]["item_id"], "u3");
        let rows = &latest.records;
        assert!(rows.windows(2).all(|pair| pair[0].end <= pair[1].start));
        let bytes = fs::read(&path).unwrap();
        for row in rows {
            let original: Value = serde_json::from_slice(&bytes[row.start as usize..row.end as usize]).unwrap();
            assert_eq!(original["type"], row.row["type"]);
            assert_eq!(original["payload"]["type"], row.row["payload"]["type"]);
        }
        let wire = json!(latest);
        assert_eq!(wire["next"], size.to_string());
        assert_eq!(wire["records"][0]["start"], expected_start.to_string());
        assert_eq!(wire["records"][0]["end"], rows[0].end.to_string());
        let encoded = wire.to_string();
        for omitted in ["private-setting","private-image","user_message","agent_message","last_agent_message"] {
            assert!(!encoded.contains(omitted), "{omitted}");
        }
        for kept in ["exec_command","function_call_output","patch_apply_end","b.txt","task_complete"] {
            assert!(encoded.contains(kept), "{kept}");
        }
        assert!(encoded.len() < 192 * 1024);
        let earlier = history.older(Some(latest.start)).unwrap();
        assert_eq!((earlier.start, earlier.next), (0, latest.start));
        assert_eq!(messages(&earlier), ["質問0","返事0","質問1","返事1","質問2","返事2"]);
        assert_eq!(latest.boundary, earlier.boundary);
    }

    #[test]
    fn keeps_the_fixed_end_and_refuses_a_split_record_or_an_overwritten_source() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        for text in ["again", "again"] {
            write_row(&mut file,"response_item",json!({"type":"message","role":"assistant","content":text}));
        }
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let end = history.fixed_end();
        write_row(&mut file,"response_item",json!({"type":"message","role":"assistant","content":"new"}));
        drop(file);
        assert_eq!(messages(&history.older(None).unwrap()), ["again","again"]);
        assert!(history.older(Some(end - 2)).is_err());
        assert!(history.older(Some(end + 1)).is_err());
        let old = fs::read_to_string(&path).unwrap();
        fs::write(&path, old.replace("again", "other")).unwrap();
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(30)).unwrap();
        assert!(history.older(None).is_err());
    }

    #[test]
    fn skips_large_non_messages_without_losing_their_call_or_the_text_on_either_side() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        write_row(&mut file,"response_item",json!({"type":"message","role":"user","content":"before"}));
        write_row(&mut file,"response_item",json!({"type":"function_call","name":"shell","call_id":"long"}));
        file.write_all(br#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"long","output":""#).unwrap();
        for _ in 0..40 { file.write_all(&[b'x'; 64 * 1024]).unwrap(); }
        file.write_all(b"\"}}\n").unwrap();
        write_row(&mut file,"response_item",json!({"type":"message","role":"assistant","content":"after"}));
        drop(file);
        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let page = history.older(None).unwrap();
        assert_eq!(messages(&page), ["before","after"]);
        assert_eq!(page.records[2].row["payload"]["type"], "function_call_output");
        assert_eq!(page.records[2].row["payload"]["call_id"], "long");
        assert!(json!(page).to_string().len() < 16_384);
    }

    #[test]
    fn matches_only_the_new_anonymous_occurrence_past_the_large_archive_cutoff() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        file.write_all(br#"{"type":"world_state","payload":{"padding":""#).unwrap();
        for _ in 0..257 { file.write_all(&[b'x'; 64 * 1024]).unwrap(); }
        file.write_all(b"\"}}\n").unwrap();
        let msg = json!({"type":"message","role":"assistant","content":"repeated"});
        write_row(&mut file,"response_item",msg.clone());
        let floor = file.metadata().unwrap().len();
        write_row(&mut file,"response_item",msg);
        drop(file);
        let mut history = History::open(&path, Uuid::new_v4(), 7).unwrap();
        let sample = SnapshotText {
            item_id: "item".into(), turn_id: Some("turn".into()), position: 1, sequence: 7,
            role: Role::Assistant, text: "repeated".into(), completed: true, truncated: false, cancelled: false,
        };
        history.match_live_messages(floor, &[sample]).unwrap();
        assert_eq!(history.boundary.archive_matches.len(), 1);
        let hit = &history.boundary.archive_matches[0];
        assert_eq!((hit.start, hit.end, hit.sequence), (floor, history.fixed_end(), 7));
    }

    // A committed but broken JSON line consumes its own source bytes. Both valid
    // neighbours must retain their exact offsets, even when the file ends mid-row.
    fn check_broken_history_line(write_broken: impl FnOnce(&mut fs::File)) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("damaged.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        write_row(&mut file, "response_item", json!({"type":"message","role":"user","content":"before"}));
        let first_end = file.metadata().unwrap().len();
        write_broken(&mut file);
        let second_start = file.metadata().unwrap().len();
        write_row(&mut file, "response_item", json!({"type":"message","role":"assistant","content":"after"}));
        let end = file.metadata().unwrap().len();
        file.write_all(b"{\"type\":\"unfinished\"").unwrap();
        drop(file);

        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let page = history.older(None).expect("a bad JSON line must not hide its neighbours");
        assert_eq!((page.start, page.next), (0, end));
        assert_eq!(messages(&page), ["before", "after"]);
        assert_eq!(page.records.iter().map(|row| (row.start, row.end)).collect::<Vec<_>>(),
            [(0, first_end), (second_start, end)]);
        let earlier = history.older(Some(second_start)).unwrap();
        assert_eq!((earlier.start, earlier.next), (0, second_start));
        assert_eq!(messages(&earlier), ["before"]);
        assert!(history.older(Some(first_end - 1)).is_err());
        assert!(history.older(Some(end + 1)).is_err());
    }

    #[test]
    fn s28_skips_a_cut_off_json_line_between_messages() {
        check_broken_history_line(|file| {
            file.write_all(b"{\"type\":\"response_item\",\"payload\":{\"content\":\"cut\n").unwrap();
        });
    }

    #[test]
    fn s28_skips_an_empty_history_line_between_messages() {
        for blank in [b"\n".as_slice(), b"\r\n".as_slice()] {
            check_broken_history_line(|file| file.write_all(blank).unwrap());
        }
    }

    #[test]
    fn s28_skips_a_nul_only_history_line_between_messages() {
        check_broken_history_line(|file| file.write_all(b"\0\0\0\0\n").unwrap());
    }

    #[test]
    fn s28_skips_a_cut_off_line_in_the_large_record_reader() {
        check_broken_history_line(|file| {
            file.write_all(br#"{"type":"response_item","payload":{"type":"message","content":""#).unwrap();
            for _ in 0..17 { file.write_all(&[b'x'; 64 * 1024]).unwrap(); }
            file.write_all(b"\n").unwrap();
        });
    }

    fn check_large_message(prefix: &[u8], middle: &[u8], suffix: &[u8], expected: &str) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("long.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        write_row(&mut file, "response_item", json!({"type":"message","role":"user","content":"before"}));
        let start = file.metadata().unwrap().len();
        file.write_all(prefix).unwrap();
        for _ in 0..32 { file.write_all(&[b'x'; 64 * 1024]).unwrap(); }
        file.write_all(middle).unwrap();
        for _ in 0..32 { file.write_all(&[b'y'; 64 * 1024]).unwrap(); }
        file.write_all(b"z").unwrap();
        file.write_all(suffix).unwrap();
        file.write_all(b"\n").unwrap();
        let end = file.metadata().unwrap().len();
        write_row(&mut file, "response_item", json!({"type":"message","role":"assistant","content":"after"}));
        let next = file.metadata().unwrap().len();
        drop(file);

        let mut history = History::open(&path, Uuid::new_v4(), 0).unwrap();
        let page = history.older(None).expect("a long message must not discard the page");
        assert_eq!((page.start, page.next), (0, next));
        assert_eq!(messages(&page), ["before", expected, "after"]);
        let row = &page.records[1];
        assert_eq!((row.start, row.end), (start, end));
        assert_eq!(row.row["payload"]["id"], "long");
        assert!(serde_json::to_vec(&page).unwrap().len() < 16 * 1024);
    }

    #[test]
    fn s28_replaces_an_assistant_string_over_four_mib_with_the_omission_notice() {
        check_large_message(
            br#"{"type":"response_item","payload":{"type":"message","role":"assistant","id":"long","content":""#,
            b"", br#""}}"#, "（長い内容を省略しました）",
        );
    }

    #[test]
    fn s28_replaces_user_text_parts_over_four_mib_in_total_with_one_omission_notice() {
        check_large_message(
            br#"{"type":"response_item","payload":{"type":"message","role":"user","id":"long","content":[{"type":"input_text","text":""#,
            br#""},{"type":"input_text","text":""#, br#""}]}}"#, "（長い内容を省略しました）",
        );
    }

    #[test]
    fn s28_a_large_image_does_not_replace_the_short_text_in_the_same_message() {
        check_large_message(
            br#"{"type":"response_item","payload":{"type":"message","role":"user","id":"long","content":[{"type":"input_image","image_url":""#,
            b"", br#""},{"type":"input_text","text":"short"}]}}"#, "short",
        );
    }

    #[test]
    fn s28_an_unreadable_span_is_not_an_ignorable_json_row() {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"{\"type\":").unwrap();
        for end in [512, 2 * 1024 * 1024] {
            let mut budget = Budget::new();
            assert!(read_row(&mut file, Span { start: 0, end }, &mut budget).is_err());
        }
    }

    #[test]
    fn s28_messages_and_calls_keep_the_turn_and_only_the_user_completion_marker() {
        let turn = "01a30000-1111-7333-8444-555555555555";
        let user = "01a30000-2222-7333-8444-555555555555";
        let stored = "msg_01a30000-3333-7333-8444-555555555555";
        let call = "call_01a30000-4444-7333-8444-555555555555";
        for large in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("ids.jsonl");
            let mut file = fs::File::create(&path).unwrap();
            let padding = "x".repeat(if large { archive_scan::STRUCTURED_BYTES } else { 10 });
            // No task_started / turn_context. The first row can be in the middle of a turn.
            write_row(&mut file, "response_item", json!({
                "type":"message","role":"user","id":stored,"content":[{"type":"input_text","text":"hello"}],
                "internal_chat_message_metadata_passthrough":{"turn_id":turn,"extra":padding}
            }));
            write_row(&mut file, "event_msg", json!({
                "type":"item_completed","turn_id":turn,"id":"not-the-item","call_id":"not-a-call",
                "item":{"type":"UserMessage","id":user,"content":[{"text":padding}]}
            }));
            write_row(&mut file, "response_item", json!({
                "type":"custom_tool_call","id":"ctc_123","call_id":call,"name":"apply_patch","input":padding,
                "internal_chat_message_metadata_passthrough":{"turn_id":turn}
            }));
            write_row(&mut file, "event_msg", json!({
                "type":"item_completed","turn_id":turn,"item":{"type":"FileChange","id":call,"changes":padding}
            }));
            write_row(&mut file, "response_item", json!({
                "type":"custom_tool_call_output","id":"item_456","call_id":call,"output":padding,
                "internal_chat_message_metadata_passthrough":{"turn_id":turn}
            }));
            write_row(&mut file, "event_msg", json!({
                "type":"item_completed","turn_id":turn,"item":{"type":"AgentMessage","id":"msg_789"}
            }));
            write_row(&mut file, "response_item", json!({
                "type":"message","role":"assistant","id":"msg_789","content":[{"type":"output_text","text":"done"}],
                "turn_id":turn,"internal_chat_message_metadata_passthrough":{"turn_id":"not-this-turn","extra":padding}
            }));
            drop(file);
            let page = History::open(&path, Uuid::new_v4(), 0).unwrap().older(None).unwrap();
            assert_eq!(messages(&page), ["hello","done"]);
            let rows = &page.records;
            assert_eq!(rows.len(), 5, "large={large}");
            assert_eq!(rows[0].row["payload"]["id"], stored);
            assert_eq!(rows[1].row, json!({"type":"event_msg","payload":{
                "type":"item_completed","turn_id":turn,"item":{"type":"UserMessage","id":user}
            }}));
            for (row, id) in [(&rows[2], "ctc_123"), (&rows[3], "item_456")] {
                assert_eq!(row.row["payload"]["id"], id);
                assert_eq!(row.row["payload"]["call_id"], call);
            }
            assert_eq!(rows[4].row["payload"]["id"], "msg_789");
            for row in rows {
                assert_eq!(row.row["payload"]["turn_id"], turn);
                assert!(row.row["payload"].get("internal_chat_message_metadata_passthrough").is_none());
            }
            assert!(serde_json::to_vec(&page).unwrap().len() < 4096);
        }
    }

    #[test]
    fn s28_legacy_rows_and_invalid_ids_do_not_invent_matches() {
        for hint in [Value::Null, json!(""), json!(34), json!("x".repeat(513))] {
            let call = compact(&json!({"type":"response_item","payload":{
                "type":"function_call","id":"fc_001","call_id":"call_001",
                "internal_chat_message_metadata_passthrough":{"turn_id":hint}
            }})).unwrap();
            assert_eq!(call["payload"]["call_id"], "call_001");
            assert!(call["payload"].get("turn_id").is_none());
            for (turn, id) in [(hint.clone(), json!("u")), (json!("t"), hint.clone())] {
                assert!(compact(&json!({"type":"event_msg","payload":{
                    "type":"item_completed","turn_id":turn,"item":{"type":"UserMessage","id":id}
                }})).is_none());
            }
        }
        let legacy = compact(&json!({"type":"response_item","payload":{
            "type":"message","role":"user","content":"still visible"
        }})).unwrap();
        assert_eq!(legacy["payload"], json!({"type":"message","role":"user","content":"still visible"}));
    }

    #[test]
    fn s29_large_row_skips_a_wrong_metadata_type_between_valid_messages() {
        check_broken_history_line(|file| {
            let row = json!({
                "type":"response_item", "timestamp":42,
                "payload":{"type":"message","role":"assistant","content":"wrong metadata"},
                "unused":"x".repeat(archive_scan::STRUCTURED_BYTES),
            });
            writeln!(file, "{row}").unwrap();
        });
    }

    #[test]
    fn s29_large_row_skips_a_wrong_text_type_between_valid_messages() {
        check_broken_history_line(|file| {
            // The first pass accepts the metadata. The second one reads the text.
            write_row(file, "response_item", json!({
                "type":"message","role":"user","content":[{"type":"input_text","text":42}],
                "unused":"x".repeat(archive_scan::STRUCTURED_BYTES),
            }));
        });
    }

    #[test]
    fn image_only_messages_are_not_replaced_by_the_archive_placeholder() {
        let row = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_image","image_url":"private-image"}]}});
        assert!(compact(&row).is_none());
    }

    fn check_large_parts(texts: usize, image: bool, expected: &str) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("parts.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        write_row(&mut file, "response_item", json!({"type":"message","role":"user","content":"before"}));
        let start = file.metadata().unwrap().len();
        let mut parts = vec![json!({"type":"input_text","text":"x"}); texts];
        if image { parts.push(json!({"type":"input_image","image_url":"private-image"})); }
        write_row(&mut file, "response_item", json!({
            "type":"message","role":"user","id":"many","turn_id":"turn","content":parts,
            "unused":"x".repeat(archive_scan::STRUCTURED_BYTES),
        }));
        let end = file.metadata().unwrap().len();
        write_row(&mut file, "response_item", json!({"type":"message","role":"assistant","content":"after"}));
        let next = file.metadata().unwrap().len();
        drop(file);

        let page = History::open(&path, Uuid::new_v4(), 0).unwrap().older(None).unwrap();
        assert_eq!((page.start, page.next), (0, next));
        assert_eq!(messages(&page), ["before", expected, "after"]);
        assert_eq!(page.records.len(), 3);
        let record = &page.records[1];
        assert_eq!((record.start, record.end), (start, end));
        assert_eq!(record.row["payload"]["id"], "many");
        assert_eq!(record.row["payload"]["turn_id"], "turn");
        assert!(!record.row.to_string().contains("private-image"));

        // A display placeholder cannot be used to match the original message.
        let mut file = fs::File::open(&path).unwrap();
        let original = read_row(&mut file, Span { start, end }, &mut Budget::new());
        assert_eq!(original.is_ok(), expected != OMITTED);
    }

    #[test]
    fn s29_large_message_keeps_exactly_4096_parts() {
        check_large_parts(4096, false, &vec!["x"; 4096].join("\n"));
    }

    #[test]
    fn s29_large_message_omits_more_than_4096_parts_as_one_message() {
        for count in [4097, 4098] {
            check_large_parts(count, false, "（長い内容を省略しました）");
        }
    }

    #[test]
    fn s29_large_message_counts_image_parts_without_exposing_them() {
        check_large_parts(4095, true, &vec!["x"; 4095].join("\n"));
        check_large_parts(4096, true, "（長い内容を省略しました）");
    }

    #[test]
    fn s29_large_row_still_rejects_io_failure_and_a_short_read_after_a_type_error() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("unavailable.jsonl");
        let mut write_only = fs::File::create(&path).unwrap();
        write_only.write_all(b"{\"timestamp\":42}\n").unwrap();
        let end = write_only.metadata().unwrap().len();
        assert!(large_row(&mut write_only, Span { start: 0, end }).is_err());
        drop(write_only);

        let mut file = fs::File::open(&path).unwrap();
        assert!(large_row(&mut file, Span { start: 0, end: end + 1 }).is_err());
    }
}
