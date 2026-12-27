//! Versioned local decisions and correlation of server-side resolutions.
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

use super::acp_port::{self, AskRequest, PermissionRequest};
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
    /// The request was tentative: its end waits behind its card, in the order of its turn.
    Held(Uuid),
}

/// Whether a request's card has been shown. A request that comes before its turn is named is tentative: its
/// reply is waited for at once (it is on the table), but the screen is not shown it, cannot answer it, and a
/// send is not held up by it until the turn is settled (C3f1 review F1A2-01, F1A2-02).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Stage {
    Tentative,
    Published,
}

/// What an answer to a request of Gemini or Grok is made from (C3a step 5e): the request as the port read it,
/// kept beside its card. Codex's requests have none; their card is enough.
#[derive(Clone, Debug)]
pub(super) enum Material {
    Permission(PermissionRequest),
    Ask(AskRequest),
}

struct Pending {
    /// What the turn counts this request by: one for each round of a request id, never changed by a revision of
    /// the card (the card's own id is the version the screen sees) (C3f1 review F1A3-08).
    receipt: Uuid,
    origin: Origin,
    card: Interaction,
    inquiry: Option<Inquiry>,
    stage: Stage,
    /// The child said the request is over while it was tentative: its end goes out behind its card.
    ended: bool,
    material: Option<Material>,
}

/// A request that was taken off the table by a cancel (C3a step 5d): its id as the child wrote it, the card
/// that was shown (none when it never was), and the result "cancelled" that answers it.
pub(super) struct Cancelled {
    pub native: NativeId,
    pub receipt: Uuid,
    pub request: Option<Uuid>,
    pub result: Value,
}

#[derive(Default)]
pub(crate) struct Interactions {
    pending: BTreeMap<NativeId, Pending>,
    /// The earlier rounds of each request id of the child: the ones that ended, were cancelled or were taken off
    /// the table unshown. At most one for each request taken (`MAX_REQUESTS_PER_CHILD`).
    retired: BTreeMap<NativeId, BTreeSet<Origin>>,
    admitted: usize,
}

