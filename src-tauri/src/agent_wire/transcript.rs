//! The conversation's transcript (DESIGN-C3 §3.3 "写し", R2-005, R2-014, R2-016, R3-006, R3-007;
//! C3g step 7): what each finished turn said, kept by mycmux for every port (Codex included), so
//! that a conversation continued on another agent (C3d) can be told what came before. It is a
//! copy: the originals stay in each CLI's own records, and Codex's history is still read from its
//! rollouts.
//!
//! One file per conversation and link of its chain, `transcripts/<uuid>.<link>.jsonl`, one JSON
//! entry per line, appended and synced each turn. What follows the last turn's end (or the
//! "omitted" line), which a crash may leave, is dropped when read and cut before the next append
//! (review SB-03): at the end of the file a turn is kept whole or not at all. A turn that never
//! ended (its child stopped, its tab closed, mycmux quit) is not written.
//!
//! Two boundaries C3d reads the transcript knowing (review SB2-04):
//! - A turn whose end was published but that the writer's thread had not synced when mycmux ended
//!   is missing whole: nothing waits for the writer when the app quits. Whether quitting should wait
//!   for the jobs already queued is C3d's to decide.
//! - Past 4 MiB the oldest lines are dropped, down to 2 MiB under an "omitted" line, written through
//!   a temporary file and `durable_replace`. The shrink counts lines, not turns: the turn just after
//!   the "omitted" line may keep only its later lines.
//!
//! A file is opened without following a link and must be a plain file with one name (review SB-02).
//! The folder is checked to be a plain folder, not a link, when it is read, and again just before a
//! write, a replace and each removal (review SB2-02). Limit: std opens by name, so between that check
//! and the system call the folder could be swapped; nothing here opens a folder by its handle.

use super::protocol::{claude_addition_id, Notice, Role, Tool};
use super::trial::{durable_replace, flag_link_count, is_link, no_follow};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use uuid::Uuid;

/// A file is shrunk when an append takes it past this.
pub(super) const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// What a shrunk file keeps, its "omitted" line included.
pub(super) const SHRUNK_BYTES: u64 = 2 * 1024 * 1024;
/// A message's text past this, counted as written into its JSON line, is cut (at a character
/// boundary), so one line always fits a shrunk file (review SB-01).
pub(super) const MAX_TEXT_BYTES: usize = 512 * 1024;
/// The temporary file of a shrink is `.transcript-<16 letters or digits>.shrink`; one a crash left is
/// removed by the boot's sweep, which matches that shape exactly and nothing else (review SB-04, SB2-05).
const TEMP_PREFIX: &str = ".transcript-";
const TEMP_SUFFIX: &str = ".shrink";
const TEMP_RANDOM: usize = 16;
/// A turn's end and the "omitted" line are short (the status is one of four words, review SB2-01); a
/// longer line is not one of them, and recovery passes it without keeping it whole (review SB2-03).
const MAX_END_LINE: usize = 1024;
/// A tool's line: the first line of its command, or its name.
pub(super) const MAX_TOOL_CHARS: usize = 240;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Entry {
    User {
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        cut: bool,
        #[serde(rename = "turnId", default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(rename = "itemId", default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(default, skip_serializing_if = "is_false")]
        cancelled: bool,
    },
    /// A late confirmation, used only in the writer queue. Its disk form is
    /// an annotation on a turn boundary. It never becomes a display row.
    #[serde(skip)]
    Cancel { item_id: String },
    Agent {
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        cut: bool,
        #[serde(rename = "turnId", default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(rename = "itemId", default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
    },
    Tool {
        line: String,
        status: Option<String>,
        #[serde(rename = "turnId", default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(rename = "itemId", default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
    },
    TurnEnd {
        status: String,
    },
    /// "これより前は省きました": older lines were dropped to keep the file small.
    Omitted,
}

// A Claude event names its visible row, independently of any CLI message or
// tool id. Keep only the bounded identities the local port can generate.
fn claude_ids(turn: Option<&str>, item: &str, prefix: &str) -> (Option<String>, Option<String>) {
    let Some(turn) = turn.filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        else { return (None, None) };
    let Some(suffix) = item.strip_prefix(prefix).filter(|s| s.len() <= 36) else { return (None, None) };
    let valid = if prefix == "claude-user-" {
        Uuid::try_parse(suffix).is_ok_and(|id| id.to_string() == suffix)
    } else {
        suffix.parse::<u32>().is_ok_and(|n| n.to_string() == suffix)
    };
    if valid { (Some(turn.to_owned()), Some(item.to_owned())) } else { (None, None) }
}

/// A live Claude journal already owns every row published since resume.
/// A shrink discards whole lines at the front, so a count alone can include
/// new rows. Keep only the last visible identity and the original row cap.
#[derive(Clone)]
pub(super) struct ClaudePrefix {
    count: usize,
    last: Option<(Option<String>, String)>,
}

impl ClaudePrefix {
    fn key(entry: &Entry) -> Option<(Option<&str>, &str)> {
        match entry {
            Entry::User { turn_id, item_id: Some(item), .. }
            | Entry::Agent { turn_id, item_id: Some(item), .. }
            | Entry::Tool { turn_id, item_id: Some(item), .. } => Some((turn_id.as_deref(), item.as_str())),
            _ => None,
        }
    }

    pub(super) fn at_open(rows: &[Entry]) -> Option<Self> {
        if rows.is_empty() {
            return None;
        }
        let last = rows.iter().rev().find_map(Self::key)
            .map(|(turn, item)| (turn.map(str::to_owned), item.to_owned()));
        Some(Self { count: rows.len(), last })
    }

    pub(super) fn retained<'a>(&self, rows: &'a [Entry]) -> &'a [Entry] {
        let rows = &rows[..self.count.min(rows.len())];
        let after = self.last.as_ref().and_then(|(turn, item)| {
            rows.iter().rposition(|entry| Self::key(entry) == Some((turn.as_deref(), item.as_str())))
        }).map_or(0, |i| i + 1);
        // Keep old-format rows, turn ends and the omission marker. When
        // the last old id was evicted, every remaining id belongs to live.
        let tail = rows[after..].iter().take_while(|entry| Self::key(entry).is_none()).count();
        &rows[..after + tail]
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// What `c` takes once serde_json writes it into a JSON string: a control character takes 6 bytes
/// (`\u001b`), a quote, a backslash and the five with a short escape 2, any other its UTF-8 length.
fn written_len(c: char) -> usize {
    match c {
        '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
        '\u{0}'..='\u{1f}' => 6,
        _ => c.len_utf8(),
    }
}

/// The text cut so that it takes at most `MAX_TEXT_BYTES` once written (review SB-01: counted before
/// writing, a text of control characters took six times the bound and a shrink kept nothing).
fn bounded(text: &str) -> (String, bool) {
    let mut written = 0;
    for (index, c) in text.char_indices() {
        written += written_len(c);
        if written > MAX_TEXT_BYTES {
            return (text[..index].to_owned(), true);
        }
    }
    (text.to_owned(), false)
}

fn tool_line(tool: &Tool) -> String {
    let line = tool.command.as_deref().and_then(|command| command.lines().find(|line| !line.trim().is_empty()))
        .unwrap_or(&tool.name).trim();
    line.chars().take(MAX_TOOL_CHARS).collect()
}

/// A tool's status, cut like its line, so every line of the file is bounded (review SB2-01).
fn tool_status(tool: &Tool) -> Option<String> {
    tool.status.as_deref().map(|status| status.chars().take(MAX_TOOL_CHARS).collect())
}

/// How a turn ended, as one of the words Codex's turns end with; anything else is `unknown`. A status
/// of any length would make the newest line, which a shrink always keeps, exceed 2 MiB (review SB2-01).
fn turn_status(status: &str) -> String {
    match status {
        "completed" | "interrupted" | "failed" => status.to_owned(),
        _ => "unknown".to_owned(),
    }
}

/// What one message's deltas added up to so far, kept only until its completion: a completion that comes
/// without its full text is written as this (C3f1 review F1A2-04). The limits are the journal's.
const MAX_STREAMED_ITEMS: usize = 32;
const MAX_STREAMED_BYTES: usize = 8 * 1024;

/// How many items that lost their place (past `MAX_STREAMED_ITEMS`) are remembered by name; past this the turn
/// only remembers that some were lost.
const MAX_LOST_ITEMS: usize = 64;

#[derive(Debug)]
struct Streamed {
    item: String,
    /// The turn the text was written for, when the notice said.
    turn: Option<String>,
    text: String,
    truncated: bool,
    /// The item lost its place for a while, so the text is the later part of the message only.
    partial: bool,
}

/// One turn's entries, gathered from the port-neutral notices as they are published.
#[derive(Debug, Default)]
pub(super) struct Turn {
    entries: Vec<Entry>,
    // Claude tools may finish in any order. Each started row owns one
    // position until this turn ends, including an in-progress text block.
    positions: std::collections::BTreeMap<String, (usize, bool)>,
    streamed: Vec<Streamed>,
    /// The turn the entries and the text belong to, once a notice named it.
    turn: Option<String>,
    /// Items whose text was not kept for want of a place, each with the turn it was for (F1A3-07).
    lost: Vec<(Option<String>, String)>,
    /// More items were lost than `MAX_LOST_ITEMS` can name: any message may be cut.
    lost_more: bool,
}

impl Turn {
    /// An item whose text is not kept: its message is cut when it ends with no full text (F1A3-07).
    fn lose(&mut self, item: &str, turn: Option<&str>) {
        if self.lost.len() >= MAX_LOST_ITEMS {
            self.lost_more = true;
        } else if !self.lost.iter().any(|(_, lost)| lost == item) {
            self.lost.push((turn.map(str::to_owned), item.to_owned()));
        }
    }

    /// Adds a delta to its item, up to the journal's limits (8 KiB of an item, 32 items at once).
    fn stream(&mut self, item: &str, delta: &str, turn: Option<&str>) {
        if item.len() > 128 {
            self.lost_more = true;
            return;
        }
        let index = match self.streamed.iter().position(|row| row.item == item) {
            Some(index) => index,
            None => {
                if self.streamed.len() >= MAX_STREAMED_ITEMS {
                    self.lose(item, turn);
                    return;
                }
                let partial = self.lost.iter().any(|(_, lost)| lost == item);
                self.streamed.push(Streamed {
                    item: item.to_owned(), turn: turn.map(str::to_owned), text: String::new(), truncated: false, partial,
                });
                self.streamed.len() - 1
            }
        };
        let row = &mut self.streamed[index];
        if row.truncated {
            return;
        }
        let mut wanted = (MAX_STREAMED_BYTES - row.text.len()).min(delta.len());
        while !delta.is_char_boundary(wanted) {
            wanted -= 1;
        }
        row.text.push_str(&delta[..wanted]);
        row.truncated |= wanted < delta.len();
    }

    /// The text an item's deltas added up to, and whether it was cut (by a limit, or because the item lost its
    /// place for a while); the item is forgotten.
    fn take_streamed(&mut self, item: &str) -> (String, bool) {
        let lost = match self.lost.iter().position(|(_, lost)| lost == item) {
            Some(index) => {
                self.lost.remove(index);
                true
            }
            None => self.lost_more,
        };
        match self.streamed.iter().position(|row| row.item == item) {
            Some(index) => {
                let row = self.streamed.remove(index);
                (row.text, row.truncated || row.partial || lost)
            }
            None => (String::new(), lost),
        }
    }

