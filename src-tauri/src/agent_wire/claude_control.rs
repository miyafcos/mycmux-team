//! Pending requests are private to one stream and turn. The native request id
//! never doubles as a screen id or a tool-use id.
use super::{
    claude_permission::Request,
    protocol::{Answer, AnswerSource, Notice, Prompt},
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

const INVALID: &str = "trial_claude_invalid_request";
const STALE: &str = "trial_claude_stale_request";
pub(super) const UNSAFE: &str = "trial_claude_unconfirmed_permission";
const LIMIT: &str = "trial_claude_request_limit";

#[derive(Default)]
pub(super) struct Controls {
    calls: BTreeMap<String, (String, Value)>,
    bytes: usize,
    seen: BTreeSet<String>,
    asked: BTreeSet<String>,
    answers: BTreeMap<String, bool>,
    pending: BTreeMap<Uuid, Request>,
    plan_accepted: bool,
}

impl Controls {
    pub(super) fn waiting(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(super) fn observe(&mut self, frame: &Value) -> Result<(), &'static str> {
        match frame["type"].as_str() {
            Some("assistant") => {
                for block in
                    frame["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_use")
                {
                    let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str()) else { continue };
                    if id.len() > 128 || name.len() > 128 {
                        continue;
                    }
                    let input = &block["input"];
                    if let Some((old_name, old_input)) = self.calls.get_mut(id) {
                        // A repeated id with different inputs cannot validate a later
                        // decision. Never silently replace an already displayed scope.
                        if old_name != name || old_input != input {
                            old_name.clear();
                            *old_input = Value::Null;
                        }
                        continue;
                    }
                    if self.calls.len() >= 1024 || !input.is_object() {
                        continue;
                    }
                    let Ok(encoded) = serde_json::to_vec(input) else { continue };
                    if encoded.len() > 128 * 1024 || encoded.len() > 16 * 1024 * 1024 - self.bytes {
                        continue;
                    }
                    self.bytes += encoded.len();
                    self.calls.insert(id.to_owned(), (name.to_owned(), input.clone()));
                }
            }
            Some("user") => {
                // A config/mode Read looks just like an auto-approved Write. Only a
                // positive contradiction with the actual reply proves a missing grant.
                for meta in frame["tool_result_meta"].as_array().into_iter().flatten() {
                    let decision = &meta["permission_decision"];
                    if decision["decision"] != "accept" {
                        continue;
                    }
                    let Some(id) = meta["id"].as_str() else { continue };
                    if self.answers.get(id) != Some(&true)
                        && (decision["source"] == "user_temporary" || self.asked.contains(id))
                    {
                        return Err(UNSAFE);
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn matches_call(&self, req: &Request) -> bool {
        self.calls.get(&req.tool_id).is_some_and(|(name, input)| name == &req.name && input == &req.input)
    }

    pub(super) fn offer(&mut self, frame: &Value, checked: bool) -> Result<Option<Notice>, &'static str> {
        // Never send an extra response for an id that is still waiting or was answered.
        if frame["request_id"].as_str().is_some_and(|id| self.seen.contains(id)) {
            return Ok(None);
        }
        if self.seen.len() >= 1024 {
            return Err(LIMIT);
        }
        let mut req = Request::read(frame, checked)?;
        self.seen.insert(req.id.clone());
        if self.pending.len() >= 64 || !self.asked.insert(req.tool_id.clone()) {
            return Err(LIMIT);
        }
        if !self.matches_call(&req) {
            req.unmatched()
        }
        let card = req.card.clone();
        self.pending.insert(card.request_id, req);
        Ok(Some(if matches!(card.prompt, Prompt::Question { .. }) {
            Notice::Question { request: card }
        } else {
            Notice::Approval { request: card }
        }))
    }

    pub(super) fn response(&self, card: Uuid, answer: &Answer) -> Result<Value, &'static str> {
        let req = self.pending.get(&card).ok_or(STALE)?;
        if !matches!(answer, Answer::Decline) && !self.matches_call(req) {
            return Err(STALE);
        }
        req.reply(answer)
    }

    pub(super) fn sent(&mut self, card: Uuid, answer: &Answer) -> Result<Notice, &'static str> {
        let request = self.pending.remove(&card).ok_or(STALE)?;
        let accepted = !matches!(answer, Answer::Decline);
        if accepted && request.name == "ExitPlanMode" {
            self.plan_accepted = true
        }
        self.answers.insert(request.tool_id, accepted);
        Ok(Notice::RequestResolved { request_id: card, source: Some(AnswerSource::LocalUi) })
    }

    pub(super) fn leave_plan(&mut self) -> bool {
        std::mem::take(&mut self.plan_accepted)
    }

    pub(super) fn cancel(&mut self, frame: &Value) -> Result<Vec<Notice>, &'static str> {
        let id = frame["request_id"].as_str().ok_or(INVALID)?;
        if !self.seen.contains(id) {
            return Err(INVALID);
        }
        let Some(card) = self.pending.iter().find_map(|(key, req)| (req.id == id).then_some(*key)) else {
            return Ok(vec![]);
        };
        self.pending.remove(&card);
        Ok(vec![Notice::RequestResolved { request_id: card, source: None }])
    }

    pub(super) fn expire(&mut self) -> Vec<Notice> {
        std::mem::take(&mut self.pending)
            .into_keys()
            .map(|request_id| Notice::RequestResolved { request_id, source: None })
            .collect()
    }
}