impl Interactions {
    pub(crate) fn add(&mut self, id: NativeId, origin: Origin, prompt: Prompt) -> Result<Uuid, &'static str> {
        self.take(id, origin, prompt, Stage::Published, None)
    }

    /// A request whose turn is not named yet: on the table, not shown (see `Stage`).
    pub(crate) fn add_tentative(&mut self, id: NativeId, origin: Origin, prompt: Prompt) -> Result<Uuid, &'static str> {
        self.take(id, origin, prompt, Stage::Tentative, None)
    }

    /// A request of Gemini or Grok, with what its answer is made from.
    pub(super) fn add_material(
        &mut self, id: NativeId, origin: Origin, prompt: Prompt, material: Material,
    ) -> Result<Uuid, &'static str> {
        self.take(id, origin, prompt, Stage::Published, Some(material))
    }

    pub(super) fn add_tentative_material(
        &mut self, id: NativeId, origin: Origin, prompt: Prompt, material: Material,
    ) -> Result<Uuid, &'static str> {
        self.take(id, origin, prompt, Stage::Tentative, Some(material))
    }

    fn take(
        &mut self, id: NativeId, origin: Origin, prompt: Prompt, stage: Stage, material: Option<Material>,
    ) -> Result<Uuid, &'static str> {
        if self.pending.contains_key(&id) {
            return Err("duplicate unresolved request ID");
        }
        if self.pending.len() >= MAX_PENDING || self.admitted >= MAX_REQUESTS_PER_CHILD {
            return Err("request limit reached for this child");
        }
        // If an approval cannot fit on screen, retain only a decline-only card. No truncated
        // command or patch is ever eligible for approval, including after a later patch update.
        let mut material = material;
        let prompt = if fits(&prompt) { prompt } else {
            match (prompt, material.as_mut()) {
                (Prompt::CommandApproval { .. }, None) => Prompt::CommandApproval {
                    command: None, cwd: None, reason: None, network_context: None,
                    additional_permissions: None, approval_details: None, can_accept: false,
                },
                (Prompt::FileApproval { .. }, None) => Prompt::FileApproval {
                    changes: vec![], reason: None, grant_root: None, can_accept: false,
                    request_valid: false, patch_emitted_at_ms: None,
                },
                // The answer is made from the port's copy, so the two are cut together.
                (Prompt::CommandApproval { .. } | Prompt::FileApproval { .. }, Some(Material::Permission(permission))) => {
                    acp_port::hold_oversized(permission);
                    permission.prompt.clone()
                }
                _ => return Err("invalid request details"),
            }
        };
        if [&origin.turn, &origin.item].iter().any(|id| id.is_empty() || id.len() > 128)
            || matches!(&id, NativeId::Text(text) if text.is_empty() || text.len() > 128)
        {
            return Err("invalid request details");
        }
        let request_id = Uuid::new_v4();
        let card = Interaction { request_id, item_id: origin.item.clone(), needs_confirmation: false, prompt };
        self.pending.insert(id, Pending { receipt: Uuid::new_v4(), origin, card, inquiry: None, stage, ended: false, material });
        self.admitted += 1;
        Ok(request_id)
    }

    pub(crate) fn resolve(&mut self, id: &NativeId, origin: Option<&Origin>) -> Resolution {
        let Some(row) = self.pending.get_mut(id) else { return Resolution::Ignored; };
        if origin.is_some_and(|origin| origin != &row.origin) {
            return Resolution::Ignored;
        }
        // The child's request id comes round again. An end that names neither turn nor item, or names one a
        // past round had, may be that round's: it is not taken as this round's (C3f1 review F1A3-01).
        let ambiguous = self.retired.get(id).is_some_and(|history| origin.is_none_or(|origin| history.contains(origin)));
        if row.stage == Stage::Tentative {
            if ambiguous || row.ended {
                return Resolution::Ignored;
            }
            row.ended = true;
            return Resolution::Held(row.card.request_id);
        }
        if ambiguous {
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

    /// An update changed the call an approval of Gemini or Grok asks about: the card is left to be declined,
    /// under a new id, so the button already on screen is stale. Returns the old id and the new card of each
    /// one that is shown.
    pub(super) fn withdraw_moved(&mut self, update: &Value) -> Vec<(Uuid, Interaction)> {
        let mut shown = Vec::new();
        for row in self.pending.values_mut() {
            let Some(Material::Permission(permission)) = row.material.as_mut() else { continue; };
            if !acp_port::withdraw_if_moved(permission, update) { continue; }
            let previous = row.card.request_id;
            row.card.request_id = Uuid::new_v4();
            row.card.prompt = permission.prompt.clone();
            row.inquiry = None;
            if row.stage == Stage::Published { shown.push((previous, row.card.clone())); }
        }
        shown
    }

    pub(crate) fn answer(&self, request: Uuid, answer: Answer) -> Result<Value, String> {
        let row = self.pending.values()
            .find(|row| row.stage == Stage::Published && row.card.request_id == request).ok_or("stale request")?;
        if row.card.needs_confirmation { return Err("request needs confirmation".into()); }
        match &row.material {
            Some(Material::Permission(permission)) => acp_port::answer(permission, &answer)
                .ok_or_else(|| "trial_answer_unavailable".to_owned()),
            Some(Material::Ask(ask)) => acp_port::ask_answer(ask, &answer).ok_or_else(|| "trial_answer_unavailable".to_owned()),
            None => codex_schema::answer(&row.card.prompt, answer),
        }
    }

    /// Every request is taken off the table, shown or not, each with the result that answers it "cancelled"
    /// (an interrupt, C3a step 5d). One the child had ended already needs no answer.
    pub(super) fn cancel_all(&mut self) -> Vec<Cancelled> {
        let ids: Vec<NativeId> = self.pending.keys().cloned().collect();
        let mut taken = Vec::new();
        for id in ids {
            let Some(row) = self.pending.remove(&id) else { continue; };
            self.retired.entry(id.clone()).or_default().insert(row.origin.clone());
            if row.ended { continue; }
            let result = match row.material {
                Some(Material::Ask(_)) => json!({"outcome": "cancelled"}),
                _ => acp_port::cancelled(),
            };
            taken.push(Cancelled {
                native: id, receipt: row.receipt, request: (row.stage == Stage::Published).then_some(row.card.request_id), result,
            });
        }
        taken
    }

    pub(crate) fn answer_frame(&self, request: Uuid, answer: Answer) -> Result<Value, String> {
        let (id, _) = self.pending.iter()
            .find(|(_, row)| row.stage == Stage::Published && row.card.request_id == request).ok_or("stale request")?;
        let result = self.answer(request, answer)?;
        Ok(json!({"id": id, "result": result}))
    }

    /// A file start can belong to only one request. A retired origin cannot acquire new authority.
    pub(super) fn file_start_claims(&self, origin: &Origin) -> (usize, bool) {
        let pending = self.pending.values().filter(|row| &row.origin == origin
            && matches!(&row.card.prompt, Prompt::FileApproval { .. })).count();
        (pending, self.retired.values().any(|origins| origins.contains(origin)))
    }

    pub(crate) fn origin_for(&self, request: Uuid) -> Option<&Origin> {
        self.pending.values().find(|row| row.card.request_id == request).map(|row| &row.origin)
    }

    pub(crate) fn answered(&mut self, request: Uuid) -> Resolution {
        let Some(id) = self.pending.iter()
            .find(|(_, row)| row.stage == Stage::Published && row.card.request_id == request).map(|(id, _)| id.clone()) else {
            return Resolution::Ignored;
        };
        self.retire(&id)
    }

    /// The card of a request that is shown.
    pub(crate) fn card(&self, request: Uuid) -> Option<&Interaction> {
        self.cards().find(|card| card.request_id == request)
    }

    /// The cards that are shown: what a status read gives the screen and what holds a send up. A tentative
    /// request is not among them.
    pub(crate) fn cards(&self) -> impl Iterator<Item = &Interaction> {
        self.pending.values().filter(|row| row.stage == Stage::Published).map(|row| &row.card)
    }

    /// The card of a tentative request, as the table holds it now.
    pub(crate) fn tentative_card(&self, id: &NativeId) -> Option<&Interaction> {
        self.pending.get(id).filter(|row| row.stage == Stage::Tentative).map(|row| &row.card)
    }

    /// The cards of the requests that are not shown yet.
    pub(crate) fn unpublished(&self) -> impl Iterator<Item = &Interaction> {
        self.pending.values().filter(|row| row.stage == Stage::Tentative).map(|row| &row.card)
    }

    /// What the turn counts the request by, from its id from the child.
    pub(crate) fn receipt_of(&self, id: &NativeId) -> Option<Uuid> {
        self.pending.get(id).map(|row| row.receipt)
    }

    /// What the turn counts the request by, from the id of its card (any version of it).
    pub(crate) fn receipt_of_card(&self, request: Uuid) -> Option<Uuid> {
        self.pending.values().find(|row| row.card.request_id == request).map(|row| row.receipt)
    }

    /// Where a request came from, by its id from the child (shown or not).
    pub(crate) fn origin_of(&self, id: &NativeId) -> Option<&Origin> {
        self.pending.get(id).map(|row| &row.origin)
    }

    /// The turn is named and the request is its own: it is shown from now on.
    pub(crate) fn publish(&mut self, id: &NativeId) -> Option<Interaction> {
        let row = self.pending.get_mut(id).filter(|row| row.stage == Stage::Tentative)?;
        row.stage = Stage::Published;
        Some(row.card.clone())
    }

    /// The turn that was named is not the request's: it leaves the table. `Some(true)` when the child had
    /// ended it already, so its call needs no reply.
    pub(crate) fn discard(&mut self, id: &NativeId) -> Option<bool> {
        let ended = self.pending.get(id).filter(|row| row.stage == Stage::Tentative)?.ended;
        let row = self.pending.remove(id)?;
        // A past round of this id, like one that ended (F1A3-01).
        self.retired.entry(id.clone()).or_default().insert(row.origin);
        Some(ended)
    }

    /// The child's end of a request, now that its card has been shown: the request is over.
    pub(crate) fn settle(&mut self, id: &NativeId) -> Resolution {
        if !self.pending.get(id).is_some_and(|row| row.stage == Stage::Published && row.ended) {
            return Resolution::Ignored;
        }
        self.retire(id)
    }

    /// Tests: every reception on the table, shown or not.
    #[cfg(test)]
    pub(crate) fn rows(&self) -> impl Iterator<Item = &Interaction> {
        self.pending.values().map(|row| &row.card)
    }

    fn retire(&mut self, id: &NativeId) -> Resolution {
        let Some(row) = self.pending.remove(id) else { return Resolution::Ignored; };
        self.retired.entry(id.clone()).or_default().insert(row.origin);
        Resolution::Resolved(row.card.request_id)
    }
}

pub(super) fn fits(prompt: &Prompt) -> bool {
    serde_json::to_vec(prompt).is_ok_and(|encoded| encoded.len() <= MAX_CARD_BYTES)
}