    fn record(&mut self, mut entry: Entry, starting: bool) {
        let item = match &entry {
            Entry::User { item_id, .. } | Entry::Agent { item_id, .. } | Entry::Tool { item_id, .. } => item_id,
            _ => return,
        };
        if let Some(item) = item {
            if let Some((index, pending)) = self.positions.get_mut(item) {
                if !starting && *pending {
                    if let (Entry::User { cancelled: true, .. }, Entry::User { cancelled, .. }) =
                        (&self.entries[*index], &mut entry)
                    {
                        *cancelled = true;
                    }
                    self.entries[*index] = entry;
                    *pending = false;
                }
                return;
            }
            self.positions.insert(item.clone(), (self.entries.len(), starting));
        } else if starting {
            return;
        }
        self.entries.push(entry);
    }

    fn finish_pending(&mut self) {
        for (item, (index, pending)) in std::mem::take(&mut self.positions) {
            if pending && matches!(self.entries[index], Entry::Agent { .. }) {
                let (body, shortened) = self.take_streamed(&item);
                if let Entry::Agent { text, cut, .. } = &mut self.entries[index] {
                    *text = body;
                    *cut = shortened;
                }
            }
        }
    }

    /// Keeps what the transcript holds of `notice`. Returns the turn's entries when it ended; a
    /// turn that started while the one before had not ended gives that one's entries first,
    /// ended as `unknown`.
    #[cfg(test)]
    pub(super) fn observe(&mut self, notice: &Notice) -> Option<Vec<Entry>> {
        self.observe_in(notice, None)
    }

    /// A cancellation of an already finished turn yields one separate annotation for the writer.
    /// Text of a turn goes out before the turn's own
    /// start (the order of what waited), so the start of the turn the entries belong to is not a new turn: it
    /// keeps what was gathered. Only another turn's start ends the earlier one (C3f1 review F1A3-06).
    pub(super) fn observe_in(&mut self, notice: &Notice, turn: Option<&str>) -> Option<Vec<Entry>> {
        self.observe_port(notice, turn, false)
    }

    pub(super) fn observe_claude_in(&mut self, notice: &Notice, turn: Option<&str>) -> Option<Vec<Entry>> {
        self.observe_port(notice, turn, true)
    }

    fn observe_port(&mut self, notice: &Notice, turn: Option<&str>, claude: bool) -> Option<Vec<Entry>> {
        if let Notice::MessageCancelled { item_id } = notice {
            if turn.is_some() || claude_addition_id(item_id).is_none() {
                return None;
            }
            for entry in &mut self.entries {
                if let Entry::User { item_id: Some(id), cancelled, .. } = entry {
                    if id.as_str() == item_id.as_str() {
                        *cancelled = true;
                        return None;
                    }
                }
            }
            // The turn may already be on its way to disk. Queue the confirmation
            // behind it, independently of any later turn now being assembled.
            return Some(vec![Entry::Cancel { item_id: item_id.clone() }]);
        }
        if self.turn.is_none() && !matches!(notice, Notice::TurnStarted) {
            self.turn = turn.map(str::to_owned);
        }
        match notice {
            Notice::MessageDelta { item_id, text } => {
                if claude && !self.positions.contains_key(item_id) {
                    let (turn_id, item_id) = claude_ids(turn, item_id, "claude-text-");
                    self.record(Entry::Agent { text: String::new(), cut: false, turn_id, item_id }, true);
                }
                self.stream(item_id, text, turn);
                None
            }
            Notice::MessageStarted { item_id, role } | Notice::MessageCompleted { item_id, role, .. } => {
                let (text, cut, starting) = match notice {
                    Notice::MessageCompleted { text, cleared, .. } => {
                        let streamed = self.take_streamed(item_id);
                        let (text, cut) = if !text.is_empty() || *cleared { bounded(text) } else { streamed };
                        (text, cut, false)
                    }
                    _ if claude => (String::new(), false, true),
                    _ => return None,
                };
                let scope = if claude { turn } else { None };
                let entry = match role {
                    Role::User => {
                        let (turn_id, item_id) = if turn.is_none() && claude_addition_id(item_id).is_some() {
                            (None, Some(item_id.clone()))
                        } else {
                            claude_ids(scope, item_id, "claude-user-")
                        };
                        Entry::User { text, cut, turn_id, item_id, cancelled: false }
                    }
                    Role::Assistant => {
                        let (turn_id, item_id) = claude_ids(scope, item_id, "claude-text-");
                        Entry::Agent { text, cut, turn_id, item_id }
                    }
                };
                self.record(entry, starting);
                None
            }
            Notice::ToolStarted { item_id, tool } | Notice::ToolCompleted { item_id, tool } => {
                let starting = matches!(notice, Notice::ToolStarted { .. });
                if starting && !claude { return None; }
                let (turn_id, item_id) = claude_ids(if claude { turn } else { None }, item_id, "claude-tool-");
                self.record(Entry::Tool { line: tool_line(tool), status: tool_status(tool), turn_id, item_id }, starting);
                None
            }
            Notice::TurnCompleted { status } => {
                self.finish_pending();
                self.streamed.clear();
                self.lost.clear();
                self.lost_more = false;
                self.turn = None;
                let mut entries = std::mem::take(&mut self.entries);
                entries.push(Entry::TurnEnd { status: turn_status(status) });
                Some(entries)
            }
            Notice::TurnStarted => {
                let same = turn.is_some() && self.turn.as_deref() == turn;
                if same {
                    return None;
                }
                self.finish_pending();
                self.streamed.retain(|row| turn.is_some() && row.turn.as_deref() == turn);
                self.lost.retain(|(lost, _)| turn.is_some() && lost.as_deref() == turn);
                self.lost_more = false;
                self.turn = turn.map(str::to_owned);
                if self.entries.is_empty() {
                    return None;
                }
                let mut entries = std::mem::take(&mut self.entries);
                entries.push(Entry::TurnEnd { status: "unknown".into() });
                Some(entries)
            }
            _ => None,
        }
    }
}

pub(super) fn file_name(conversation: Uuid, link: u32) -> String {
    format!("{}.{link}.jsonl", conversation.hyphenated())
}

/// The conversation a file of the folder belongs to, by the shape of its name:
/// `<uuid>.<link>.jsonl` or `<uuid>.handoff.txt`, the uuid in its lower-case hyphenated form.
pub(super) fn owner(name: &str) -> Option<Uuid> {
    let (id, rest) = name.split_once('.')?;
    let conversation = Uuid::parse_str(id).ok().filter(|uuid| uuid.hyphenated().to_string() == id)?;
    if rest == "handoff.txt" {
        return Some(conversation);
    }
    let link = rest.strip_suffix(".jsonl")?;
    let canonical = link.parse::<u32>().is_ok_and(|number| number.to_string() == link);
    canonical.then_some(conversation)
}

fn folder(dir: &Path) -> io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => Ok(()),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::create_dir(dir),
        Err(error) => Err(error),
    }
}

/// Even an empty or incomplete file is evidence that a row may have been sent.
pub(super) fn no_record(dir: &Path, conversation: Uuid) -> bool {
    match plain_folder(dir) {
        Ok(false) => true,
        Ok(true) => matches!(fs::symlink_metadata(dir.join(file_name(conversation, 0))),
            Err(error) if error.kind() == io::ErrorKind::NotFound),
        Err(_) => false,
    }
}

