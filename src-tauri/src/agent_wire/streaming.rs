//! The pace of a conversation's streamed text (DESIGN-C3 §8.1 and §3.3 C3D-030; C3f1 step 1).
//!
//! Ported from T3 Code (https://github.com/pingdotgg/t3code, commit 8a7035ff):
//! `apps/server/src/orchestration-v2/assistantStreaming.ts` (the paragraph filter: `Scan`, `Filter`) and
//! the batching of `apps/server/src/orchestration-v2/Adapters/ProviderTextDeltaCoalescer.ts` (`Shaper`).
//! The scanning rules, the times and the tests follow the original. Its regular expressions are written
//! out by hand (mycmux has no regex dependency); each function names the expression it stands for.
//! What mycmux adds: the shaper works on deltas rather than whole snapshots, text held back is let out
//! before any notice that is not text (C3D-030), and the 50 ms batch and the filter share one timer.
//!
//! MIT License
//!
//! Copyright (c) 2026 T3 Tools Inc.
//!
//! Permission is hereby granted, free of charge, to any person obtaining a copy
//! of this software and associated documentation files (the "Software"), to deal
//! in the Software without restriction, including without limitation the rights
//! to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//! copies of the Software, and to permit persons to whom the Software is
//! furnished to do so, subject to the following conditions:
//!
//! The above copyright notice and this permission notice shall be included in all
//! copies or substantial portions of the Software.
//!
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//! FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//! AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//! LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//! OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//! SOFTWARE.

use super::protocol::Notice;
use std::time::{Duration, Instant};

/// T3: text held back is delivered whole once its message has had no newer snapshot for this long.
/// "Long enough to ride out normal gaps between chunks; short enough that text written before a long
/// tool call or background wait does not look lost."
const IDLE_FLUSH_MS: u64 = 800;
/// T3's paragraph mode delivers at most this often.
const MIN_INTERVAL_MS: u64 = 400;
/// T3's Codex adapter batches assistant text and reasoning every 50 ms and the plan every 400 ms.
const TEXT_BATCH_MS: u64 = 50;
const PLAN_BATCH_MS: u64 = 400;
/// Streamed text past this is passed through as it comes (the screen keeps 1 MiB of an item).
const MAX_SHAPED_BYTES: usize = 1024 * 1024;

