use super::protocol::{claude_addition_id, Event, Notice, Role, SnapshotText};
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
        self.record_text(event.turn_id.as_deref(), event.sequence, &event.notice);
        let size = serde_json::to_vec(event).expect("serialize Codex notice").len();
        self.events.push(event, size, MAX_EVENTS, MAX_EVENT_BYTES);
        if matches!(
            event.notice,
            Notice::ToolStarted { .. } | Notice::ToolCompleted { .. } | Notice::ToolProgress { .. }
                | Notice::CommandOutput { .. } | Notice::FileChange { .. } | Notice::Reasoning { .. }
                | Notice::Plan { .. } | Notice::PlanDelta { .. } | Notice::FileOutputDelta { .. }
                | Notice::Subagent { .. } | Notice::HookStarted { .. }
                | Notice::HookCompleted { .. } | Notice::ContextCompaction { .. }
                | Notice::AgentError { .. } | Notice::Information { .. } | Notice::RequestResolved { .. }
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

    fn record_text(&mut self, turn: Option<&str>, sequence: u64, notice: &Notice) {
        // `cleared`: a completion whose empty text is on purpose replaces what was kept (F1A-03).
        let (id, data, role, complete, cleared) = match notice {
            Notice::MessageStarted { item_id, role } => (item_id, "", *role, false, false),
            Notice::MessageDelta { item_id, text } => (item_id, text.as_str(), Role::Assistant, false, false),
            Notice::MessageCompleted { item_id, role, text, cleared } => (item_id, text.as_str(), *role, true, *cleared),
            Notice::MessageCancelled { item_id } if turn.is_none() && claude_addition_id(item_id).is_some() => {
                // A rebind keeps texts but drops the event log. Keep this on the
                // original row, without reviving an evicted or unrelated item.
                if let Some(item) = self.texts.iter_mut().find(|item| {
                    item.turn_id.is_none() && item.role == Role::User && &item.item_id == item_id
                }) {
                    item.sequence = sequence;
                    item.cancelled = true;
                }
                return;
            }
            _ => return,
        };
        if turn.is_none() && (role != Role::User || claude_addition_id(id).is_none()) {
            return;
        }
        if id.len() > 128 {
            self.snapshot_omitted = true;
            return;
        }
        let item = if let Some(index) = self.texts.iter().position(|item| item.turn_id.as_deref() == turn && &item.item_id == id) {
            &mut self.texts[index]
        } else {
            if self.texts.len() >= MAX_TEXT_ITEMS {
                self.snapshot_omitted = true;
                let Some(oldest) = self.texts.iter().position(|item| item.completed) else { return; };
                self.texts.remove(oldest);
            }
            self.texts.push_back(SnapshotText {
                item_id: id.clone(),
                turn_id: turn.map(str::to_owned),
                position: sequence,
                sequence,
                role,
                text: String::new(),
                completed: false,
                truncated: false,
                cancelled: false,
            });
            self.texts.back_mut().expect("inserted text item")
        };
        item.sequence = sequence;
        if complete && (!data.is_empty() || cleared) {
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

#[cfg(test)]
mod tests {
    use super::super::codex_schema::Item;
    use super::*;
    use serde_json::json;

    fn event(subscription: Uuid, sequence: u64, notice: Notice) -> Event {
        Event {
            generation: Uuid::new_v4(), subscription_id: Some(subscription), sequence,
            thread_id: None, turn_id: Some("t1".into()), replay: false, notice,
        }
    }

    fn addition(subscription: Uuid, sequence: u64, notice: Notice) -> Event {
        Event { turn_id: None, ..event(subscription, sequence, notice) }
    }

    fn posted(item: &str, body: &str) -> Notice {
        Notice::MessageCompleted { item_id: item.into(), role: Role::User, text: body.into(), cleared: false }
    }

    #[test]
    fn claude_additions_rebind_with_one_cancelled_row_at_its_original_position() {
        let subscription = Uuid::new_v4();
        let mut journal = Journal::new(subscription);
        let first = format!("claude-add-{}", Uuid::new_v4());
        let second = format!("claude-add-{}", Uuid::new_v4());
        journal.record(&addition(subscription, 1, Notice::MessageStarted { item_id: first.clone(), role: Role::User }));
        journal.record(&addition(subscription, 2, posted(&first, "same")));
        journal.record(&addition(subscription, 3, posted(&second, "same")));
        journal.record(&event(subscription, 4, posted(&first, "another turn")));
        journal.record(&event(subscription, 5, Notice::TurnCompleted { status: "interrupted".into() }));
        let cancel = Notice::MessageCancelled { item_id: first.clone() };
        journal.record(&addition(subscription, 6, cancel.clone()));
        assert_eq!(journal.replay(5).unwrap().len(), 1);
        journal.record(&addition(subscription, 7, cancel));
        let next = Uuid::new_v4();
        journal.rebind(next);
        journal.record(&addition(subscription, 8, Notice::MessageCancelled { item_id: second.clone() }));
        assert!(journal.replay(0).is_none());
        assert!(journal.snapshot_notices().is_empty());
        let rows = serde_json::to_value(journal.snapshot()).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 3);
        assert_eq!(rows[0], json!({"role":"user","turnId":null,"itemId":first,"position":"1",
            "sequence":"7","text":"same","completed":true,"truncated":false,"cancelled":true}));
        assert_eq!(rows[1]["itemId"], second);
        assert!(rows[1].get("cancelled").is_none());
        assert_eq!(rows[2]["turnId"], "t1");
        assert!(rows[2].get("cancelled").is_none());
    }

    #[test]
    fn claude_snapshot_ignores_unrelated_cancels_and_keeps_existing_size_bounds() {
        let subscription = Uuid::new_v4();
        let mut journal = Journal::new(subscription);
        let item = format!("claude-add-{}", Uuid::new_v4());
        journal.record(&addition(subscription, 1, posted(&Uuid::new_v4().to_string(), "other")));
        journal.record(&addition(subscription, 2, posted("claude-add-invalid", "other")));
        journal.record(&addition(subscription, 3, Notice::MessageCompleted {
            item_id: item.clone(), role: Role::Assistant, text: "other".into(), cleared: false,
        }));
        journal.record(&addition(subscription, 4, Notice::MessageCancelled { item_id: item.clone() }));
        assert!(journal.snapshot().is_empty());
        journal.record(&addition(subscription, 5, posted(&item, &"a".repeat(MAX_TEXT_BYTES + 1))));
        journal.record(&event(subscription, 6, Notice::MessageCancelled { item_id: item.clone() }));
        let row = journal.snapshot().pop().unwrap();
        assert_eq!(row.text.len(), MAX_TEXT_BYTES);
        assert!(row.truncated && !row.cancelled);
        for n in 0..MAX_TEXT_ITEMS {
            let other = format!("claude-add-{}", Uuid::new_v4());
            journal.record(&addition(subscription, 7 + n as u64, posted(&other, "same")));
        }
        journal.record(&addition(subscription, 7 + MAX_TEXT_ITEMS as u64, Notice::MessageCancelled { item_id: item }));
        assert!(journal.snapshot_omitted);
        assert_eq!(journal.snapshot().len(), MAX_TEXT_ITEMS);
        assert!(journal.snapshot().iter().all(|row| !row.cancelled));
    }

    fn finished(item: serde_json::Value) -> Notice {
        serde_json::from_value::<Item>(item).unwrap().notice(true).unwrap()
    }

    #[test]
    fn c3f1_r1_03_an_empty_full_text_clears_the_item_and_a_missing_one_keeps_it() {
        // F1A-03: a finished message that carries no text keeps what was written so far; one whose full
        // text is empty on purpose replaces it with nothing.
        let subscription = Uuid::new_v4();
        let mut journal = Journal::new(subscription);
        let delta = |item: &str, text: &str| Notice::MessageDelta { item_id: item.into(), text: text.into() };
        journal.record(&event(subscription, 1, delta("keep", "直前までの本文")));
        journal.record(&event(subscription, 2, finished(json!({"type": "agentMessage", "id": "keep"}))));
        journal.record(&event(subscription, 3, delta("clear", "訂正される本文")));
        journal.record(&event(subscription, 4, finished(json!({"type": "agentMessage", "id": "clear", "text": ""}))));
        let snapshot = journal.snapshot();
        let of = |item: &str| snapshot.iter().find(|row| row.item_id == item).map(|row| (row.text.clone(), row.completed)).unwrap();
        assert_eq!(of("keep"), ("直前までの本文".to_owned(), true));
        assert_eq!(of("clear"), (String::new(), true));
    }
}
