//! Versioned local decisions and correlation of server-side resolutions.
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

use super::codex_schema;
use super::protocol::{Answer, Interaction, Prompt};

const MAX_PENDING: usize = 16;
const MAX_REQUESTS_PER_CHILD: usize = 4096;
const MAX_CARD_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(untagged)]
pub(crate) enum NativeId {
    Number(i64),
    Text(String),
}

impl NativeId {
    pub(crate) fn parse(raw: &Value) -> Option<Self> {
        if let Some(number) = raw.as_i64() { return Some(Self::Number(number)); }
        raw.as_str().filter(|id| !id.is_empty() && id.len() <= 128).map(|id| Self::Text(id.into()))
    }
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) struct Origin {
    pub turn: String,
    pub item: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Inquiry {
    pub request: Uuid,
    stamp: Uuid,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Resolution {
    Ignored,
    Resolved(Uuid),
    Query(Inquiry),
}

struct Pending {
    origin: Origin,
    card: Interaction,
    inquiry: Option<Inquiry>,
}

#[derive(Default)]
pub(crate) struct Interactions {
    pending: BTreeMap<NativeId, Pending>,
    retired: BTreeMap<NativeId, BTreeSet<Origin>>,
    admitted: usize,
}

impl Interactions {
    pub(crate) fn add(&mut self, id: NativeId, origin: Origin, prompt: Prompt) -> Result<Uuid, &'static str> {
        if self.pending.contains_key(&id) {
            return Err("duplicate unresolved request ID");
        }
        if self.pending.len() >= MAX_PENDING || self.admitted >= MAX_REQUESTS_PER_CHILD {
            return Err("request limit reached for this child");
        }
        if !fits(&prompt) || [&origin.turn, &origin.item].iter().any(|id| id.is_empty() || id.len() > 128)
            || matches!(&id, NativeId::Text(text) if text.is_empty() || text.len() > 128)
        {
            return Err("invalid request details");
        }
        let request_id = Uuid::new_v4();
        let card = Interaction { request_id, item_id: origin.item.clone(), needs_confirmation: false, prompt };
        self.pending.insert(id, Pending { origin, card, inquiry: None });
        self.admitted += 1;
        Ok(request_id)
    }

    pub(crate) fn resolve(&mut self, id: &NativeId, origin: Option<&Origin>) -> Resolution {
        let Some(row) = self.pending.get_mut(id) else { return Resolution::Ignored; };
        if origin.is_some_and(|origin| origin != &row.origin) {
            return Resolution::Ignored;
        }
        if self.retired.get(id).is_some_and(|history| origin.is_none_or(|origin| history.contains(origin))) {
            row.card.needs_confirmation = true;
            let inquiry = Inquiry { request: row.card.request_id, stamp: Uuid::new_v4() };
            row.inquiry = Some(inquiry);
            return Resolution::Query(inquiry);
        }
        self.retire(id)
    }

    /// Apply a read from the same peer that establishes whether this exact
    /// occurrence is still outstanding. A lookup that cannot prove that fact
    /// leaves the inquiry unresolved.
    pub(crate) fn reconcile(&mut self, inquiry: Inquiry, still_pending: bool) -> Resolution {
        let Some((id, row)) = self.pending.iter_mut().find(|(_, row)| row.inquiry == Some(inquiry)) else {
            return Resolution::Ignored;
        };
        if still_pending {
            row.inquiry = None;
            row.card.needs_confirmation = false;
            return Resolution::Ignored;
        }
        let id = id.clone();
        self.retire(&id)
    }

    pub(crate) fn revise(&mut self, request: Uuid, prompt: Prompt) -> Result<Uuid, &'static str> {
        if !fits(&prompt) { return Err("request details exceed the display limit"); }
        let row = self.pending.values_mut().find(|row| row.card.request_id == request).ok_or("stale request")?;
        let revision = Uuid::new_v4();
        row.inquiry = None;
        row.card.request_id = revision;
        row.card.prompt = prompt;
        Ok(revision)
    }

    pub(crate) fn answer(&self, request: Uuid, answer: Answer) -> Result<Value, String> {
        let card = self.card(request).ok_or("stale request")?;
        if card.needs_confirmation { return Err("request needs confirmation".into()); }
        codex_schema::answer(&card.prompt, answer)
    }

    pub(crate) fn answer_frame(&self, request: Uuid, answer: Answer) -> Result<Value, String> {
        let (id, _) = self.pending.iter().find(|(_, row)| row.card.request_id == request).ok_or("stale request")?;
        let result = self.answer(request, answer)?;
        Ok(json!({"id": id, "result": result}))
    }

    pub(crate) fn origin_for(&self, request: Uuid) -> Option<&Origin> {
        self.pending.values().find(|row| row.card.request_id == request).map(|row| &row.origin)
    }

    pub(crate) fn answered(&mut self, request: Uuid) -> Resolution {
        let Some(id) = self.pending.iter().find(|(_, row)| row.card.request_id == request).map(|(id, _)| id.clone()) else {
            return Resolution::Ignored;
        };
        self.retire(&id)
    }

    pub(crate) fn card(&self, request: Uuid) -> Option<&Interaction> {
        self.pending.values().map(|row| &row.card).find(|card| card.request_id == request)
    }

    pub(crate) fn cards(&self) -> impl Iterator<Item = &Interaction> {
        self.pending.values().map(|row| &row.card)
    }

    fn retire(&mut self, id: &NativeId) -> Resolution {
        let Some(row) = self.pending.remove(id) else { return Resolution::Ignored; };
        self.retired.entry(id.clone()).or_default().insert(row.origin);
        Resolution::Resolved(row.card.request_id)
    }
}

fn fits(prompt: &Prompt) -> bool {
    serde_json::to_vec(prompt).is_ok_and(|encoded| encoded.len() <= MAX_CARD_BYTES)
}