/// The folder is a plain folder, not a link or a junction (`false` when absent); anything else is an
/// error. Checked on read, and again just before a write, a replace and a removal (review SB2-02).
fn plain_folder(dir: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => Ok(true),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// The folder is still the plain folder it was: a write, a replace or a removal goes ahead only then.
fn folder_kept(dir: &Path) -> io::Result<()> {
    if plain_folder(dir)? { Ok(()) } else { Err(io::ErrorKind::NotFound.into()) }
}

/// Opens a file of the folder the way the ledger is opened (review SB-02): a link is not followed,
/// and what the handle opened must be a plain file with one name, so a name swapped for a link or
/// a second name of another file between a check and the open is never written. `create` makes it
/// when absent; otherwise an absent file is `None`.
fn open_plain(path: &Path, create: bool) -> io::Result<Option<File>> {
    let mut options = OpenOptions::new();
    options.read(true);
    if create {
        // Not opened to append: a file opened so on Windows cannot be cut (`set_len`).
        options.write(true).create(true).truncate(false);
    }
    let file = match no_follow(&mut options).open(path) {
        Ok(file) => file,
        Err(error) if !create && error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    if is_link(&meta) || !meta.is_file() || flag_link_count(&file)? != 1 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(file))
}

/// Record possible delivery before writing the first prompt. Reopening an
/// existing transcript must never truncate, repair or replace its contents.
pub(super) fn mark_sent(dir: &Path, tab: Uuid) -> io::Result<()> {
    folder(dir)?;
    let file = open_plain(&dir.join(file_name(tab, 0)), true)?.ok_or(io::ErrorKind::NotFound)?;
    folder_kept(dir)?;
    file.sync_all()
}

/// A line that ends a turn, or stands for the turns dropped before it.
fn ends_turns(entry: &Entry) -> bool {
    matches!(entry, Entry::TurnEnd { .. } | Entry::Omitted)
}

/// A late cancellation uses a field an earlier reader can ignore on a
/// boundary it knows. A new kind here would invalidate all later turns for it.
fn decode_line(line: &[u8]) -> Option<Entry> {
    let entry = serde_json::from_slice::<Entry>(line).ok()?;
    if matches!(entry, Entry::TurnEnd { .. }) {
        #[derive(Deserialize)]
        struct Annotation {
            #[serde(rename = "cancelledItemId")]
            item_id: Option<String>,
        }
        if let Some(item_id) = serde_json::from_slice::<Annotation>(line).ok()?.item_id {
            return Some(Entry::Cancel { item_id });
        }
    }
    Some(entry)
}

/// Scanning backwards, only keep consecutive annotations immediately after
/// a real end. An annotation by itself cannot commit an unfinished turn.
fn boundary(line: &[u8], end: u64, annotated_end: &mut Option<u64>) -> Option<u64> {
    match (line.len() <= MAX_END_LINE).then(|| decode_line(line)).flatten() {
        Some(Entry::Cancel { .. }) => { annotated_end.get_or_insert(end); }
        Some(entry) if ends_turns(&entry) => return Some(annotated_end.unwrap_or(end)),
        _ => *annotated_end = None,
    }
    None
}

/// Where the file's last finished turn ends: after its last line that is a turn's end or the
/// "omitted" line (0 if it has none). Read back from the end once, a block at a time; only the part of
/// a line that crosses a block's edge is carried to the next block, and no more than `MAX_END_LINE` of
/// it (review SB2-03).
fn finished_length(file: &mut (impl Read + Seek), length: u64) -> io::Result<u64> {
    const BLOCK: usize = 64 * 1024;
    let complete = complete_length(file, length)?;
    if complete == 0 {
        return Ok(0);
    }
    let mut block = vec![0u8; BLOCK];
    // The line being gathered ends at `line_end` (after its line break); `carry` holds its bytes read so
    // far, from the last block's edge up to that line break, unless it grew past `MAX_END_LINE`.
    let (mut line_end, mut cursor) = (complete, complete - 1);
    let (mut carry, mut long) = (Vec::new(), false);
    let mut annotated_end = None;
    while cursor > 0 {
        let start = cursor.saturating_sub(BLOCK as u64);
        let part = &mut block[..(cursor - start) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(part)?;
        let mut right = part.len();
        while let Some(index) = part[..right].iter().rposition(|byte| *byte == b'\n') {
            if long {
                annotated_end = None;
            } else {
                let mut line = part[index + 1..right].to_vec();
                line.extend_from_slice(&carry);
                if let Some(end) = boundary(&line, line_end, &mut annotated_end) {
                    return Ok(end);
                }
            }
            line_end = start + index as u64 + 1;
            (carry, long) = (Vec::new(), false);
            right = index;
        }
        if !long && right + carry.len() <= MAX_END_LINE {
            let mut joined = part[..right].to_vec();
            joined.extend_from_slice(&carry);
            carry = joined;
        } else {
            (carry, long) = (Vec::new(), true);
        }
        cursor = start;
    }
    Ok(if long { 0 } else { boundary(&carry, line_end, &mut annotated_end).unwrap_or(0) })
}

/// Where the file's last complete line ends: after its last line break (0 if it has none).
fn complete_length(file: &mut (impl Read + Seek), length: u64) -> io::Result<u64> {
    let mut end = length;
    let mut chunk = vec![0u8; 64 * 1024];
    while end > 0 {
        let start = end.saturating_sub(chunk.len() as u64);
        let part = &mut chunk[..(end - start) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(part)?;
        if let Some(index) = part.iter().rposition(|byte| *byte == b'\n') {
            return Ok(start + index as u64 + 1);
        }
        end = start;
    }
    Ok(0)
}

/// Adds a finished turn or a late cancellation to the conversation's file, and syncs it.
pub(super) fn append(dir: &Path, conversation: Uuid, link: u32, entries: &[Entry]) -> io::Result<()> {
    let mut lines = Vec::new();
    if let [Entry::Cancel { item_id }] = entries {
        // This is the ordered writer thread. Never append a second mark, undo
        // a removal or create a file for an absent or already evicted message.
        if claude_addition_id(item_id).is_none() || !read_claude(dir, conversation, link)?.iter().any(|entry| {
            matches!(entry, Entry::User { item_id: Some(id), cancelled: false, .. } if id == item_id)
        }) {
            return Ok(());
        }
        let note = serde_json::json!({"kind":"turnEnd", "status":"interrupted", "cancelledItemId":item_id});
        serde_json::to_writer(&mut lines, &note).map_err(io::Error::other)?;
        lines.push(b'\n');
    } else {
        for entry in entries {
            serde_json::to_writer(&mut lines, entry).map_err(io::Error::other)?;
            lines.push(b'\n');
        }
    }
    folder(dir)?;
    let path = dir.join(file_name(conversation, link));
    let mut file = open_plain(&path, true)?.ok_or(io::ErrorKind::NotFound)?;
    let length = file.metadata()?.len();
    let finished = finished_length(&mut file, length)?;
    folder_kept(dir)?;
    if finished != length {
        file.set_len(finished)?;
    }
    file.seek(SeekFrom::Start(finished))?;
    file.write_all(&lines)?;
    file.sync_all()?;
    if file.metadata()?.len() > MAX_FILE_BYTES {
        let mut text = Vec::new();
        file.seek(SeekFrom::Start(0))?;
        file.read_to_end(&mut text)?;
        // Closed before it is replaced.
        drop(file);
        shrink(dir, &path, &text)?;
    }
    Ok(())
}

/// Keeps the newest lines of `text` (the file at `path`) that fit `SHRUNK_BYTES` under one
/// "omitted" line. The newest line is kept even when it alone does not fit (review SB-01).
fn shrink(dir: &Path, path: &Path, text: &[u8]) -> io::Result<()> {
    let mut header = serde_json::to_vec(&Entry::Omitted).map_err(io::Error::other)?;
    header.push(b'\n');
    let lines: Vec<&[u8]> = text.split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty() && *line != &header[..header.len() - 1]).collect();
    let budget = SHRUNK_BYTES as usize - header.len();
    let mut kept = 0;
    let mut first = lines.len();
    while first > 0 && (first == lines.len() || kept + lines[first - 1].len() + 1 <= budget) {
        first -= 1;
        kept += lines[first].len() + 1;
    }
    let mut temp = tempfile::Builder::new().prefix(TEMP_PREFIX).suffix(TEMP_SUFFIX).rand_bytes(TEMP_RANDOM)
        .tempfile_in(dir)?;
    temp.write_all(&header)?;
    for line in &lines[first..] {
        temp.write_all(line)?;
        temp.write_all(b"\n")?;
    }
    temp.as_file().sync_all()?;
    // The name replaced is still the conversation's plain file, in the same plain folder (review SB2-02).
    folder_kept(dir)?;
    open_plain(path, false)?.ok_or(io::ErrorKind::NotFound)?;
    durable_replace(temp, path)
}

/// A shrink's temporary file, by the exact shape `shrink` gives its name (review SB2-05).
fn shrink_temp(name: &str) -> bool {
    name.strip_prefix(TEMP_PREFIX).and_then(|rest| rest.strip_suffix(TEMP_SUFFIX))
        .is_some_and(|random| random.len() == TEMP_RANDOM && random.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

/// The conversation's entries up to its last finished turn; none if it has no file. What follows
/// that turn's end is dropped, whatever it holds (review SB-03); a line before it that is not an
/// entry is an error.
pub(super) fn read(dir: &Path, conversation: Uuid, link: u32) -> io::Result<Vec<Entry>> {
    read_entries(dir, conversation, link, false)
}

/// Claude keeps the valid rows of a finished turn even when a line is
/// damaged. The last real boundary is still required, including on resume.
pub(super) fn read_claude(dir: &Path, conversation: Uuid, link: u32) -> io::Result<Vec<Entry>> {
    read_entries(dir, conversation, link, true)
}

fn read_entries(dir: &Path, conversation: Uuid, link: u32, claude: bool) -> io::Result<Vec<Entry>> {
    // A linked folder is not read: its files are not mycmux's (review SB2-02).
    if !plain_folder(dir)? {
        return Ok(Vec::new());
    }
    let path = dir.join(file_name(conversation, link));
    let Some(mut file) = open_plain(&path, false)? else { return Ok(Vec::new()) };
    let mut text = Vec::new();
    file.read_to_end(&mut text)?;
    let complete = text.iter().rposition(|byte| *byte == b'\n').map_or(0, |index| index + 1);
    let (mut entries, mut finished, mut broken) = (Vec::new(), 0, false);
    let mut damaged = false;
    let mut additions = std::collections::BTreeMap::<Uuid, usize>::new();
    for line in text[..complete].split(|byte| *byte == b'\n').filter(|line| !line.is_empty()) {
        let Some(mut entry) = decode_line(line) else {
            broken = true;
            continue;
        };
        if let Entry::Cancel { item_id } = &entry {
            if !broken && entries.len() == finished {
                if let Some(index) = claude_addition_id(item_id).and_then(|id| additions.get(&id)) {
                    if let Some(Entry::User { cancelled, .. }) = entries.get_mut(*index) {
                        *cancelled = true;
                    }
                }
            }
            continue;
        }
        match &mut entry {
            Entry::User { turn_id, item_id, cancelled, .. } => {
                if let Some(id) = item_id.as_deref().and_then(claude_addition_id).filter(|_| turn_id.is_none()) {
                    let std::collections::btree_map::Entry::Vacant(slot) = additions.entry(id) else { continue; };
                    slot.insert(entries.len());
                } else {
                    (*turn_id, *item_id) = claude_ids(turn_id.as_deref(), item_id.as_deref().unwrap_or(""), "claude-user-");
                    *cancelled = false;
                }
            }
            Entry::Agent { turn_id, item_id, .. } => {
                (*turn_id, *item_id) = claude_ids(turn_id.as_deref(), item_id.as_deref().unwrap_or(""), "claude-text-");
            }
            Entry::Tool { turn_id, item_id, .. } => {
                (*turn_id, *item_id) = claude_ids(turn_id.as_deref(), item_id.as_deref().unwrap_or(""), "claude-tool-");
            }
            _ => {}
        }
        let ends = ends_turns(&entry);
        entries.push(entry);
        if ends {
            if broken && !claude {
                return Err(io::ErrorKind::InvalidData.into());
            }
            damaged |= broken;
            broken = false;
            finished = entries.len();
        }
    }
    entries.truncate(finished);
    // An empty marker is legitimate. A broken copy with no recoverable
    // messages must not look like a conversation that has never been sent.
    if claude && !text.is_empty() && (damaged || broken || complete < text.len() || entries.is_empty())
        && !entries.iter().any(|row| matches!(row, Entry::User { .. } | Entry::Agent { .. } | Entry::Tool { .. }))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(entries)
}

/// Deletes the conversation's files (transcripts and hand-off text) that have the expected
/// names and are plain files; a link of that name is left. The caller has checked that the
/// ledger no longer holds the conversation.
pub(super) fn remove_conversation(dir: &Path, conversation: Uuid) -> io::Result<usize> {
    remove_where(dir, |name| owner(name) == Some(conversation))
}

/// Deletes the files of every conversation the ledger does not hold: those a boot removed from
/// the ledger without deleting, or left behind by a crash. A shrink's temporary file goes too: one
/// is left only by a crash before its replace, and no use is left for it (review SB-04). The boot
/// sweeps before its writer starts, so no shrink is under way.
pub(super) fn sweep(dir: &Path, in_ledger: impl Fn(Uuid) -> bool) -> io::Result<usize> {
    remove_where(dir, |name| shrink_temp(name) || owner(name).is_some_and(|owner| !in_ledger(owner)))
}

/// Deletes the plain files of the folder whose names `remove` picks; a link or a folder is left.
fn remove_where(dir: &Path, remove: impl Fn(&str) -> bool) -> io::Result<usize> {
    // A linked folder is not read: its files are not mycmux's.
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => {}
        Ok(_) => return Ok(0),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    }
    let rows = match fs::read_dir(dir) {
        Ok(rows) => rows,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut removed = 0;
    for row in rows {
        let row = row?;
        if !row.file_name().to_str().is_some_and(&remove) {
            continue;
        }
        let meta = fs::symlink_metadata(row.path())?;
        if !meta.is_file() || is_link(&meta) {
            continue;
        }
        folder_kept(dir)?;
        fs::remove_file(row.path())?;
        removed += 1;
    }
    Ok(removed)
}

enum Job {
    Append { conversation: Uuid, link: u32, entries: Vec<Entry> },
    Remove(Vec<Uuid>),
    Flush(mpsc::Sender<()>),
}

/// Writes the transcripts on one thread of its own, in the order asked: a removal never comes
/// before an append asked earlier, and no file is synced while the conversation state is
/// locked. The thread starts with the first job and ends when the last handle is dropped. A
/// transcript that could not be written is left short: the conversation goes on.
#[derive(Clone)]
pub(super) struct Writer(Arc<Inner>);

struct Inner {
    dir: PathBuf,
    sender: Mutex<Option<mpsc::Sender<Job>>>,
}

impl Writer {
    pub(super) fn new(dir: PathBuf) -> Self {
        Self(Arc::new(Inner { dir, sender: Mutex::new(None) }))
    }

    pub(super) fn append(&self, conversation: Uuid, link: u32, entries: Vec<Entry>) {
        self.send(Job::Append { conversation, link, entries });
    }

    pub(super) fn remove(&self, conversations: Vec<Uuid>) {
        if !conversations.is_empty() {
            self.send(Job::Remove(conversations));
        }
    }

    /// Drain earlier appends before taking the prefix for a new live journal.
    /// Called on a blocking worker with no coordinator lock held.
    pub(super) fn wait_for_rows(&self) -> Result<(), &'static str> {
        let (done, wait) = mpsc::channel();
        self.send(Job::Flush(done));
        wait.recv_timeout(std::time::Duration::from_secs(30)).map_err(|_| "trial_store_unavailable")
    }

    #[cfg(test)]
    pub(super) fn flush(&self) {
        self.wait_for_rows().expect("the transcript writer finished its jobs");
    }

    #[cfg(test)]
    pub(super) fn directory(&self) -> &Path {
        &self.0.dir
    }

    fn send(&self, job: Job) {
        let mut sender = self.0.sender.lock().unwrap_or_else(|error| error.into_inner());
        if sender.is_none() {
            let (send, receive) = mpsc::channel::<Job>();
            let dir = self.0.dir.clone();
            let started = std::thread::Builder::new().name("agent-wire-transcripts".into()).spawn(move || {
                for job in receive {
                    match job {
                        Job::Append { conversation, link, entries } => {
                            let _ = append(&dir, conversation, link, &entries);
                        }
                        Job::Remove(conversations) => {
                            for conversation in conversations {
                                let _ = remove_conversation(&dir, conversation);
                            }
                        }
                        Job::Flush(done) => {
                            let _ = done.send(());
                        }
                    }
                }
            });
            if started.is_err() {
                return;
            }
            *sender = Some(send);
        }
        if let Some(sender) = sender.as_ref() {
            let _ = sender.send(job);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conversation() -> Uuid {
        Uuid::new_v4()
    }

    fn user(text: &str) -> Entry {
        Entry::User { text: text.into(), cut: false, item_id: None, cancelled: false, turn_id: None }
    }

    fn agent(text: &str) -> Entry {
        Entry::Agent { text: text.into(), cut: false, turn_id: None, item_id: None }
    }

    fn end() -> Entry {
        Entry::TurnEnd { status: "completed".into() }
    }

    fn tool(name: &str, command: Option<&str>) -> Tool {
        Tool {
            name: name.into(), status: Some("completed".into()), command: command.map(str::to_owned), command_label: None,
            cwd: None, output: Some("not kept".into()), exit_code: Some(0), changes: vec![],
        }
    }

    fn streamed(item: &str, text: &str) -> Notice {
        Notice::MessageDelta { item_id: item.into(), text: text.into() }
    }

    fn finished(item: &str, text: &str, cleared: bool) -> Notice {
        Notice::MessageCompleted { item_id: item.into(), role: Role::Assistant, text: text.into(), cleared }
    }

    fn turn_end(turn: &mut Turn) -> Vec<Entry> {
        turn.observe(&Notice::TurnCompleted { status: "completed".into() }).unwrap()
    }

    fn posted(item: &str, body: &str) -> Notice {
        Notice::MessageCompleted { item_id: item.into(), role: Role::User, text: body.into(), cleared: false }
    }

    fn added(item: &str, cancelled: bool) -> Entry {
        Entry::User { text: "same".into(), cut: false, item_id: Some(item.into()), cancelled, turn_id: None }
    }

    #[test]
    fn claude_shrinks_keep_each_visible_identity_once_in_start_order() {
        let d = tempfile::tempdir().unwrap();
        let tab = conversation();
        let path = d.path().join(file_name(tab, 0));
        let mut turn = Turn::default();
        let body = "x".repeat(MAX_TEXT_BYTES - 2048);
        let (mut before, mut shrinks) = (0, 0);
        for _ in 0..15 {
            let tid = Uuid::new_v4().to_string();
            let scope = Some(tid.as_str());
            let first = format!("claude-user-{}", Uuid::new_v4());
            let extra = format!("claude-add-{}", Uuid::new_v4());
            turn.observe_claude_in(&Notice::TurnStarted, scope);
            turn.observe_claude_in(&posted(&first, "same"), scope);
            turn.observe_claude_in(&Notice::MessageStarted { item_id: "claude-text-0".into(), role: Role::Assistant }, scope);
            turn.observe_claude_in(&streamed("claude-text-0", "x"), scope);
            turn.observe_claude_in(&posted(&extra, "same"), None);
            turn.observe_claude_in(&finished("claude-text-0", &body, false), scope);
            let current = turn.observe_claude_in(&Notice::TurnCompleted { status: "completed".into() }, scope).unwrap();
            append(d.path(), tab, 0, &current).unwrap();
            let size = fs::metadata(&path).unwrap().len();
            assert!(size <= MAX_FILE_BYTES);
            if size < before {
                shrinks += 1;
                assert!(before > MAX_FILE_BYTES - 64 * 1024);
                assert!(size <= SHRUNK_BYTES);
                let rows = read_claude(d.path(), tab, 0).unwrap();
                assert_eq!(rows.first(), Some(&Entry::Omitted));
                assert_eq!(rows.iter().filter(|e| matches!(e, Entry::Omitted)).count(), 1);
                assert!(rows.ends_with(&current));
                let mut keys = std::collections::BTreeSet::new();
                for row in &rows {
                    match row {
                        Entry::User { turn_id, item_id: Some(item), .. }
                        | Entry::Agent { turn_id, item_id: Some(item), .. }
                        | Entry::Tool { turn_id, item_id: Some(item), .. } => {
                            assert!(keys.insert((turn_id.as_deref(), item.as_str())), "duplicate after shrink: {item}");
                        }
                        Entry::Omitted | Entry::TurnEnd { .. } => {}
                        _ => panic!("lost a visible identity"),
                    }
                }
                assert!(keys.contains(&(Some(tid.as_str()), first.as_str())));
                assert!(keys.contains(&(Some(tid.as_str()), "claude-text-0")));
                assert!(keys.contains(&(None, extra.as_str())));
                assert!(keys.iter().filter(|(_, item)| *item == "claude-text-0").count() > 1);
            }
            before = size;
        }
        assert!(shrinks >= 2);
    }

    #[test]
    fn claude_prefix_survives_repeated_shrinks_without_guessing_from_identical_bodies() {
        let agent_row = |turn: &str| Entry::Agent {
            text: "same".into(), cut: false, turn_id: Some(turn.into()), item_id: Some("claude-text-0".into()),
        };
        let old = [user("legacy"), end(), agent_row("older"), end(), agent_row("last"), end()];
        let saved = ClaudePrefix::at_open(&old).unwrap();
        assert_eq!(saved.retained(&old), &old);
        let trimmed = [Entry::Omitted, agent_row("last"), end(), agent_row("live"), end()];
        assert_eq!(saved.retained(&trimmed), &trimmed[..3]);
        let again = [Entry::Omitted, agent_row("later"), end()];
        assert_eq!(saved.retained(&again), &again[..1]);
        let legacy = ClaudePrefix::at_open(&[user("first"), end(), user("last"), end()]).unwrap();
        let trimmed = [Entry::Omitted, user("last"), end(), agent_row("live"), end()];
        assert_eq!(legacy.retained(&trimmed), &trimmed[..3]);
        let id = format!("claude-add-{}", Uuid::new_v4());
        let added_last = ClaudePrefix::at_open(&[user("old"), added(&id, false), end()]).unwrap();
        let cancelled = [Entry::Omitted, added(&id, true), end(), agent_row("later"), end()];
        assert_eq!(added_last.retained(&cancelled), &cancelled[..3]);
        assert!(ClaudePrefix::at_open(&[]).is_none());
    }

    #[test]
    fn claude_rows_keep_the_published_ids_and_their_start_order_across_a_late_addition() {
        let d = tempfile::tempdir().unwrap();
        let tab = conversation();
        let mut turn = Turn::default();
        let tid = Uuid::new_v4().to_string();
        let scope = Some(tid.as_str());
        let first = format!("claude-user-{}", Uuid::new_v4());
        let extra = format!("claude-add-{}", Uuid::new_v4());
        let text = "claude-text-0";
        turn.observe_claude_in(&Notice::TurnStarted, scope);
        turn.observe_claude_in(&Notice::MessageStarted { item_id: first.clone(), role: Role::User }, scope);
        turn.observe_claude_in(&posted(&first, "ask"), scope);
        turn.observe_claude_in(&Notice::MessageStarted { item_id: text.into(), role: Role::Assistant }, scope);
        turn.observe_claude_in(&streamed(text, "part"), scope);
        turn.observe_claude_in(&Notice::MessageStarted { item_id: extra.clone(), role: Role::User }, None);
        turn.observe_claude_in(&posted(&extra, "same"), None);
        turn.observe_claude_in(&posted(&extra, "same"), None);
        turn.observe_claude_in(&finished(text, "complete", false), scope);
        for i in 0..30 {
            let mut pending = tool("Read", None);
            pending.status = None;
            turn.observe_claude_in(&Notice::ToolStarted { item_id: format!("claude-tool-{i}"), tool: pending }, scope);
        }
        // The 29th tool finished first in the observed 30-tool turn.
        for i in std::iter::once(28).chain((0..30).filter(|i| *i != 28)) {
            let notice = Notice::ToolCompleted {
                item_id: format!("claude-tool-{i}"), tool: tool("Read", Some(&format!("line-{i}"))),
            };
            turn.observe_claude_in(&notice, scope);
            turn.observe_claude_in(&notice, scope);
        }
        let rows = turn.observe_claude_in(&Notice::TurnCompleted { status: "completed".into() }, scope).unwrap();
        assert_eq!(rows.len(), 34);
        let json = serde_json::to_value(&rows).unwrap();
        assert_eq!(json[0], serde_json::json!({"kind":"user","text":"ask","turnId":tid,"itemId":first}));
        assert_eq!(json[1], serde_json::json!({"kind":"agent","text":"complete","turnId":tid,"itemId":text}));
        assert_eq!(json[2], serde_json::json!({"kind":"user","text":"same","itemId":extra}));
        for i in 0..30usize {
            assert_eq!(json[3+i], serde_json::json!({"kind":"tool","turnId":tid,"itemId":format!("claude-tool-{i}"),
                "line":format!("line-{i}"),"status":"completed"}));
        }
        assert_eq!(rows.last(), Some(&end()));
        append(d.path(), tab, 0, &rows).unwrap();
        assert_eq!(read_claude(d.path(), tab, 0).unwrap(), rows);
        assert_eq!(read(d.path(), tab, 0).unwrap(), rows);
        let cancel = turn.observe_claude_in(&Notice::MessageCancelled { item_id: extra.clone() }, None).unwrap();
        append(d.path(), tab, 0, &cancel).unwrap();
        let mut expected = rows;
        expected[2] = added(&extra, true);
        assert_eq!(read_claude(d.path(), tab, 0).unwrap(), expected);
    }

    #[test]
    fn claude_keeps_the_visible_prefix_on_disconnect_and_reuses_item_numbers_only_in_a_new_turn() {
        let mut turn = Turn::default();
        let id = "claude-text-0";
        let extra = format!("claude-add-{}", Uuid::new_v4());
        for tid in ["turn-a", "turn-b"] {
            let scope = Some(tid);
            turn.observe_claude_in(&Notice::TurnStarted, scope);
            turn.observe_claude_in(&Notice::MessageStarted { item_id: id.into(), role: Role::Assistant }, scope);
            turn.observe_claude_in(&streamed(id, "途中"), scope);
            turn.observe_claude_in(&posted(&extra, "same"), None);
            turn.observe_claude_in(&Notice::MessageCancelled { item_id: extra.clone() }, None);
            turn.observe_claude_in(&streamed(id, "の本文"), scope);
            let rows = turn.observe_claude_in(&Notice::TurnCompleted { status: "unknown".into() }, scope).unwrap();
            assert_eq!(rows, [
                Entry::Agent { text: "途中の本文".into(), cut: false, turn_id: Some(tid.into()), item_id: Some(id.into()) },
                added(&extra, true), Entry::TurnEnd { status: "unknown".into() },
            ]);
        }
        turn.observe_claude_in(&streamed(id, &"字".repeat(MAX_STREAMED_BYTES)), Some("third"));
        let rows = turn.observe_claude_in(&Notice::TurnStarted, Some("fourth")).unwrap();
        assert!(matches!(&rows[0], Entry::Agent { text, cut: true, .. } if text.len() == MAX_STREAMED_BYTES / 3 * 3));
        assert_eq!(rows.last(), Some(&Entry::TurnEnd { status: "unknown".into() }));
        assert_eq!(turn_end(&mut turn), [end()]);
    }

    #[test]
    fn old_rows_stay_unchanged_and_other_ports_cannot_acquire_claude_row_ids() {
        let mut turn = Turn::default();
        let who = format!("claude-user-{}", Uuid::new_v4());
        let scope = Some("other");
        turn.observe_in(&posted(&who, "first"), scope);
        turn.observe_in(&finished("claude-text-1", "reply", false), scope);
        turn.observe_in(&Notice::ToolCompleted { item_id: "claude-tool-0".into(), tool: tool("Read", None) }, scope);
        let rows = turn_end(&mut turn);
        let legacy = serde_json::json!([{"kind":"user","text":"first"},{"kind":"agent","text":"reply"},
            {"kind":"tool","line":"Read","status":"completed"},{"kind":"turnEnd","status":"completed"}]);
        assert_eq!(serde_json::to_value(&rows).unwrap(), legacy);
        assert_eq!(serde_json::from_value::<Vec<Entry>>(legacy).unwrap(), rows);
        for (name, scope) in [("claude-text-01", Some("t")), ("claude-text-1", None),
            ("claude-tool-0", Some("t")), ("claude-text-1", Some("bad\nid"))] {
            turn.observe_claude_in(&finished(name, "body", false), scope);
            assert_eq!(turn_end(&mut turn), [agent("body"), end()]);
        }
    }

    #[test]
    fn claude_skips_bad_lines_without_committing_a_torn_tail_or_losing_cancellations() {
        let d = tempfile::tempdir().unwrap();
        let tab = conversation();
        let extra = format!("claude-add-{}", Uuid::new_v4());
        let path = d.path().join(file_name(tab, 0));
        append(d.path(), tab, 0, &[user("before"), end()]).unwrap();
        let mut f = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "{}", serde_json::to_string(&added(&extra, false)).unwrap()).unwrap();
        f.write_all(b"\n\0\0\n{\"kind\":\"agent\",\"text\":\n\xff\n").unwrap();
        writeln!(f, "{}", serde_json::to_string(&agent("after")).unwrap()).unwrap();
        writeln!(f, "{}", serde_json::to_string(&end()).unwrap()).unwrap();
        f.write_all(b"{\"kind\":\"agent\",\"text\":\"unfinished\"}\n{\"kind\":").unwrap();
        drop(f);
        let original = fs::read(&path).unwrap();
        assert_eq!(read(d.path(), tab, 0).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(read_claude(d.path(), tab, 0).unwrap(),
            [user("before"), end(), added(&extra, false), agent("after"), end()]);
        assert_eq!(fs::read(&path).unwrap(), original);
        append(d.path(), tab, 0, &[Entry::Cancel { item_id: extra.clone() }]).unwrap();
        append(d.path(), tab, 0, &[user("next"), end()]).unwrap();
        assert_eq!(read_claude(d.path(), tab, 0).unwrap(),
            [user("before"), end(), added(&extra, true), agent("after"), end(), user("next"), end()]);
    }

    #[test]
    fn mark_sent_never_resets_an_existing_copy_or_treats_an_unreadable_copy_as_new() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("copies");
        let tab = conversation();
        let path = dir.join(file_name(tab, 0));
        assert!(no_record(&dir, tab));
        mark_sent(&dir, tab).unwrap();
        assert!(!no_record(&dir, tab));
        assert_eq!(fs::metadata(&path).unwrap().len(), 0);
        assert!(read_claude(&dir, tab, 0).unwrap().is_empty());
        assert!(no_record(&dir, conversation()));
        let writer = Writer::new(dir.clone());
        writer.append(tab, 0, vec![user("saved"), end()]);
        writer.wait_for_rows().unwrap();
        let before = fs::read(&path).unwrap();
        mark_sent(&dir, tab).unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
        for broken in ["\n", "\0\0\n", "{", "broken\n{\"kind\":\"turnEnd\",\"status\":\"completed\"}\n"] {
            fs::write(&path, broken).unwrap();
            mark_sent(&dir, tab).unwrap();
            assert_eq!(fs::read(&path).unwrap(), broken.as_bytes());
            assert!(!no_record(&dir, tab));
            assert_eq!(read_claude(&dir, tab, 0).unwrap_err().kind(), io::ErrorKind::InvalidData);
        }
        let linked = conversation();
        fs::hard_link(&path, dir.join(file_name(linked, 0))).unwrap();
        assert!(!no_record(&dir, linked));
        assert_eq!(mark_sent(&dir, linked).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(read_claude(&dir, linked, 0).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn claude_inline_cancellation_matches_only_the_queued_user_message() {
        let dir = tempfile::tempdir().unwrap();
        let tab = conversation();
        let first = format!("claude-add-{}", Uuid::new_v4());
        let second = format!("claude-add-{}", Uuid::new_v4());
        let mut turn = Turn::default();
        turn.observe_in(&Notice::TurnStarted, Some("current"));
        turn.observe_in(&posted(&first, "same"), Some("current"));
        turn.observe(&posted(&Uuid::new_v4().to_string(), "same"));
        turn.observe(&posted("claude-add-invalid", "same"));
        turn.observe(&finished(&first, "same", false));
        turn.observe(&posted(&first, "same"));
        turn.observe(&posted(&second, "same"));
        let cancel = Notice::MessageCancelled { item_id: second.clone() };
        assert_eq!(turn.observe_in(&Notice::MessageCancelled { item_id: first.clone() }, Some("current")), None);
        assert_eq!(turn.observe(&Notice::MessageCancelled { item_id: "bad".into() }), None);
        assert_eq!(turn.observe(&cancel), None);
        assert_eq!(turn.observe(&cancel), None);
        turn.observe(&posted(&second, "same"));
        let rows = turn_end(&mut turn);
        assert_eq!(rows, [user("same"), user("same"), user("same"), agent("same"),
            added(&first, false), added(&second, true), end()]);
        append(dir.path(), tab, 0, &rows).unwrap();
        assert_eq!(read(dir.path(), tab, 0).unwrap(), rows);
        let json = serde_json::to_value(&rows).unwrap();
        assert_eq!(json[0], serde_json::json!({"kind":"user","text":"same"}));
        assert_eq!(json[4], serde_json::json!({"kind":"user","text":"same","itemId":first}));
        assert_eq!(json[5], serde_json::json!({"kind":"user","text":"same","itemId":second,"cancelled":true}));
        // A non-addition with an unrelated id never acquires the cancellation label.
        let legacy = Entry::User { text: "other".into(), item_id: Some("ordinary".into()), cut: false, cancelled: true, turn_id: None };
        append(dir.path(), tab, 1, &[legacy, end()]).unwrap();
        assert_eq!(read(dir.path(), tab, 1).unwrap(), [user("other"), end()]);
    }

    #[test]
    fn claude_late_cancel_is_append_only_and_suppressed_on_replay_or_a_different_link() {
        let dir = tempfile::tempdir().unwrap();
        let tab = conversation();
        let path = dir.path().join(file_name(tab, 0));
        let writer = Writer::new(dir.path().to_path_buf());
        let first = format!("claude-add-{}", Uuid::new_v4());
        let second = format!("claude-add-{}", Uuid::new_v4());
        let mut turn = Turn::default();
        turn.observe(&posted(&first, "same"));
        turn.observe(&posted(&second, "same"));
        let interrupted = Entry::TurnEnd { status: "interrupted".into() };
        writer.append(tab, 0, turn.observe(&Notice::TurnCompleted { status: "interrupted".into() }).unwrap());
        writer.flush();
        let before = fs::read(&path).unwrap();
        turn.observe_in(&Notice::TurnStarted, Some("other"));
        turn.observe_in(&posted("normal", "next"), Some("other"));
        let mark = turn.observe(&Notice::MessageCancelled { item_id: first.clone() }).unwrap();
        writer.append(tab, 1, mark.clone());
        writer.append(tab, 0, mark.clone());
        writer.append(tab, 0, mark);
        writer.append(tab, 0, turn.observe(&Notice::MessageCancelled {
            item_id: format!("claude-add-{}", Uuid::new_v4()),
        }).unwrap());
        writer.flush();
        assert!(!dir.path().join(file_name(tab, 1)).exists());
        let after = fs::read(&path).unwrap();
        assert!(after.starts_with(&before));
        let note = &after[before.len()..];
        assert_eq!(note.iter().filter(|byte| **byte == b'\n').count(), 1);
        // Old readers see only a short, known boundary. New readers attach the
        // mark to the correct user text, without another body or turn end.
        assert_eq!(serde_json::from_slice::<Entry>(note).unwrap(), interrupted);
        assert_eq!(read(dir.path(), tab, 0).unwrap(), [added(&first, true), added(&second, false), interrupted.clone()]);
        writer.append(tab, 0, turn_end(&mut turn));
        writer.flush();
        assert_eq!(read(dir.path(), tab, 0).unwrap(),
            [added(&first, true), added(&second, false), interrupted, user("next"), end()]);
    }

    #[test]
    fn claude_recovery_keeps_adjacent_confirmations_but_never_seals_a_partial_turn() {
        let dir = tempfile::tempdir().unwrap();
        let tab = conversation();
        let path = dir.path().join(file_name(tab, 0));
        let first = format!("claude-add-{}", Uuid::new_v4());
        let second = format!("claude-add-{}", Uuid::new_v4());
        let third = format!("claude-add-{}", Uuid::new_v4());
        append(dir.path(), tab, 0, &[added(&first, false), added(&second, false), added(&third, false), end()]).unwrap();
        for item in [&first, &second] {
            append(dir.path(), tab, 0, &[Entry::Cancel { item_id: item.clone() }]).unwrap();
        }
        let complete = fs::read(&path).unwrap();
        let mut tail = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(tail, "{}", serde_json::to_string(&user("unfinished")).unwrap()).unwrap();
        let marker = serde_json::json!({"kind":"turnEnd","status":"interrupted","cancelledItemId":third});
        writeln!(tail, "{marker}").unwrap();
        tail.write_all(br#"{"kind":"turnEnd","cancelledItemId":"#).unwrap();
        drop(tail);
        let mut expected = vec![added(&first, true), added(&second, true), added(&third, false), end()];
        assert_eq!(read(dir.path(), tab, 0).unwrap(), expected);
        append(dir.path(), tab, 0, &[user("next"), end()]).unwrap();
        assert!(fs::read(&path).unwrap().starts_with(&complete));
        expected.extend([user("next"), end()]);
        assert_eq!(read(dir.path(), tab, 0).unwrap(), expected);
    }

    #[test]
    fn claude_late_cancellation_cannot_recreate_a_removed_transcript_or_evicted_text() {
        let dir = tempfile::tempdir().unwrap();
        let tab = conversation();
        let path = dir.path().join(file_name(tab, 0));
        let item = format!("claude-add-{}", Uuid::new_v4());
        let note = Entry::Cancel { item_id: item.clone() };
        append(dir.path(), tab, 0, std::slice::from_ref(&note)).unwrap();
        assert!(!path.exists());
        let mut turn = Turn::default();
        turn.observe(&posted(&item, &"x".repeat(MAX_TEXT_BYTES + 1)));
        append(dir.path(), tab, 0, &turn_end(&mut turn)).unwrap();
        append(dir.path(), tab, 0, std::slice::from_ref(&note)).unwrap();
        let rows = read(dir.path(), tab, 0).unwrap();
        assert!(matches!(&rows[0], Entry::User { text, cut: true, cancelled: true, .. } if text.len() == MAX_TEXT_BYTES));
        let bytes = fs::read(&path).unwrap();
        let end_at = bytes.iter().position(|byte| *byte == b'\n').unwrap() + 1;
        shrink(dir.path(), &path, &bytes[end_at..]).unwrap();
        assert_eq!(read(dir.path(), tab, 0).unwrap(), [Entry::Omitted, end()]);
        let shrunk = fs::read(&path).unwrap();
        append(dir.path(), tab, 0, &[note]).unwrap();
        assert_eq!(fs::read(&path).unwrap(), shrunk);
    }

    #[test]
    fn c3f1_r2_04_a_completion_without_its_full_text_is_kept_as_it_streamed() {
        // F1A2-04: the full text, when there is one, is what is kept; an empty one on purpose is empty;
        // one that came without a text is what the deltas added up to.
        let mut turn = Turn::default();
        turn.observe(&streamed("a1", "短"));
        turn.observe(&streamed("a1", "い"));
        turn.observe(&finished("a1", "", false));
        turn.observe(&streamed("a2", "訂正される本文"));
        turn.observe(&finished("a2", "", true));
        turn.observe(&streamed("a3", "途中"));
        turn.observe(&finished("a3", "全文", false));
        assert_eq!(turn_end(&mut turn), [agent("短い"), agent(""), agent("全文"), end()]);
    }

    #[test]
    fn c3f1_r2_04_streamed_text_is_kept_within_the_journal_s_limits_and_forgotten_with_its_turn() {
        // The limits are the journal's: 8 KiB of an item, 32 items at once.
        let mut turn = Turn::default();
        turn.observe(&streamed("long", &"あ".repeat(4_000)));
        turn.observe(&finished("long", "", false));
        for index in 0..33 {
            turn.observe(&streamed(&format!("i{index}"), "x"));
        }
        for index in 0..33 {
            turn.observe(&finished(&format!("i{index}"), "", false));
        }
        let entries = turn_end(&mut turn);
        assert_eq!(entries[0], Entry::Agent { text: "あ".repeat(2_730), cut: true, turn_id: None, item_id: None }, "8 KiB, cut inside no character");
        assert_eq!(entries[1..33].iter().filter(|entry| **entry == agent("x")).count(), 32, "32 items are kept");
        assert_eq!(entries[33], Entry::Agent { text: String::new(), cut: true, turn_id: None, item_id: None }, "the 33rd was not kept, and says so (F1A3-07)");
        // What was streamed in one turn is not what another turn's completion without a text gets.
        turn.observe(&streamed("a1", "前のターン"));
        turn_end(&mut turn);
        turn.observe(&finished("a1", "", false));
        assert_eq!(turn_end(&mut turn), [agent(""), end()]);
    }

    #[test]
    fn c3f1_r3_06_a_start_of_the_same_turn_keeps_the_text_the_turn_has_gathered() {
        // F1A3-06: the text of a turn goes out before the turn's own start. The start does not empty what the
        // turn has gathered; the start of another turn does.
        let mut turn = Turn::default();
        turn.observe_in(&streamed("a1", "本文"), Some("t1"));
        assert_eq!(turn.observe_in(&Notice::TurnStarted, Some("t1")), None);
        turn.observe_in(&finished("a1", "", false), Some("t1"));
        assert_eq!(turn.observe_in(&Notice::TurnCompleted { status: "completed".into() }, Some("t1")), Some(vec![agent("本文"), end()]));
        turn.observe_in(&streamed("b1", "前のターン"), Some("t2"));
        assert_eq!(turn.observe_in(&Notice::TurnStarted, Some("t3")), None);
        turn.observe_in(&finished("b1", "", false), Some("t3"));
        assert_eq!(turn.observe_in(&Notice::TurnCompleted { status: "completed".into() }, Some("t3")), Some(vec![agent(""), end()]));
    }

    #[test]
    fn c3f1_r3_06_a_message_finished_before_its_turn_s_start_is_not_cut_off_from_the_turn() {
        // F1A3-06: a finished message of the turn goes out before the turn's start; the start does not end the
        // turn there as unknown.
        let mut turn = Turn::default();
        turn.observe_in(&finished("a1", "全文", false), Some("t1"));
        assert_eq!(turn.observe_in(&Notice::TurnStarted, Some("t1")), None);
        assert_eq!(turn.observe_in(&Notice::TurnCompleted { status: "completed".into() }, Some("t1")), Some(vec![agent("全文"), end()]));
    }

    #[test]
    fn c3f1_r3_07_text_dropped_for_the_limit_of_items_is_marked_cut() {
        // F1A3-07: the 33rd item's deltas are not kept; its completion without a full text is marked cut.
        let mut turn = Turn::default();
        for index in 0..33 {
            turn.observe(&streamed(&format!("i{index}"), "x"));
        }
        for index in 0..33 {
            turn.observe(&finished(&format!("i{index}"), "", false));
        }
        let entries = turn_end(&mut turn);
        assert_eq!(entries[..32], vec![agent("x"); 32][..]);
        assert_eq!(entries[32], Entry::Agent { text: String::new(), cut: true, turn_id: None, item_id: None }, "the 33rd was dropped, and says so");
    }

    #[test]
    fn c3f1_r3_07_text_that_comes_for_a_dropped_item_after_a_place_is_free_is_marked_cut() {
        // F1A3-07: the 33rd item was dropped; a place is free later and the item streams again. Only its tail is
        // kept, so its row says it is cut.
        let mut turn = Turn::default();
        for index in 0..33 {
            turn.observe(&streamed(&format!("i{index}"), "x"));
        }
        turn.observe(&finished("i0", "", false));
        turn.observe(&streamed("i32", "続き"));
        turn.observe(&finished("i32", "", false));
        let entries = turn_end(&mut turn);
        assert_eq!(entries[0], agent("x"));
        assert_eq!(entries[1], Entry::Agent { text: "続き".into(), cut: true, turn_id: None, item_id: None });
    }

    #[test]
    fn c3g_a_turn_is_appended_as_one_json_line_per_entry_and_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("transcripts");
        let id = conversation();
        append(&folder, id, 0, &[user("サンプル企画の表を作って"), agent("作りました"), end()]).unwrap();
        append(&folder, id, 0, &[user("次"), end()]).unwrap();
        let text = fs::read_to_string(folder.join(format!("{id}.0.jsonl"))).unwrap();
        assert_eq!(text.lines().count(), 5);
        assert_eq!(text.lines().next().unwrap(), r#"{"kind":"user","text":"サンプル企画の表を作って"}"#);
        assert_eq!(text.lines().nth(2).unwrap(), r#"{"kind":"turnEnd","status":"completed"}"#);
        assert!(text.ends_with('\n'));
        assert_eq!(read(&folder, id, 0).unwrap(), [user("サンプル企画の表を作って"), agent("作りました"), end(), user("次"), end()]);
        // Another link of the chain is another file; a conversation without one reads as empty.
        assert!(read(&folder, id, 1).unwrap().is_empty());
        assert!(read(&folder, conversation(), 0).unwrap().is_empty());
    }

    #[test]
    fn c3g_a_line_a_crash_left_unfinished_is_dropped_and_cut_before_the_next_append() {
        let dir = tempfile::tempdir().unwrap();
        let id = conversation();
        append(dir.path(), id, 0, &[user("一"), end()]).unwrap();
        let path = dir.path().join(file_name(id, 0));
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(br#"{"kind":"agent","te"#).unwrap();
        drop(file);
        assert_eq!(read(dir.path(), id, 0).unwrap(), [user("一"), end()]);
        // A complete entry without its line break is unfinished too.
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(br#"x","text":"y"}"#).unwrap();
        drop(file);
        assert_eq!(read(dir.path(), id, 0).unwrap(), [user("一"), end()]);
        append(dir.path(), id, 0, &[user("二"), end()]).unwrap();
        assert_eq!(read(dir.path(), id, 0).unwrap(), [user("一"), end(), user("二"), end()]);
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 4);
    }

    #[test]
    fn c3g_review_a_turn_a_crash_left_without_its_end_is_dropped_and_cut_before_the_next_append() {
        // Review SB-03: complete lines of a turn whose end was not written, a broken one among them.
        let dir = tempfile::tempdir().unwrap();
        let id = conversation();
        append(dir.path(), id, 0, &[user("一"), end()]).unwrap();
        let path = dir.path().join(file_name(id, 0));
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all("{\"kind\":\"user\",\"text\":\"二\"}\nnot json\n{\"kind\":\"agent\",\"text\":\"途中\"}\n".as_bytes()).unwrap();
        drop(file);
        assert_eq!(read(dir.path(), id, 0).unwrap(), [user("一"), end()]);
        append(dir.path(), id, 0, &[user("三"), end()]).unwrap();
        assert_eq!(read(dir.path(), id, 0).unwrap(), [user("一"), end(), user("三"), end()]);
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 4);
        // A first turn without its end leaves nothing; an "omitted" line counts as an end.
        let other = conversation();
        let second = dir.path().join(file_name(other, 0));
        fs::write(&second, "{\"kind\":\"user\",\"text\":\"x\"}\n").unwrap();
        assert!(read(dir.path(), other, 0).unwrap().is_empty());
        append(dir.path(), other, 0, &[end()]).unwrap();
        assert_eq!(fs::read_to_string(&second).unwrap(), "{\"kind\":\"turnEnd\",\"status\":\"completed\"}\n");
        fs::write(&second, "{\"kind\":\"omitted\"}\n{\"kind\":\"agent\",\"text\":\"x\"}\n").unwrap();
        assert_eq!(read(dir.path(), other, 0).unwrap(), [Entry::Omitted]);
    }

    #[test]
    fn c3g_a_broken_line_before_the_last_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let id = conversation();
        fs::write(dir.path().join(file_name(id, 0)), "{\"kind\":\"turnEnd\",\"status\":\"completed\"}\nnot json\n{\"kind\":\"omitted\"}\n").unwrap();
        assert_eq!(read(dir.path(), id, 0).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn c3g_past_4_mib_the_oldest_lines_go_down_to_2_mib_under_one_omitted_line() {
        let dir = tempfile::tempdir().unwrap();
        let id = conversation();
        let block = "あ".repeat(100 * 1024 / 3);
        let path = dir.path().join(file_name(id, 0));
        let (mut turn, mut before) = (0, 0);
        let size = loop {
            append(dir.path(), id, 0, &[user(&format!("{turn}:{block}")), end()]).unwrap();
            turn += 1;
            let size = fs::metadata(&path).unwrap().len();
            assert!(size <= MAX_FILE_BYTES, "{size}");
            if size < before { break size; }
            before = size;
            assert!(turn < 100, "never shrunk");
        };
        // It was shrunk when an append took it past 4 MiB, not before.
        assert!(before > MAX_FILE_BYTES - 200 * 1024, "{before}");
        assert!(size <= SHRUNK_BYTES && size > SHRUNK_BYTES - 200 * 1024, "{size}");
        let entries = read(dir.path(), id, 0).unwrap();
        assert_eq!(entries[0], Entry::Omitted);
        assert_eq!(entries.iter().filter(|entry| **entry == Entry::Omitted).count(), 1);
        assert_eq!(entries.last(), Some(&end()));
        let Entry::User { text, .. } = &entries[entries.len() - 2] else { panic!("{:?}", entries[entries.len() - 2]) };
        assert!(text.starts_with(&format!("{}:", turn - 1)), "the newest turn is kept");
        // Shrunk again later, it still has one "omitted" line; no temporary file is left behind.
        for more in 0..30 {
            append(dir.path(), id, 0, &[user(&format!("more {more}:{block}")), end()]).unwrap();
        }
        let entries = read(dir.path(), id, 0).unwrap();
        assert_eq!(entries.iter().filter(|entry| **entry == Entry::Omitted).count(), 1);
        assert_eq!(entries[0], Entry::Omitted);
        let names: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|row| row.unwrap().file_name()).collect();
        assert_eq!(names, [std::ffi::OsString::from(file_name(id, 0))]);
    }

    #[test]
    fn c3g_a_message_past_512_kib_is_cut_at_a_character_boundary() {
        let mut turn = Turn::default();
        let long = "字".repeat(MAX_TEXT_BYTES / 3 + 10);
        turn.observe(&Notice::MessageCompleted { item_id: "i".into(), role: Role::Assistant, text: long.clone(), cleared: false });
        let entries = turn.observe(&Notice::TurnCompleted { status: "completed".into() }).unwrap();
        let Entry::Agent { text, cut, .. } = &entries[0] else { panic!("{:?}", entries[0]) };
        assert!(*cut && text.len() <= MAX_TEXT_BYTES && text.len() > MAX_TEXT_BYTES - 3 && long.starts_with(text.as_str()));
        assert!(serde_json::to_string(&entries[0]).unwrap().contains(r#""cut":true"#));
        assert!(!serde_json::to_string(&user("短い")).unwrap().contains("cut"));
    }

    #[test]
    fn c3g_review_the_text_is_bounded_as_written_and_a_shrink_keeps_the_newest_line() {
        // Review SB-01: each character is counted as serde_json writes it.
        for c in (0u32..0x80).filter_map(char::from_u32).chain(['字', 'é', '\u{2028}', '\u{1f600}']) {
            assert_eq!(written_len(c), serde_json::to_string(&c.to_string()).unwrap().len() - 2, "{c:?}");
        }
        let escapes = "\u{1b}".repeat(400 * 1024);
        let (text, cut) = bounded(&escapes);
        assert!(cut);
        assert_eq!(text.len(), MAX_TEXT_BYTES / 6, "each escape takes 6 bytes once written");
        let line = serde_json::to_vec(&Entry::Agent { text, cut, turn_id: None, item_id: None }).unwrap();
        assert!(line.len() < MAX_TEXT_BYTES + 64, "{}", line.len());
        let mixed = format!("{}{}", "\"\\\n".repeat(MAX_TEXT_BYTES / 6), "字".repeat(10));
        let (text, cut) = bounded(&mixed);
        let written = serde_json::to_string(&text).unwrap().len() - 2;
        assert!(cut && written <= MAX_TEXT_BYTES && written + 3 > MAX_TEXT_BYTES && mixed.starts_with(text.as_str()), "{written}");
        assert_eq!(bounded("短い\n"), ("短い\n".to_owned(), false));
        // A shrink keeps the newest line even when it alone does not fit.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(file_name(conversation(), 0));
        let newest = serde_json::to_vec(&agent(&"x".repeat(SHRUNK_BYTES as usize))).unwrap();
        let mut text = serde_json::to_vec(&user("古い")).unwrap();
        text.push(b'\n');
        text.extend_from_slice(&newest);
        text.push(b'\n');
        fs::write(&path, &text).unwrap();
        shrink(dir.path(), &path, &text).unwrap();
        let mut expected = serde_json::to_vec(&Entry::Omitted).unwrap();
        expected.push(b'\n');
        expected.extend_from_slice(&newest);
        expected.push(b'\n');
        assert!(fs::read(&path).unwrap() == expected, "the newest line is kept under the omitted line");
    }

    #[test]
    fn c3g_review_a_second_name_of_another_file_is_neither_written_nor_read() {
        // Review SB-02: what was opened is checked on its handle, its count of names included.
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside.txt");
        fs::write(&outside, "{\"kind\":\"omitted\"}\n").unwrap();
        let folder = dir.path().join("transcripts");
        fs::create_dir(&folder).unwrap();
        let id = conversation();
        fs::hard_link(&outside, folder.join(file_name(id, 0))).unwrap();
        assert_eq!(append(&folder, id, 0, &[end()]).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(read(&folder, id, 0).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(fs::read_to_string(&outside).unwrap(), "{\"kind\":\"omitted\"}\n");
    }

    #[test]
    fn c3g_a_turn_keeps_the_messages_one_line_per_tool_and_its_end() {
        let mut turn = Turn::default();
        let ignored = [
            Notice::TurnStarted,
            Notice::MessageStarted { item_id: "u".into(), role: Role::User },
            Notice::MessageDelta { item_id: "a".into(), text: "途中".into() },
            Notice::ToolStarted { item_id: "t".into(), tool: tool("commandExecution", Some("cargo test")) },
            Notice::CommandOutput { item_id: "t".into(), text: "running".into() },
        ];
        for notice in &ignored {
            assert_eq!(turn.observe(notice), None);
        }
        assert_eq!(turn.observe(&Notice::MessageCompleted { item_id: "u".into(), role: Role::User, text: "テスト".into(), cleared: false }), None);
        turn.observe(&Notice::ToolCompleted { item_id: "t".into(), tool: tool("commandExecution", Some("\n  cargo test --lib\nsecond line")) });
        turn.observe(&Notice::ToolCompleted { item_id: "w".into(), tool: tool("webSearch", None) });
        let long = format!("echo {}", "x".repeat(400));
        turn.observe(&Notice::ToolCompleted { item_id: "l".into(), tool: tool("commandExecution", Some(&long)) });
        turn.observe(&Notice::MessageCompleted { item_id: "a".into(), role: Role::Assistant, text: "通りました".into(), cleared: false });
        let entries = turn.observe(&Notice::TurnCompleted { status: "interrupted".into() }).unwrap();
        assert_eq!(entries, [
            user("テスト"),
            Entry::Tool { line: "cargo test --lib".into(), status: Some("completed".into()), turn_id: None, item_id: None },
            Entry::Tool { line: "webSearch".into(), status: Some("completed".into()), turn_id: None, item_id: None },
            Entry::Tool { line: long.chars().take(MAX_TOOL_CHARS).collect(), status: Some("completed".into()), turn_id: None, item_id: None },
            agent("通りました"),
            Entry::TurnEnd { status: "interrupted".into() },
        ]);
        // The next turn starts empty; one that ends with nothing said still has its end.
        assert_eq!(turn.observe(&Notice::TurnCompleted { status: "failed".into() }), Some(vec![Entry::TurnEnd { status: "failed".into() }]));
    }

    #[test]
    fn c3g_a_turn_that_never_ended_is_kept_as_unknown_when_the_next_starts() {
        let mut turn = Turn::default();
        assert_eq!(turn.observe(&Notice::TurnStarted), None);
        turn.observe(&Notice::MessageCompleted { item_id: "u".into(), role: Role::User, text: "一".into(), cleared: false });
        assert_eq!(turn.observe(&Notice::TurnStarted), Some(vec![user("一"), Entry::TurnEnd { status: "unknown".into() }]));
        assert_eq!(turn.observe(&Notice::TurnCompleted { status: "completed".into() }), Some(vec![end()]));
    }

    #[test]
    fn c3g_only_the_conversation_s_files_of_the_two_shapes_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let (id, other) = (conversation(), conversation());
        let kept = [
            format!("{other}.0.jsonl"), format!("{id}.x.jsonl"), format!("{id}.01.jsonl"), format!("{id}.0.jsonl.bak"),
            format!("{id}.handoff.txt.tmp"), format!("{}.0.jsonl", id.simple()), ".transcript-abc".to_owned(),
        ];
        for name in kept.iter().chain([format!("{id}.0.jsonl"), format!("{id}.12.jsonl"), format!("{id}.handoff.txt")].iter()) {
            fs::write(dir.path().join(name), "x\n").unwrap();
        }
        fs::create_dir(dir.path().join(format!("{id}.3.jsonl"))).unwrap();
        assert_eq!(remove_conversation(dir.path(), id).unwrap(), 3);
        let mut left: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|row| row.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let mut expected: Vec<_> = kept.iter().cloned().chain([format!("{id}.3.jsonl")]).collect();
        expected.sort();
        assert_eq!(left, expected);
        assert_eq!(remove_conversation(&dir.path().join("absent"), id).unwrap(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn c3g_a_link_with_a_transcript_s_name_is_neither_followed_nor_removed() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("kept.txt");
        fs::write(&target, "outside\n").unwrap();
        let id = conversation();
        std::os::unix::fs::symlink(&target, dir.path().join(file_name(id, 0))).unwrap();
        assert_eq!(remove_conversation(dir.path(), id).unwrap(), 0);
        assert!(append(dir.path(), id, 0, &[end()]).is_err());
        assert!(read(dir.path(), id, 0).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "outside\n");
        // A linked folder is not written into either.
        let linked = tempfile::tempdir().unwrap();
        let folder = linked.path().join("transcripts");
        std::os::unix::fs::symlink(outside.path(), &folder).unwrap();
        assert!(append(&folder, id, 0, &[end()]).is_err());
        assert!(!outside.path().join(file_name(id, 0)).exists());
        // Nor are the files behind a linked folder removed.
        fs::write(outside.path().join(file_name(id, 1)), "outside\n").unwrap();
        assert_eq!(remove_conversation(&folder, id).unwrap(), 0);
        assert_eq!(sweep(&folder, |_| false).unwrap(), 0);
        assert!(outside.path().join(file_name(id, 1)).exists());
        // A link named like a shrink's temporary file is not removed either (review SB-04, SB2-05).
        let link = dir.path().join(".transcript-AbCd0123EfGh4567.shrink");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(sweep(dir.path(), |_| true).unwrap(), 0);
        assert!(link.exists() && target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn c3g_review_r2_a_linked_folder_is_not_read_even_when_its_file_is_plain() {
        // Review SB2-02: the folder is a link, and behind it the conversation's file is a plain file with
        // one name. The read refuses the folder instead of reading the file.
        let outside = tempfile::tempdir().unwrap();
        let id = conversation();
        let line = serde_json::to_string(&end()).unwrap();
        fs::write(outside.path().join(file_name(id, 0)), format!("{line}\n")).unwrap();
        let linked = tempfile::tempdir().unwrap();
        let folder = linked.path().join("transcripts");
        std::os::unix::fs::symlink(outside.path(), &folder).unwrap();
        assert_eq!(read(&folder, id, 0).err().map(|error| error.kind()), Some(io::ErrorKind::InvalidData));
        // A plain folder reads as before; an absent one reads as empty.
        assert_eq!(read(outside.path(), id, 0).unwrap(), [end()]);
        assert!(read(&linked.path().join("absent"), id, 0).unwrap().is_empty());
    }

    #[test]
    fn c3g_review_r2_a_turn_s_end_keeps_a_known_word_and_a_tool_s_status_is_bounded() {
        // Review SB2-01: a 3 MiB status would be the newest line, which a shrink keeps whole.
        let long = "x".repeat(3 * 1024 * 1024);
        let mut turn = Turn::default();
        let mut huge = tool("commandExecution", Some("cargo test"));
        huge.status = Some(long.clone());
        turn.observe(&Notice::ToolCompleted { item_id: "t".into(), tool: huge });
        let entries = turn.observe(&Notice::TurnCompleted { status: long.clone() }).unwrap();
        assert_eq!(entries, [
            Entry::Tool { line: "cargo test".into(), status: Some("x".repeat(MAX_TOOL_CHARS)), turn_id: None, item_id: None },
            Entry::TurnEnd { status: "unknown".into() },
        ]);
        for status in ["completed", "interrupted", "failed"] {
            assert_eq!(turn.observe(&Notice::TurnCompleted { status: status.into() }),
                Some(vec![Entry::TurnEnd { status: status.into() }]));
        }
        // Past 4 MiB, the shrink keeps the newest turn under 2 MiB.
        let dir = tempfile::tempdir().unwrap();
        let id = conversation();
        let text = "y".repeat(MAX_TEXT_BYTES - 64);
        // Each turn is about 512 KiB: the file passes 4 MiB once or more, and each shrink keeps 2 MiB at most.
        let (mut shrinks, mut before) = (0, 0u64);
        for _ in 0..9 {
            let mut turn = Turn::default();
            turn.observe(&Notice::MessageCompleted { item_id: "a".into(), role: Role::Assistant, text: text.clone(), cleared: false });
            let entries = turn.observe(&Notice::TurnCompleted { status: long.clone() }).unwrap();
            append(dir.path(), id, 0, &entries).unwrap();
            let size = fs::metadata(dir.path().join(file_name(id, 0))).unwrap().len();
            if size < before {
                shrinks += 1;
                assert!(size <= SHRUNK_BYTES, "{size}");
            }
            before = size;
        }
        assert!(shrinks >= 1);
        assert!(read(dir.path(), id, 0).unwrap().last() == Some(&Entry::TurnEnd { status: "unknown".into() }));
    }

    /// A reader that counts the bytes read through it.
    struct Counting<R> {
        inner: R,
        read: u64,
    }

    impl<R: Read> Read for Counting<R> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let read = self.inner.read(buffer)?;
            self.read += read as u64;
            Ok(read)
        }
    }

    impl<R: Seek> Seek for Counting<R> {
        fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
            self.inner.seek(to)
        }
    }

    #[test]
    fn c3g_review_r2_recovery_reads_the_unfinished_tail_once() {
        // Review SB2-03: an unfinished turn of many short lines after a finished one. The recovery reads
        // about the tail once, not 64 KiB per line, and finds where the finished turn ends.
        let mut bytes = Vec::new();
        for entry in [user("一"), end()] {
            serde_json::to_writer(&mut bytes, &entry).unwrap();
            bytes.push(b'\n');
        }
        let finished = bytes.len() as u64;
        let line = serde_json::to_vec(&Entry::Tool { line: "cargo test".into(), status: Some("completed".into()), turn_id: None, item_id: None }).unwrap();
        for _ in 0..5_000 {
            bytes.extend_from_slice(&line);
            bytes.push(b'\n');
        }
        bytes.extend_from_slice(b"{\"kind\":\"agent\",\"te");
        let length = bytes.len() as u64;
        let mut file = Counting { inner: io::Cursor::new(bytes), read: 0 };
        assert_eq!(finished_length(&mut file, length).unwrap(), finished);
        let tail = length - finished;
        assert!(file.read <= 2 * tail + 2 * 64 * 1024, "read {} for a tail of {tail}", file.read);
        // A line longer than any turn's end, across blocks, is passed; the end before it is found.
        let mut bytes = Vec::new();
        for entry in [user("一"), end(), agent(&"z".repeat(200 * 1024))] {
            serde_json::to_writer(&mut bytes, &entry).unwrap();
            bytes.push(b'\n');
        }
        let length = bytes.len() as u64;
        let mut file = Counting { inner: io::Cursor::new(bytes.clone()), read: 0 };
        let first_two = bytes.len() as u64 - (serde_json::to_vec(&agent(&"z".repeat(200 * 1024))).unwrap().len() as u64 + 1);
        assert_eq!(finished_length(&mut file, length).unwrap(), first_two);
        // The first line of the file is a turn's end: found at offset 0's line.
        let mut bytes = serde_json::to_vec(&end()).unwrap();
        bytes.push(b'\n');
        let first = bytes.len() as u64;
        bytes.extend_from_slice(&line);
        bytes.push(b'\n');
        let length = bytes.len() as u64;
        assert_eq!(finished_length(&mut io::Cursor::new(bytes), length).unwrap(), first);
        // No turn's end at all.
        let mut bytes = line.clone();
        bytes.push(b'\n');
        let length = bytes.len() as u64;
        assert_eq!(finished_length(&mut io::Cursor::new(bytes), length).unwrap(), 0);
    }

    #[test]
    fn c3g_the_sweep_removes_the_files_of_conversations_the_ledger_does_not_hold() {
        let dir = tempfile::tempdir().unwrap();
        let (held, dropped) = (conversation(), conversation());
        // Review SB-04: a shrink's temporary file a crash left goes too; a folder of that name stays.
        // Review SB2-05: only the shape a shrink gives its file; another name with the prefix stays.
        let leftover = ".transcript-AbCd0123EfGh4567.shrink";
        assert!(shrink_temp(leftover));
        for name in [format!("{held}.0.jsonl"), format!("{held}.handoff.txt"), format!("{dropped}.0.jsonl"),
                     format!("{dropped}.1.jsonl"), format!("{dropped}.handoff.txt"), "notes.txt".to_owned(),
                     leftover.to_owned(), ".transcript-abc".to_owned(), ".transcript-notes.txt".to_owned(),
                     ".transcript-AbCd0123EfGh456.shrink".to_owned(), ".transcript-AbCd0123EfGh4567.shrink.txt".to_owned(),
                     ".transcript-AbCd0123-fGh4567.shrink".to_owned()] {
            fs::write(dir.path().join(name), "x\n").unwrap();
        }
        fs::create_dir(dir.path().join(".transcript-folder")).unwrap();
        fs::create_dir(dir.path().join(".transcript-ZZZZ0123EfGh4567.shrink")).unwrap();
        assert_eq!(sweep(dir.path(), |id| id == held).unwrap(), 4);
        let mut left: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|row| row.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let mut expected = vec![format!("{held}.0.jsonl"), format!("{held}.handoff.txt"), "notes.txt".to_owned(),
            ".transcript-folder".to_owned(), ".transcript-abc".to_owned(), ".transcript-notes.txt".to_owned(),
            ".transcript-AbCd0123EfGh456.shrink".to_owned(), ".transcript-AbCd0123EfGh4567.shrink.txt".to_owned(),
            ".transcript-AbCd0123-fGh4567.shrink".to_owned(), ".transcript-ZZZZ0123EfGh4567.shrink".to_owned()];
        expected.sort();
        assert_eq!(left, expected);
    }

    #[test]
    fn c3g_the_writer_appends_and_removes_in_the_order_asked() {
        let dir = tempfile::tempdir().unwrap();
        let writer = Writer::new(dir.path().join("transcripts"));
        let (id, other) = (conversation(), conversation());
        writer.append(id, 0, vec![user("一"), end()]);
        writer.append(other, 0, vec![user("別"), end()]);
        writer.append(id, 0, vec![user("二"), end()]);
        writer.remove(vec![id]);
        writer.append(id, 1, vec![user("後"), end()]);
        writer.flush();
        assert!(!writer.directory().join(file_name(id, 0)).exists());
        assert_eq!(read(writer.directory(), id, 1).unwrap(), [user("後"), end()]);
        assert_eq!(read(writer.directory(), other, 0).unwrap(), [user("別"), end()]);
        // A clone writes on the same thread, after what was asked before.
        let clone = writer.clone();
        writer.append(other, 0, vec![user("三"), end()]);
        clone.remove(vec![other]);
        clone.flush();
        assert!(!writer.directory().join(file_name(other, 0)).exists());
    }

    #[test]
    fn c3g_a_file_name_owner_round_trips() {
        let id = conversation();
        assert_eq!(owner(&file_name(id, 0)), Some(id));
        assert_eq!(owner(&file_name(id, 31)), Some(id));
        assert_eq!(owner(&format!("{id}.handoff.txt")), Some(id));
        assert_eq!(owner(&format!("{id}.-1.jsonl")), None);
        assert_eq!(owner(&format!("{id}.4294967296.jsonl")), None);
        assert_eq!(owner(&format!("{id}..jsonl")), None);
        assert_eq!(owner(&format!("{id}.+1.jsonl")), None);
        // Only the lower-case hyphenated form (a case-insensitive folder would hold both as one).
        assert_eq!(owner(&format!("{}.0.jsonl", id.hyphenated().to_string().to_uppercase())), None);
        assert_eq!(owner("handoff.txt"), None);
    }
}