#[cfg(test)]
thread_local! {
    /// Lines `advance` has scanned on this thread (T3's test counts `indexOf("\n")`).
    static SCANNED_LINES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Fence {
    marker: u8,
    len: usize,
    indent: usize,
}

/// T3's `AssistantTextScan`: the terminated lines of `text` have been scanned.
#[derive(Clone, Debug, Default)]
struct Scan {
    text: String,
    /// Start of the partial line; every line before it has been scanned.
    line_start: usize,
    open_fence: Option<Fence>,
    boundary: Option<usize>,
    title_awaiting_content: bool,
}

fn trim_line_end(text: &str, start: usize, end: usize) -> &str {
    text[start..end].trim_end_matches([' ', '\t', '\r'])
}

/// `/^( *)(`{3,}(?![^`\r\n]*`)|~{3,})/`. List fences can open at any indentation. A backtick fence's
/// info string cannot contain a backtick, so "```npm test``` runs" is inline code.
fn fence(line: &str) -> Option<Fence> {
    let bytes = line.as_bytes();
    let indent = bytes.iter().take_while(|&&byte| byte == b' ').count();
    let marker = *bytes.get(indent)?;
    if marker != b'`' && marker != b'~' {
        return None;
    }
    let len = bytes[indent..].iter().take_while(|&&byte| byte == marker).count();
    if len < 3 {
        return None;
    }
    // A shorter run is followed by a backtick, so only the whole run can pass the lookahead.
    if marker == b'`'
        && bytes[indent + len..].iter().find(|&&byte| matches!(byte, b'`' | b'\r' | b'\n')) == Some(&b'`')
    {
        return None;
    }
    Some(Fence { marker, len, indent })
}

/// `/^[ \t]*$/`: CommonMark blank lines contain only spaces and tabs.
fn blank(line: &str) -> bool {
    line.bytes().all(|byte| byte == b' ' || byte == b'\t')
}

/// The length of `[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]` at the start of `bytes`. The trailing space is
/// required so a partial list marker cannot match while it streams.
fn list_marker(bytes: &[u8]) -> Option<usize> {
    let mut at = bytes.iter().take_while(|&&byte| byte == b' ' || byte == b'\t').count();
    match *bytes.get(at)? {
        b'-' | b'*' | b'+' => at += 1,
        b'0'..=b'9' => {
            let digits = bytes[at..].iter().take_while(|byte| byte.is_ascii_digit()).count();
            if digits > 9 {
                return None;
            }
            at += digits;
            if !matches!(*bytes.get(at)?, b'.' | b')') {
                return None;
            }
            at += 1;
        }
        _ => return None,
    }
    matches!(*bytes.get(at)?, b' ' | b'\t').then_some(at + 1)
}

/// `/[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t][ \t\r]*[^ \t\r]/y` at the partial line (which has no newline).
fn partial_list_item(rest: &[u8]) -> bool {
    list_marker(rest).is_some_and(|at| rest[at..].iter().any(|&byte| !matches!(byte, b' ' | b'\t' | b'\r')))
}

/// `/^#{1,6}(?:[ \t]|$)/`: unindented ATX headings end preceding paragraphs and lists without blank
/// lines; bold lines do not.
fn atx_heading(bytes: &[u8]) -> bool {
    let hashes = bytes.iter().take_while(|&&byte| byte == b'#').count();
    (1..=6).contains(&hashes) && matches!(bytes.get(hashes), None | Some(b' ' | b'\t'))
}

/// `\*\*(?:[^*]|\*(?!\*))+\*\*:?$` at the start of `bytes`.
fn bold_title(bytes: &[u8]) -> bool {
    let Some(body) = bytes.strip_prefix(b"**") else { return false };
    let body = body.strip_suffix(b":").filter(|body| body.ends_with(b"**")).unwrap_or(body);
    let Some(inner) = body.strip_suffix(b"**") else { return false };
    !inner.is_empty() && !inner.windows(2).any(|pair| pair == b"**") && inner.last() != Some(&b'*')
}

/// `/^ {0,3}(?:#{1,6}(?:[ \t]|$)|\*\*(?:[^*]|\*(?!\*))+\*\*:?$)/`
fn section_title(line: &str) -> bool {
    let bytes = line.as_bytes();
    let spaces = bytes.iter().take_while(|&&byte| byte == b' ').count();
    spaces <= 3 && (atx_heading(&bytes[spaces..]) || bold_title(&bytes[spaces..]))
}

/// T3's `advanceScan`: scans the terminated lines of `text`, resuming after `previous` when `text`
/// extends it.
fn advance(previous: Scan, text: &str) -> Scan {
    let resumed = text.starts_with(previous.text.as_str());
    let (mut scan, mut search_from) = if resumed {
        let from = previous.text.len();
        (previous, from)
    } else {
        (Scan::default(), 0)
    };
    while let Some(offset) = text[search_from..].find('\n') {
        let newline = search_from + offset;
        #[cfg(test)]
        SCANNED_LINES.with(|lines| lines.set(lines.get() + 1));
        let line = trim_line_end(text, scan.line_start, newline);
        if scan.open_fence.is_none()
            && scan.line_start > 0
            && !scan.title_awaiting_content
            && list_marker(line.as_bytes()).is_some()
        {
            scan.boundary = Some(scan.line_start);
        }
        if let Some(found) = fence(line) {
            match &scan.open_fence {
                None => {
                    scan.open_fence = Some(found);
                    scan.title_awaiting_content = false;
                }
                // CommonMark: a closing fence carries no info string; closers may be at most three
                // spaces deeper.
                Some(open)
                    if found.marker == open.marker
                        && found.len >= open.len
                        && found.indent <= open.indent + 3
                        && line.len() == found.indent + found.len =>
                {
                    scan.open_fence = None;
                    scan.boundary = Some(newline + 1);
                }
                Some(_) => {}
            }
        } else if scan.open_fence.is_none() && blank(line) && scan.line_start > 0 {
            if !scan.title_awaiting_content {
                scan.boundary = Some(newline + 1);
            }
        } else if scan.open_fence.is_none() {
            if scan.line_start > 0 && !scan.title_awaiting_content && atx_heading(line.as_bytes()) {
                scan.boundary = Some(scan.line_start);
            }
            scan.title_awaiting_content = section_title(line);
        }
        scan.line_start = newline + 1;
        search_from = scan.line_start;
    }
    if resumed {
        let known = scan.text.len();
        scan.text.push_str(&text[known..]);
    } else {
        scan.text = text.to_owned();
    }
    scan
}

/// T3's `readyBoundary`. The partial line may still change, so its list item start is checked here,
/// not kept in the scan.
fn ready_boundary(scan: &Scan) -> Option<usize> {
    if scan.open_fence.is_none()
        && scan.line_start > 0
        && !scan.title_awaiting_content
        && partial_list_item(&scan.text.as_bytes()[scan.line_start..])
    {
        return Some(scan.line_start);
    }
    scan.boundary
}

/// T3's `splitBufferedAssistantText`: terminated lines only, except partial list-start lookahead for
/// tight lists. Section titles are held until content follows.
#[cfg(test)]
fn split_ready(text: &str) -> (&str, &str) {
    match ready_boundary(&advance(Scan::default(), text)) {
        Some(boundary) => text.split_at(boundary),
        None => ("", text),
    }
}

/// T3's `StreamTrack`, with the held snapshot kept as the scan's text.
#[derive(Default)]
struct Track {
    delivered: String,
    /// When text was last delivered (T3: `-Infinity` before the first delivery).
    at: Option<u64>,
    held: bool,
    due_at: u64,
    scan: Scan,
}

/// T3's `makeAssistantStreamingFilter` in paragraph mode: streamed text is delivered at Markdown
/// boundaries, at most every 400 ms. A snapshot held back that way is delivered whole once its message
/// has been idle for `idle_flush_ms`, so a port that pauses mid-turn still shows everything it wrote.
/// T3's "turn" mode is not ported: mycmux shows the turn as it streams.
struct Filter<K> {
    tracks: Vec<(K, Track)>,
    idle_flush_ms: u64,
}

impl<K: Clone + PartialEq> Filter<K> {
    fn new(idle_flush_ms: u64) -> Self {
        Self { tracks: Vec::new(), idle_flush_ms }
    }

    fn position(&self, key: &K) -> Option<usize> {
        self.tracks.iter().position(|(known, _)| known == key)
    }

    fn remove(&mut self, key: &K) {
        self.tracks.retain(|(known, _)| known != key);
    }

    fn put(&mut self, index: Option<usize>, key: &K, track: Track) {
        match index {
            Some(index) => self.tracks[index].1 = track,
            None => self.tracks.push((key.clone(), track)),
        }
    }

    /// The text to show now, or `None` while it is held back.
    fn filter(&mut self, key: &K, text: &str, streaming: bool, now: u64) -> Option<String> {
        if !streaming {
            self.remove(key);
            return Some(text.to_owned());
        }
        let index = self.position(key);
        let previous = index.map(|index| std::mem::take(&mut self.tracks[index].1));
        let (delivered, at, scan) = match previous {
            Some(track) => (track.delivered, track.at, track.scan),
            None => (String::new(), None, Scan::default()),
        };
        // The scan is a function of the text alone, so it is advanced even while throttled (T3 keeps
        // the older scan and advances it on the next snapshot; the boundary comes out the same).
        let scan = advance(scan, text);
        let held = text != delivered;
        let idle = now.saturating_add(self.idle_flush_ms);
        if index.is_some() && at.is_some_and(|at| now.saturating_sub(at) < MIN_INTERVAL_MS) {
            self.put(index, key, Track { delivered, at, held, due_at: idle, scan });
            return None;
        }
        let ready = ready_boundary(&scan).map_or("", |boundary| &text[..boundary]);
        // An idle delivery may already show more than the next boundary; never shrink it. A rewrite or
        // truncation is not a prefix and replaces it.
        if delivered.starts_with(ready) {
            self.put(index, key, Track { delivered, at, held, due_at: idle, scan });
            return None;
        }
        let ready = ready.to_owned();
        let held = ready != text;
        self.put(index, key, Track { delivered: ready.clone(), at: Some(now), held, due_at: idle, scan });
        Some(ready)
    }

    /// The earliest deadline of any held snapshot.
    fn next_idle_flush_at(&self) -> Option<u64> {
        self.tracks.iter().filter(|(_, track)| track.held).map(|(_, track)| track.due_at).min()
    }

    /// The held snapshots due by `now`, counted as delivered.
    fn take_idle_flushes(&mut self, now: u64) -> Vec<(K, String)> {
        let mut due = Vec::new();
        for (key, track) in &mut self.tracks {
            if !track.held || track.due_at > now {
                continue;
            }
            due.push((key.clone(), track.scan.text.clone()));
            track.delivered = track.scan.text.clone();
            track.at = Some(now);
            track.held = false;
            track.due_at = now;
        }
        due
    }

    /// All of `text` has been shown out of turn (C3D-030).
    fn delivered_all(&mut self, key: &K, text: &str, now: u64) {
        let index = self.position(key);
        let scan = index.map(|index| std::mem::take(&mut self.tracks[index].1.scan)).unwrap_or_default();
        let scan = advance(scan, text);
        self.put(index, key, Track { delivered: text.to_owned(), at: Some(now), held: false, due_at: now, scan });
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Lane {
    Message,
    Reasoning { summary: bool },
    Plan,
}

impl Lane {
    /// The batch the lane belongs to. T3 has one coalescer, with one window, for each kind of text:
    /// messages, reasoning and the plan (F1A-05).
    fn batch(self) -> usize {
        match self {
            Lane::Message => 0,
            Lane::Reasoning { .. } => 1,
            Lane::Plan => 2,
        }
    }
}

const BATCHES: usize = 3;

#[derive(Clone, Debug, PartialEq)]
struct Key {
    turn: Option<String>,
    item: String,
    lane: Lane,
}

impl Key {
    fn notice(&self, text: String) -> Notice {
        let item_id = self.item.clone();
        match self.lane {
            Lane::Message => Notice::MessageDelta { item_id, text },
            Lane::Reasoning { summary } => Notice::Reasoning { item_id, text, summary, completed: false },
            Lane::Plan => Notice::PlanDelta { item_id, text },
        }
    }
}

struct Stream {
    key: Key,
    /// Every delta so far (T3's coalescer keeps `existing + delta`).
    text: String,
    /// How much of `text` has gone to the screen.
    sent: usize,
    /// Text came after the last batch (T3's `dirty`): the next batch of its kind looks at it.
    dirty: bool,
    /// Past `MAX_SHAPED_BYTES`: the rest goes out as it comes.
    passthrough: bool,
}

/// Notices with their turn, in the order they go to the screen.
pub(super) type Paced = Vec<(Option<String>, Notice)>;

/// One conversation's streamed text on its way to the screen.
pub(super) struct Shaper {
    base: Instant,
    streams: Vec<Stream>,
    filter: Filter<Key>,
    /// When each kind's batch is due: its window from the first text that came after the last batch.
    batch_due: [Option<u64>; BATCHES],
}

impl Default for Shaper {
    fn default() -> Self {
        Self { base: Instant::now(), streams: Vec::new(), filter: Filter::new(IDLE_FLUSH_MS), batch_due: [None; BATCHES] }
    }
}

/// Notices that only change the conversation's state; they leave held text where it is.
fn state_only(notice: &Notice) -> bool {
    matches!(
        notice,
        Notice::RateLimit { .. } | Notice::TokenUsage { .. } | Notice::ConfigurationChanged { .. }
            | Notice::ModelsAvailable { .. } | Notice::SlashCommands { .. } | Notice::VersionUnverified { .. }
            | Notice::ConversationId | Notice::NoResponse { .. } | Notice::ReplayEnded { .. }
    )
}

impl Shaper {
    fn now(&self) -> u64 {
        u64::try_from(self.base.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Takes one notice; gives what goes to the screen now.
    pub(super) fn push(&mut self, turn: Option<String>, notice: Notice) -> Paced {
        let now = self.now();
        self.push_at(turn, notice, now)
    }

    /// What has come due.
    pub(super) fn tick(&mut self) -> Paced {
        let now = self.now();
        self.tick_at(now)
    }

    /// When the next held text comes due.
    pub(super) fn next_due(&self) -> Option<Instant> {
        self.next_due_at().map(|at| self.base + Duration::from_millis(at))
    }

    fn push_at(&mut self, turn: Option<String>, notice: Notice, now: u64) -> Paced {
        // A finished item that carries no text of its own is forgotten after its completion, not before:
        // what was held of it goes out first (F1A-03).
        let mut forget_after = None;
        match &notice {
            Notice::MessageDelta { item_id, text } => return self.text(turn, item_id, Lane::Message, text, now),
            // An empty reasoning notice that is not finished is the start of the item, not a delta (F1A-06):
            // it falls through, so held text goes before it.
            Notice::Reasoning { item_id, text, summary, completed: false } if !text.is_empty() => {
                return self.text(turn, item_id, Lane::Reasoning { summary: *summary }, text, now);
            }
            Notice::PlanDelta { item_id, text } => return self.text(turn, item_id, Lane::Plan, text, now),
            notice if state_only(notice) => return vec![(turn, notice.clone())],
            // A finished item that carries its whole text replaces what was held of it, which is not sent.
            Notice::MessageCompleted { item_id, text, cleared, .. } => {
                let key = Key { turn: turn.clone(), item: item_id.clone(), lane: Lane::Message };
                if text.is_empty() && !*cleared { forget_after = Some(key); } else { self.forget(&key); }
            }
            Notice::Reasoning { item_id, text, summary, completed: true } => {
                let key = Key { turn: turn.clone(), item: item_id.clone(), lane: Lane::Reasoning { summary: *summary } };
                if text.is_empty() { forget_after = Some(key); } else { self.forget(&key); }
            }
            _ => {}
        }
        // C3D-030: held text goes before anything that is not text.
        let mut out = self.flush_all(now);
        if matches!(notice, Notice::TurnCompleted { .. }) {
            let ended: Vec<Key> = self.streams.iter().filter(|stream| stream.key.turn == turn).map(|stream| stream.key.clone()).collect();
            for key in ended {
                self.forget(&key);
            }
        }
        out.push((turn, notice));
        if let Some(key) = forget_after {
            self.forget(&key);
        }
        out
    }

    fn text(&mut self, turn: Option<String>, item: &str, lane: Lane, delta: &str, now: u64) -> Paced {
        if delta.is_empty() {
            return Vec::new();
        }
        let key = Key { turn: turn.clone(), item: item.to_owned(), lane };
        let index = match self.streams.iter().position(|stream| stream.key == key) {
            Some(index) => index,
            None => {
                self.streams.push(Stream { key: key.clone(), text: String::new(), sent: 0, dirty: false, passthrough: false });
                self.streams.len() - 1
            }
        };
        let stream = &mut self.streams[index];
        if stream.passthrough {
            return vec![(turn, key.notice(delta.to_owned()))];
        }
        if stream.text.len() + delta.len() > MAX_SHAPED_BYTES {
            let mut rest = stream.text.split_off(stream.sent);
            rest.push_str(delta);
            stream.text = String::new();
            stream.sent = 0;
            stream.dirty = false;
            stream.passthrough = true;
            self.filter.remove(&key);
            self.settle_batches();
            return vec![(turn, key.notice(rest))];
        }
        stream.text.push_str(delta);
        stream.dirty = true;
        let batch = if lane == Lane::Plan { PLAN_BATCH_MS } else { TEXT_BATCH_MS };
        self.batch_due[lane.batch()].get_or_insert(now.saturating_add(batch));
        Vec::new()
    }

    /// A kind with no text waiting has no batch due.
    fn settle_batches(&mut self) {
        for batch in 0..BATCHES {
            if !self.streams.iter().any(|stream| stream.dirty && stream.key.lane.batch() == batch) {
                self.batch_due[batch] = None;
            }
        }
    }

    fn tick_at(&mut self, now: u64) -> Paced {
        let mut out = Vec::new();
        // Every kind whose window is over looks at all its text that came since (T3 sends every dirty item
        // of the coalescer at the first deadline, F1A-05).
        let due: [bool; BATCHES] = std::array::from_fn(|batch| self.batch_due[batch].is_some_and(|at| at <= now));
        for batch in 0..BATCHES {
            if due[batch] {
                self.batch_due[batch] = None;
            }
        }
        for index in 0..self.streams.len() {
            if !due[self.streams[index].key.lane.batch()] || !self.streams[index].dirty {
                continue;
            }
            self.streams[index].dirty = false;
            let stream = &self.streams[index];
            let shown = match stream.key.lane {
                // T3 batches the plan without the paragraph filter.
                Lane::Plan => Some(stream.text.len()),
                _ => self.filter.filter(&stream.key, &stream.text, true, now).map(|shown| shown.len()),
            };
            if let Some(shown) = shown {
                self.send_up_to(index, shown, &mut out);
            }
        }
        for (key, shown) in self.filter.take_idle_flushes(now) {
            if let Some(index) = self.streams.iter().position(|stream| stream.key == key) {
                self.send_up_to(index, shown.len(), &mut out);
            }
        }
        out
    }

    /// Sends the stream's text up to `end` (a prefix the filter showed) that has not gone yet.
    fn send_up_to(&mut self, index: usize, end: usize, out: &mut Paced) {
        let stream = &mut self.streams[index];
        if end <= stream.sent || end > stream.text.len() || !stream.text.is_char_boundary(end) {
            return;
        }
        let text = stream.text[stream.sent..end].to_owned();
        stream.sent = end;
        out.push((stream.key.turn.clone(), stream.key.notice(text)));
    }

    fn flush_all(&mut self, now: u64) -> Paced {
        let mut out = Vec::new();
        self.batch_due = [None; BATCHES];
        for index in 0..self.streams.len() {
            let stream = &mut self.streams[index];
            stream.dirty = false;
            if stream.passthrough || stream.sent == stream.text.len() {
                continue;
            }
            let end = stream.text.len();
            if stream.key.lane != Lane::Plan {
                self.filter.delivered_all(&stream.key, &stream.text, now);
            }
            self.send_up_to(index, end, &mut out);
        }
        out
    }

    fn forget(&mut self, key: &Key) {
        self.streams.retain(|stream| &stream.key != key);
        self.filter.remove(key);
        self.settle_batches();
    }

    fn next_due_at(&self) -> Option<u64> {
        self.batch_due.iter().flatten().copied().chain(self.filter.next_idle_flush_at()).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- T3's tests (`assistantStreaming.test.ts`), written out in Rust ----

    #[test]
    fn t3_keeps_code_fences_intact() {
        assert_eq!(split_ready("Intro\n\n```ts\nx()\n\n"), ("Intro\n\n", "```ts\nx()\n\n"));
        assert_eq!(split_ready("```ts\nx()\n```\nrest"), ("```ts\nx()\n```\n", "rest"));
        assert_eq!(split_ready("```a``` is inline.\n\n```\ncode\n\nmore\n"), ("```a``` is inline.\n\n", "```\ncode\n\nmore\n"));
    }

    #[test]
    fn t3_holds_a_streamed_section_heading_until_its_content_has_a_boundary() {
        assert_eq!(split_ready("Intro\n\n## Results\n\n"), ("Intro\n\n", "## Results\n\n"));
        assert_eq!(split_ready("**Results**\n\nBody\n\nNext"), ("**Results**\n\nBody\n\n", "Next"));
    }

    enum Step {
        /// A snapshot at `at` ms, and the text it delivers at once (`None` when held back).
        Text(&'static str, u64, &'static str, Option<&'static str>),
        Final(u64, &'static str),
        /// Held snapshots due by `idle` ms, delivered whole.
        Idle(u64, &'static [&'static str]),
        Due(Option<u64>),
    }
    use Step::*;

    fn run(name: &str, steps: &[Step]) {
        let mut filter = Filter::<String>::new(800);
        for (index, step) in steps.iter().enumerate() {
            let at = format!("{name}: step {index}");
            match step {
                Due(due) => assert_eq!(filter.next_idle_flush_at(), *due, "{at}"),
                Idle(now, shows) => {
                    let shown: Vec<String> = filter.take_idle_flushes(*now).into_iter().map(|(_, text)| text).collect();
                    assert_eq!(shown, shows.iter().map(|text| text.to_string()).collect::<Vec<_>>(), "{at}");
                }
                Final(now, text) => assert_eq!(filter.filter(&"m".to_string(), text, false, *now).as_deref(), Some(*text), "{at}"),
                Text(id, now, text, shows) => assert_eq!(filter.filter(&id.to_string(), text, true, *now).as_deref(), *shows, "{at}"),
            }
        }
    }

    #[test]
    fn t3_paragraph_streaming_holds_and_idle_delivers() {
        run("an unfinished code fence", &[
            Text("m", 0, "A\n\n```ts\nx()", Some("A\n\n")),
            Due(Some(800)),
            Idle(799, &[]),
            Idle(800, &["A\n\n```ts\nx()"]),
            Due(None),
            Text("m", 1_300, "A\n\n```ts\nx()\n```\n\nB", Some("A\n\n```ts\nx()\n```\n\n")),
        ]);
        run("a list's partial last item", &[
            Text("m", 0, "Steps:\n\n- one\n- tw", Some("Steps:\n\n- one\n")),
            Idle(800, &["Steps:\n\n- one\n- tw"]),
            Text("m", 1_300, "Steps:\n\n- one\n- two\n- th", Some("Steps:\n\n- one\n- two\n")),
        ]);
        run("an incomplete table row", &[
            Text("m", 0, "Intro.\n\n| a | b |\n|---|---|\n| 1 |", Some("Intro.\n\n")),
            Idle(800, &["Intro.\n\n| a | b |\n|---|---|\n| 1 |"]),
            Text("m", 1_300, "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter", Some("Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n")),
        ]);
        run("more of the same paragraph after an idle delivery", &[
            Text("m", 0, "A\n\nB", Some("A\n\n")),
            Idle(800, &["A\n\nB"]),
            Text("m", 900, "A\n\nB more", None),
            Idle(1_699, &[]),
            Idle(1_700, &["A\n\nB more"]),
            Idle(5_000, &[]),
            // Its only boundary is behind what the idle delivery showed.
            Text("m", 5_100, "A\n\nB more and", None),
            Text("m", 5_200, "A\n\nB more and.\n\nC", Some("A\n\nB more and.\n\n")),
            Final(5_300, "A\n\nB more and.\n\nC."),
            Idle(10_000, &[]),
        ]);
        run("completion at the idle deadline", &[
            Text("m", 0, "A\n\nB", Some("A\n\n")),
            Final(800, "A\n\nB."),
            Idle(800, &[]),
        ]);
        run("completion right after an idle delivery at the same instant", &[
            Text("m", 0, "A\n\nB", Some("A\n\n")),
            Idle(800, &["A\n\nB"]),
            Final(800, "A\n\nB."),
            Idle(5_000, &[]),
        ]);
        run("several fast paragraphs inside the throttle", &[
            Text("m", 0, "A\n\nB", Some("A\n\n")),
            Text("m", 100, "A\n\nB\n\nC", None),
            Text("m", 200, "A\n\nB\n\nC\n\nD", None),
            Text("m", 300, "A\n\nB\n\nC\n\nD\n\nE", None),
            Idle(1_099, &[]),
            Idle(1_100, &["A\n\nB\n\nC\n\nD\n\nE"]),
        ]);
        run("two messages due at different times", &[
            Text("a", 0, "A\n\nx", Some("A\n\n")),
            Text("b", 300, "B\n\ny", Some("B\n\n")),
            Due(Some(800)),
            Idle(800, &["A\n\nx"]),
            Due(Some(1_100)),
            Idle(1_100, &["B\n\ny"]),
        ]);
        run("empty text", &[Text("m", 0, "", None), Due(None)]);
        run("whitespace-only text", &[
            Text("m", 0, " \n", None),
            Idle(800, &[" \n"]),
            Idle(5_000, &[]),
        ]);
        // Rewrites replace delivered text: shorter at once, same length after the throttle.
        run("provider rewrites and truncation", &[
            Text("m", 0, "Original long paragraph.\n\n", Some("Original long paragraph.\n\n")),
            Text("m", 1_000, "New.\n\n", Some("New.\n\n")),
            Text("m", 1_100, "Old.\n\n", None),
            Idle(1_900, &["Old.\n\n"]),
            Text("m", 2_500, "Old", None),
            Idle(3_300, &["Old"]),
            Text("m", 4_000, "", None),
            Idle(4_800, &[""]),
        ]);
        run("a rewrite that drops an open code fence", &[
            Text("m", 0, "Intro\n\n```ts\nx()\n", Some("Intro\n\n")),
            Text("m", 400, "Retry\n\n- a\n- b", Some("Retry\n\n- a\n")),
        ]);
    }

    #[test]
    fn t3_scans_each_streamed_line_once_while_a_long_code_fence_is_still_open() {
        let mut filter = Filter::<String>::new(800);
        let key = "m".to_string();
        let lines = 400;
        let mut text = String::from("Intro\n\n```ts\n");
        SCANNED_LINES.with(|scanned| scanned.set(0));
        for line in 0..lines {
            text.push_str(&format!("const value{line} = {line};\n"));
            filter.filter(&key, &text, true, line as u64 * 400);
        }
        // T3 allows four searches a line; each line is scanned once here.
        assert!(SCANNED_LINES.with(|scanned| scanned.get()) <= lines + 3);
        text.push_str("```\n");
        assert_eq!(filter.filter(&key, &text, true, lines as u64 * 400).as_deref(), Some(text.as_str()));
    }

    #[test]
    fn c3f1_the_hand_written_expressions_match_as_the_originals_do() {
        // The fence: whole runs only; a backtick fence with a backtick after it is inline code.
        assert_eq!(fence("```ts"), Some(Fence { marker: b'`', len: 3, indent: 0 }));
        assert_eq!(fence("  ~~~~"), Some(Fence { marker: b'~', len: 4, indent: 2 }));
        assert_eq!(fence("``````"), Some(Fence { marker: b'`', len: 6, indent: 0 }));
        assert_eq!(fence("```a``` x"), None);
        assert_eq!(fence("````x`"), None);
        assert_eq!(fence("``"), None);
        assert_eq!(fence("\t```"), None, "only spaces indent a fence");
        // A list item needs a space or tab after its marker; at most nine digits.
        assert_eq!(list_marker(b"- a"), Some(2));
        assert_eq!(list_marker(b"\t12. a"), Some(5));
        assert_eq!(list_marker(b"123456789) a"), Some(11));
        assert_eq!(list_marker(b"1234567890. a"), None);
        assert_eq!(list_marker(b"-"), None);
        assert_eq!(list_marker(b"1.a"), None);
        assert!(partial_list_item(b"- x"));
        assert!(!partial_list_item(b"- \t\r"));
        assert!(!partial_list_item(b"-x"));
        // Section titles: up to three spaces, one to six hashes, or a whole bold line.
        assert!(section_title("### Results"));
        assert!(section_title("   #"));
        assert!(!section_title("    # four spaces"));
        assert!(!section_title("####### seven"));
        assert!(!section_title("#tag"));
        assert!(section_title("**Results**"));
        assert!(section_title("**Results**:"));
        assert!(section_title("**a* b**"));
        assert!(!section_title("**a** b"));
        assert!(!section_title("****"));
        assert!(!section_title("**a***"));
        assert!(!section_title("**a**::"));
        assert!(section_title("**結果**"));
        // Top-level headings take no indentation.
        assert!(atx_heading(b"# a") && !atx_heading(b" # a"));
    }

    // ---- The shaper (mycmux) ----

    fn delta(item: &str, text: &str) -> Notice {
        Notice::MessageDelta { item_id: item.into(), text: text.into() }
    }

    fn texts(out: &Paced) -> Vec<String> {
        out.iter().map(|(_, notice)| match notice {
            Notice::MessageDelta { text, .. } | Notice::PlanDelta { text, .. } => text.clone(),
            Notice::Reasoning { text, summary, .. } => format!("{}:{text}", if *summary { "summary" } else { "reasoning" }),
            Notice::MessageCompleted { text, .. } => format!("completed:{text}"),
            Notice::ToolStarted { .. } => "tool".into(),
            Notice::TurnCompleted { status } => format!("turn:{status}"),
            other => format!("{other:?}"),
        }).collect()
    }

    fn turn() -> Option<String> {
        Some("t1".into())
    }

    fn tool() -> Notice {
        Notice::ToolStarted { item_id: "c1".into(), tool: super::super::protocol::Tool {
            name: "commandExecution".into(), status: None, command: Some("cargo test".into()), command_label: None, cwd: None,
            output: None, exit_code: None, changes: Vec::new(),
        } }
    }

    #[test]
    fn c3f1_text_waits_for_its_batch_then_goes_to_the_last_boundary_and_the_rest_when_idle() {
        let mut shaper = Shaper::default();
        assert!(shaper.push_at(turn(), delta("a", "A\n\n"), 0).is_empty());
        assert!(shaper.push_at(turn(), delta("a", "B"), 20).is_empty());
        assert_eq!(shaper.next_due_at(), Some(50), "one batch from the first delta");
        assert!(shaper.tick_at(49).is_empty());
        assert_eq!(texts(&shaper.tick_at(50)), ["A\n\n"]);
        assert_eq!(shaper.next_due_at(), Some(850), "the held rest is due when idle");
        assert!(shaper.tick_at(849).is_empty());
        assert_eq!(texts(&shaper.tick_at(850)), ["B"]);
        assert_eq!(shaper.next_due_at(), None);
    }

    #[test]
    fn c3f1_a_second_paragraph_within_400_ms_waits_for_the_idle_delivery() {
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "A\n\n"), 0);
        assert_eq!(texts(&shaper.tick_at(50)), ["A\n\n"]);
        shaper.push_at(turn(), delta("a", "B\n\n"), 100);
        assert!(shaper.tick_at(150).is_empty(), "inside 400 ms of the last delivery");
        assert_eq!(shaper.next_due_at(), Some(950));
        assert_eq!(texts(&shaper.tick_at(950)), ["B\n\n"]);
        // A paragraph 400 ms or more after the last delivery goes at its batch.
        shaper.push_at(turn(), delta("a", "C\n\nD"), 1_400);
        assert_eq!(texts(&shaper.tick_at(1_450)), ["C\n\n"]);
    }

    #[test]
    fn c3f1_held_text_goes_before_a_notice_that_is_not_text() {
        // C3D-030: a tool, an approval, a question, the turn's end or an error never comes before text
        // written ahead of it.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "確かめます"), 0);
        shaper.push_at(turn(), delta("b", "別の発言"), 5);
        assert_eq!(texts(&shaper.push_at(turn(), tool(), 10)), ["確かめます", "別の発言", "tool"]);
        assert_eq!(shaper.next_due_at(), None, "nothing is held after it");
        // More text after the tool is paced again from there.
        shaper.push_at(turn(), delta("a", "\n\n続き"), 20);
        assert!(shaper.tick_at(70).is_empty(), "within 400 ms of the forced delivery");
        let error = Notice::Error { message: "x".into(), code: None, will_retry: false };
        assert_eq!(texts(&shaper.push_at(turn(), error, 80))[0], "\n\n続き");
    }

    #[test]
    fn c3f1_notices_of_state_leave_the_held_text_where_it_is() {
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "途中"), 0);
        let out = shaper.push_at(turn(), Notice::ConversationId, 10);
        assert!(matches!(out.as_slice(), [(_, Notice::ConversationId)]));
        assert_eq!(shaper.next_due_at(), Some(50));
    }

    #[test]
    fn c3f1_a_finished_message_replaces_its_held_text_and_others_go_first() {
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "A\n\nB"), 0);
        assert_eq!(texts(&shaper.tick_at(50)), ["A\n\n"]);
        shaper.push_at(turn(), delta("x", "X"), 60);
        let done = Notice::MessageCompleted { item_id: "a".into(), role: super::super::protocol::Role::Assistant, text: "A\n\nB.".into(), cleared: false };
        assert_eq!(texts(&shaper.push_at(turn(), done, 70)), ["X", "completed:A\n\nB."]);
        assert_eq!(shaper.next_due_at(), None);
        assert!(shaper.streams.iter().all(|stream| stream.key.item != "a"), "the finished message is forgotten");
    }

    #[test]
    fn c3f1_the_plan_is_batched_every_400_ms_without_paragraphs() {
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), Notice::PlanDelta { item_id: "p".into(), text: "1. 読む".into() }, 0);
        shaper.push_at(turn(), Notice::PlanDelta { item_id: "p".into(), text: " 2. 直す".into() }, 100);
        assert!(shaper.tick_at(399).is_empty());
        assert_eq!(texts(&shaper.tick_at(400)), ["1. 読む 2. 直す"]);
        assert_eq!(shaper.next_due_at(), None);
    }

    #[test]
    fn c3f1_reasoning_keeps_its_summary_and_its_text_apart() {
        let mut shaper = Shaper::default();
        let reasoning = |text: &str, summary| Notice::Reasoning { item_id: "r".into(), text: text.into(), summary, completed: false };
        shaper.push_at(turn(), reasoning("要約\n\n", true), 0);
        shaper.push_at(turn(), reasoning("本文\n\n", false), 10);
        assert_eq!(texts(&shaper.tick_at(60)), ["summary:要約\n\n", "reasoning:本文\n\n"]);
        shaper.push_at(turn(), reasoning("残り", true), 70);
        let done = Notice::Reasoning { item_id: "r".into(), text: "要約。".into(), summary: true, completed: true };
        let out = shaper.push_at(turn(), done, 80);
        // The held 「残り」 is not sent first: the finished text replaces it.
        assert_eq!(texts(&out), ["summary:要約。"]);
        assert!(matches!(out[0].1, Notice::Reasoning { completed: true, .. }));
        assert_eq!(shaper.next_due_at(), None);
    }

    #[test]
    fn c3f1_the_deltas_sent_add_up_to_the_text_and_the_turn_end_takes_the_rest() {
        let mut shaper = Shaper::default();
        let pieces = ["## 結果\n", "\n", "- 一つ目\n- 二", "つ目\n", "\n```rust\nfn a() {}\n", "```\n\n最後の", "段落"];
        let mut sent = String::new();
        let mut now = 0;
        for piece in pieces {
            for (_, notice) in shaper.push_at(turn(), delta("a", piece), now) {
                let Notice::MessageDelta { text, .. } = notice else { panic!("only text") };
                sent.push_str(&text);
            }
            now += 130;
            for (_, notice) in shaper.tick_at(now) {
                let Notice::MessageDelta { text, .. } = notice else { panic!("only text") };
                sent.push_str(&text);
            }
        }
        let out = shaper.push_at(turn(), Notice::TurnCompleted { status: "completed".into() }, now + 1);
        let (last, rest) = out.split_last().unwrap();
        assert!(matches!(last.1, Notice::TurnCompleted { .. }));
        for (_, notice) in rest {
            let Notice::MessageDelta { text, .. } = notice else { panic!("only text before the end") };
            sent.push_str(text);
        }
        assert_eq!(sent, pieces.concat());
        assert!(shaper.streams.is_empty() && shaper.filter.tracks.is_empty(), "the turn is forgotten");
        assert_eq!(shaper.next_due_at(), None);
    }

    #[test]
    fn c3f1_text_past_one_mib_is_passed_through() {
        let mut shaper = Shaper::default();
        let big = "あ".repeat(MAX_SHAPED_BYTES / 3);
        assert!(shaper.push_at(turn(), delta("a", &big), 0).is_empty());
        let out = shaper.push_at(turn(), delta("a", "いい"), 10);
        assert_eq!(texts(&out), [format!("{big}いい")]);
        assert_eq!(texts(&shaper.push_at(turn(), delta("a", "う"), 20)), ["う"], "the rest goes as it comes");
        assert_eq!(shaper.next_due_at(), None);
        assert!(shaper.push_at(turn(), delta("a", ""), 30).is_empty(), "an empty delta is dropped");
    }

    // ---- C3f1 stage review, round 1 ----

    use serde_json::json;

    /// A finished item as Codex sends it, turned into a notice the way the port does.
    fn finished(item: serde_json::Value) -> Notice {
        serde_json::from_value::<super::super::codex_schema::Item>(item).unwrap().notice(true).unwrap()
    }

    #[test]
    fn c3f1_r1_03_a_completion_without_its_full_text_lets_the_held_text_go_first() {
        // F1A-03: a finished item that does not carry its text is not "an empty text". What was held of it
        // goes out, then the completion, so the screen and the journal keep the text written so far.
        let without = || finished(json!({"type": "agentMessage", "id": "a"}));
        // A short delta, and the completion inside its 50 ms.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "短い"), 0);
        assert_eq!(texts(&shaper.push_at(turn(), without(), 20)), ["短い", "completed:"]);
        assert!(shaper.streams.is_empty() && shaper.filter.tracks.is_empty(), "the finished message is forgotten");
        assert_eq!(shaper.next_due_at(), None);
        // Only the start of its text had gone.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "A\n\nB"), 0);
        assert_eq!(texts(&shaper.tick_at(50)), ["A\n\n"]);
        assert_eq!(texts(&shaper.push_at(turn(), without(), 60)), ["B", "completed:"]);
        // An empty list of parts says nothing either.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "短い"), 0);
        let no_parts = finished(json!({"type": "agentMessage", "id": "a", "content": []}));
        assert_eq!(texts(&shaper.push_at(turn(), no_parts, 20)), ["短い", "completed:"]);
        // A finished reasoning item with no text is the same.
        let mut shaper = Shaper::default();
        let thinking = |text: &str| Notice::Reasoning { item_id: "r".into(), text: text.into(), summary: false, completed: false };
        shaper.push_at(turn(), thinking("考え中"), 0);
        let no_reasoning = finished(json!({"type": "reasoning", "id": "r"}));
        assert_eq!(texts(&shaper.push_at(turn(), no_reasoning, 20)), ["reasoning:考え中", "reasoning:"]);
        // Its whole text, in `text` or in its parts, still replaces what was held.
        for item in [
            json!({"type": "agentMessage", "id": "a", "text": "全文"}),
            json!({"type": "agentMessage", "id": "a", "content": [{"type": "text", "text": "全文"}]}),
        ] {
            let mut shaper = Shaper::default();
            shaper.push_at(turn(), delta("a", "短い"), 0);
            assert_eq!(texts(&shaper.push_at(turn(), finished(item), 20)), ["completed:全文"]);
            assert_eq!(shaper.next_due_at(), None);
        }
        // An empty full text on purpose is told apart: it replaces the held text with nothing and says so.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "訂正される本文"), 0);
        let out = shaper.push_at(turn(), finished(json!({"type": "agentMessage", "id": "a", "text": ""})), 20);
        assert_eq!(texts(&out), ["completed:"]);
        assert_eq!(serde_json::to_value(&out[0].1).unwrap()["cleared"], json!(true));
        assert!(serde_json::to_value(&without()).unwrap().get("cleared").is_none(), "left out is not cleared");
    }

    #[test]
    fn c3f1_r1_05_items_of_one_kind_share_their_batch_deadline() {
        // F1A-05: T3's coalescer sends every dirty item of its kind at the first deadline, so a second
        // message that starts 40 ms later goes at 50 ms too.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "A\n\nx"), 0);
        shaper.push_at(turn(), delta("b", "B\n\ny"), 40);
        assert_eq!(shaper.next_due_at(), Some(50));
        assert_eq!(texts(&shaper.tick_at(50)), ["A\n\n", "B\n\n"]);
        // The plan has its own window (400 ms), and so do messages that start after a batch went.
        shaper.push_at(turn(), Notice::PlanDelta { item_id: "p".into(), text: "1. 読む".into() }, 60);
        shaper.push_at(turn(), delta("c", "C\n\nz"), 70);
        assert_eq!(shaper.next_due_at(), Some(120));
        assert_eq!(texts(&shaper.tick_at(120)), ["C\n\n"]);
        assert_eq!(shaper.next_due_at(), Some(460));
        assert_eq!(texts(&shaper.tick_at(460)), ["1. 読む"]);
        // Reasoning, summary or not, is one kind.
        let mut shaper = Shaper::default();
        let thinking = |text: &str, summary| Notice::Reasoning { item_id: "r".into(), text: text.into(), summary, completed: false };
        shaper.push_at(turn(), thinking("要約\n\nx", true), 0);
        shaper.push_at(turn(), thinking("本文\n\ny", false), 30);
        assert_eq!(texts(&shaper.tick_at(50)), ["summary:要約\n\n", "reasoning:本文\n\n"]);
    }

    #[test]
    fn c3f1_r1_06_an_empty_reasoning_start_is_kept_behind_the_text_before_it() {
        // F1A-06: the start of a reasoning item has no text; it is a start, not an empty delta. It goes out
        // after the text written before it.
        let mut shaper = Shaper::default();
        shaper.push_at(turn(), delta("a", "本文"), 0);
        let started = Notice::Reasoning { item_id: "r".into(), text: String::new(), summary: false, completed: false };
        let out = shaper.push_at(turn(), started, 10);
        assert_eq!(texts(&out), ["本文", "reasoning:"]);
        assert!(matches!(out[1].1, Notice::Reasoning { completed: false, .. }));
        assert_eq!(shaper.next_due_at(), None);
    }
}
