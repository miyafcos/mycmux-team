use super::protocol::{Event, Notice, Role, SnapshotText};
use std::collections::VecDeque;
use uuid::Uuid;

const MAX_EVENTS: usize = 128;
const MAX_EVENT_BYTES: usize = 256 * 1024;
const MAX_TEXT_ITEMS: usize = 32;
const MAX_TEXT_BYTES: usize = 8 * 1024;
const MAX_DETAIL_EVENTS: usize = 64;
const MAX_DETAIL_BYTES: usize = 128 * 1024;

#[derive(Default)]
struct Events {
    rows: VecDeque<(usize, Event)>,
    bytes: usize,
}

impl Events {
    fn push(&mut self, event: &Event, size: usize, max_rows: usize, max_bytes: usize) -> bool {
        if size > max_bytes { return true; }
        let mut omitted = false;
        while self.rows.len() >= max_rows || self.bytes + size > max_bytes {
            let (removed, _) = self.rows.pop_front().expect("nonempty event journal");
            self.bytes -= removed;
            omitted = true;
        }
        self.bytes += size;
        self.rows.push_back((size, event.clone()));
        omitted
    }

    fn iter(&self) -> impl Iterator<Item = &Event> {
        self.rows.iter().map(|(_, event)| event)
    }
}

pub(crate) struct Journal {
    pub subscription: Uuid,
    pub sequence: u64,
    events: Events,
    details: Events,
    texts: VecDeque<SnapshotText>,
    pub snapshot_omitted: bool,
}

impl Journal {
    pub fn new(subscription: Uuid) -> Self {
        Self {
            subscription,
            sequence: 0,
            events: Events::default(),
            details: Events::default(),
            texts: VecDeque::new(),
            snapshot_omitted: false,
        }
    }

    pub(crate) fn rebind(&mut self, subscription: Uuid) {
        self.subscription = subscription;
        self.events = Events::default();
        for (_, event) in &mut self.details.rows {
            event.subscription_id = Some(subscription);
        }
    }

    pub fn record(&mut self, event: &Event) {
        if event.subscription_id != Some(self.subscription) || event.sequence <= self.sequence {
            return;
        }
        self.sequence = event.sequence;
        if let Some(turn) = &event.turn_id {
            self.record_text(turn, event.sequence, &event.notice);
        }
        let size = serde_json::to_vec(event).expect("serialize Codex notice").len();
        self.events.push(event, size, MAX_EVENTS, MAX_EVENT_BYTES);
        if matches!(
            event.notice,
            Notice::ToolStarted { .. } | Notice::ToolCompleted { .. } | Notice::ToolProgress { .. }
                | Notice::CommandOutput { .. } | Notice::FileChange { .. } | Notice::Reasoning { .. }
                | Notice::Plan { .. } | Notice::PlanDelta { .. } | Notice::FileOutputDelta { .. }
                | Notice::Subagent { .. } | Notice::HookStarted { .. }
                | Notice::HookCompleted { .. } | Notice::ContextCompaction { .. }
                | Notice::RequestResolved { .. }
        ) {
            self.snapshot_omitted |= self.details.push(event, size, MAX_DETAIL_EVENTS, MAX_DETAIL_BYTES);
        }
    }

    pub fn replay(&self, after: u64) -> Option<Vec<Event>> {
        if after > self.sequence { return None; }
        let tail: Vec<_> = self.events.iter().filter(|event| event.sequence > after).collect();
        if u64::try_from(tail.len()).ok() != Some(self.sequence - after) {
            return None;
        }
        Some(tail.into_iter().cloned().collect())
    }

    pub fn snapshot(&self) -> Vec<SnapshotText> {
        self.texts.iter().cloned().collect()
    }

    pub fn snapshot_notices(&self) -> Vec<Event> {
        self.details.iter().cloned().collect()
    }

    fn record_text(&mut self, turn: &str, sequence: u64, notice: &Notice) {
        let (id, data, role, complete) = match notice {
            Notice::MessageStarted { item_id, role } => (item_id, "", *role, false),
            Notice::MessageDelta { item_id, text } => (item_id, text.as_str(), Role::Assistant, false),
            Notice::MessageCompleted { item_id, role, text } => (item_id, text.as_str(), *role, true),
            _ => return,
        };
        if id.len() > 128 {
            self.snapshot_omitted = true;
            return;
        }
        let item = if let Some(index) = self.texts.iter().position(|item| item.turn_id == turn && &item.item_id == id) {
            &mut self.texts[index]
        } else {
            if self.texts.len() >= MAX_TEXT_ITEMS {
                self.snapshot_omitted = true;
                let Some(oldest) = self.texts.iter().position(|item| item.completed) else { return; };
                self.texts.remove(oldest);
            }
            self.texts.push_back(SnapshotText {
                item_id: id.clone(),
                turn_id: turn.into(),
                position: sequence,
                sequence,
                role,
                text: String::new(),
                completed: false,
                truncated: false,
            });
            self.texts.back_mut().expect("inserted text item")
        };
        item.sequence = sequence;
        if complete && !data.is_empty() {
            item.text.clear();
            item.truncated = false;
            item.completed = true;
            item.role = role;
        } else if complete {
            item.completed = true;
            item.role = role;
            return;
        } else if item.completed || item.truncated {
            return;
        }
        let mut wanted = (MAX_TEXT_BYTES - item.text.len()).min(data.len());
        while !data.is_char_boundary(wanted) { wanted -= 1; }
        item.text.push_str(&data[..wanted]);
        item.truncated |= wanted < data.len();
    }
}
