//! In-memory receipts for the existing WebView settings writer. The actual
//! field write, storage format and cross-window merge remain in syncedPersist.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, time::{Duration, Instant}};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum Operation {
    Open { id: String },
    Poll { id: String },
    Begin { id: String },
    Finish { id: String, result: Option<bool>, list: Option<Vec<Value>> },
}

#[derive(Serialize)]
pub(crate) struct Receipt<'a> {
    pub writer: &'a str,
    pub status: &'static str,
    pub value: Option<bool>,
    pub list: Option<&'a Vec<Value>>,
}

struct Edit {
    sender: String,
    deadline: Instant,
    result: Option<Result<bool, ()>>,
}

#[derive(Default)]
pub(crate) struct SettingsEdits {
    confirmed: Option<Vec<Value>>,
    requests: HashMap<String, Edit>,
    writing: Option<(String, String)>,
}

impl SettingsEdits {
    pub fn exchange<'a>(&'a mut self, caller: &str, writer: &'a str, op: Operation, now: Instant) -> Receipt<'a> {
        let mut answer = Receipt { writer, status: "waiting", value: None, list: None };
        match op {
            Operation::Open { id } => {
                // A delayed copy of a broadcast can never create an operation.
                if id.len() > 160 || self.requests.contains_key(&id) || self.requests.len() >= 256 {
                    answer.status = "failed";
                } else {
                    self.requests.insert(id, Edit { sender: caller.to_owned(),
                        deadline: now + Duration::from_secs(10), result: None });
                }
            }
            Operation::Poll { id } => {
                let Some(edit) = self.requests.get(&id).filter(|e| e.sender == caller) else {
                    answer.status = "failed"; return answer;
                };
                let started = self.writing.as_ref().is_some_and(|(active, _)| active == &id);
                if let Some(result) = edit.result {
                    answer.status = if result.is_ok() { "done" } else { "failed" };
                    answer.value = result.ok();
                    self.requests.remove(&id);
                } else if !started && now >= edit.deadline {
                    self.requests.remove(&id);
                    answer.status = "expired";
                }
            }
            Operation::Begin { id } => {
                let Some(edit) = self.requests.get(&id) else { return answer };
                if caller != writer || edit.result.is_some() { return answer; }
                let takeover = self.writing.as_ref().is_some_and(|(active, old)| active == &id && old != writer);
                if self.writing.is_some() && !takeover { return answer; }
                if now >= edit.deadline && !takeover { return answer; }
                self.writing = Some((id, writer.to_owned()));
                answer.status = "apply";
                answer.list = self.confirmed.as_ref();
            }
            Operation::Finish { id, result, list } => {
                if !self.writing.as_ref().is_some_and(|(active, owner)| active == &id && owner == caller) {
                    return answer;
                }
                // A former writer cannot replace the new owner's checkpoint.
                if caller != writer { return answer; }
                if let Some(edit) = self.requests.get_mut(&id) {
                    edit.result = Some(match (result, list) {
                        (Some(result), Some(list)) => {
                            self.confirmed = Some(list);
                            Ok(result)
                        }
                        _ => Err(()),
                    });
                }
                self.writing = None;
            }
        }
        answer
    }

    pub(crate) fn window_closed(&mut self, window: &str) {
        self.requests.retain(|_, edit| edit.sender != window);
        if self.writing.as_ref().is_some_and(|(id, _)| !self.requests.contains_key(id)) {
            self.writing = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn id() -> String { "sender/1".into() }
    #[test]
    fn a_confirmed_edit_survives_owner_change_and_a_delayed_reply() {
        let mut ledger = SettingsEdits::default();
        let start = Instant::now();
        ledger.exchange("peer", "main", Operation::Open { id: id() }, start);
        assert_eq!(ledger.exchange("main", "main", Operation::Begin { id: id() }, start).status, "apply");
        let fields = vec![json!({"name":"X","model":"sonnet"})];
        ledger.exchange("main", "main", Operation::Finish { id: id(), result: Some(true), list: Some(fields.clone()) }, start);
        ledger.window_closed("main");
        let later = start + Duration::from_secs(25);
        assert_eq!(ledger.exchange("peer", "child", Operation::Poll { id: id() }, later).value, Some(true));
        ledger.exchange("child", "child", Operation::Open { id: "child/1".into() }, later);
        let second = ledger.exchange("child", "child", Operation::Begin { id: "child/1".into() }, later);
        assert_eq!(second.list, Some(&fields));
    }

    #[test]
    fn expired_edit_cannot_start_and_admitted_edit_can_finish_after_deadline() {
        let mut ledger = SettingsEdits::default();
        let start = Instant::now();
        let late = start + Duration::from_secs(11);
        ledger.exchange("peer", "main", Operation::Open { id: id() }, start);
        assert_ne!(ledger.exchange("main", "main", Operation::Begin { id: id() }, late).status, "apply");
        assert_eq!(ledger.exchange("peer", "main", Operation::Poll { id: id() }, late).status, "expired");
        assert_ne!(ledger.exchange("main", "main", Operation::Begin { id: id() }, late).status, "apply");
        ledger.exchange("peer", "main", Operation::Open { id: id() }, start);
        assert_ne!(ledger.exchange("peer", "main", Operation::Begin { id: id() }, start).status, "apply");
        assert_eq!(ledger.exchange("main", "main", Operation::Begin { id: id() }, start).status, "apply");
        assert_eq!(ledger.exchange("peer", "main", Operation::Poll { id: id() }, late).status, "waiting");
        ledger.window_closed("main");
        assert_eq!(ledger.exchange("child", "child", Operation::Begin { id: id() }, late).status, "apply");
        ledger.exchange("main", "child", Operation::Finish { id: id(), result: Some(false), list: Some(vec![]) }, late);
        ledger.exchange("child", "child", Operation::Finish { id: id(), result: Some(true), list: Some(vec![]) }, late);
        assert_eq!(ledger.exchange("peer", "child", Operation::Poll { id: id() }, late).value, Some(true));
        assert_ne!(ledger.exchange("child", "child", Operation::Begin { id: id() }, late).status, "apply");
    }
}
