use super::*;

const COMMAND: &str = "item/commandExecution/requestApproval";
const FILE: &str = "item/fileChange/requestApproval";
const PATCH: &str = "item/fileChange/patchUpdated";

fn request() -> Value {
    json!({"threadId":"thread", "turnId":"turn", "itemId":"item", "startedAtMs":123})
}

fn command(extra: Value) -> Prompt {
    let mut params = request();
    params["command"] = json!("pwd");
    params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    prompt(COMMAND, &params, vec![]).expect("the user must still be able to decline")
}

fn allowed(card: &Prompt) {
    assert_eq!(serde_json::to_value(card).unwrap()["canAccept"], true);
    assert_eq!(answer(card, Answer::Accept).unwrap(), json!({"decision":"accept"}));
}

fn blocked(card: &Prompt) {
    assert_eq!(serde_json::to_value(card).unwrap()["canAccept"], false, "{card:?}");
    assert!(answer(card, Answer::Accept).is_err());
    assert_eq!(answer(card, Answer::Decline).unwrap(), json!({"decision":"decline"}));
}

fn patch() -> Value {
    let mut params = request();
    params.as_object_mut().unwrap().remove("startedAtMs");
    params["changes"] = json!([{"path":"a","kind":{"type":"update"},"diff":"+b"}]);
    params
}

fn changes(params: &Value) -> Vec<FileEdit> {
    let Notice::FileChange { changes, .. } = stream_notice(PATCH, params).unwrap() else { panic!() };
    changes
}

#[test]
fn empty_hidden_scope_fields_are_not_an_omission() {
    for key in ["environmentId", "approvalId"] {
        blocked(&command(json!({(key):""})));
        allowed(&command(json!({(key):null})));
    }
    for value in [json!(""), Value::Null] {
        let mut params = request();
        params["grantRoot"] = value.clone();
        let card = prompt(FILE, &params, changes(&patch())).unwrap();
        if value.is_null() { allowed(&card); } else { blocked(&card); }
    }
}

#[test]
fn current_and_older_requests_can_be_accepted_once() {
    for old in [false, true] {
        let mut params = request();
        if old { params.as_object_mut().unwrap().remove("startedAtMs"); }
        allowed(&prompt(FILE, &params, changes(&patch())).unwrap());
        params["command"] = json!("pwd");
        allowed(&prompt(COMMAND, &params, vec![]).unwrap());
    }
    allowed(&command(json!({"command":null, "networkApprovalContext":{"host":"example.test","protocol":"https"}})));
}

#[test]
fn known_actions_and_policy_alternatives_are_shown_but_never_applied() {
    let details = json!({
        "commandActions":[
            {"type":"read","command":"cat a","name":"a","path":"/a"},
            {"type":"listFiles","command":"ls","path":null},
            {"type":"search","command":"grep a","path":"/tmp","query":"a"},
            {"type":"unknown","command":"pwd"}
        ],
        "availableDecisions":["accept","decline","cancel","acceptForSession",
            {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pwd"]}},
            {"applyNetworkPolicyAmendment":{"network_policy_amendment":{"host":"example.test","action":"deny"}}}],
        "proposedExecpolicyAmendment":["pwd"],
        "proposedNetworkPolicyAmendments":[{"host":"example.test","action":"allow"}]
    });
    let card = command(details.clone());
    allowed(&card);
    assert_eq!(serde_json::to_value(&card).unwrap()["approvalDetails"], details);
}

#[test]
fn unknown_command_fields_and_additional_access_are_decline_only() {
    for extra in [
        json!({"unknown":null}), json!({"environmentId":"remote"}), json!({"approvalId":"other"}),
        json!({"kind":"writeStdin"}), json!({"kind":"humanCommand"}), json!({"kind":null}),
        json!({"startedAtMs":"now"}), json!({"threadId":0}), json!({"command":""}),
        json!({"additionalPermissions":{"network":{}}}), json!({"availableDecisions":["acceptForSession"]}),
        json!({"networkApprovalContext":{"host":"example.test","protocol":"https","more":true}}),
        json!({"networkApprovalContext":{"host":"example.test","protocol":"other"}}),
        json!({"networkApprovalContext":{"host":"example.test"}})
    ] {
        blocked(&command(extra));
    }
    for key in ["threadId", "turnId", "itemId"] {
        let mut params = request();
        params.as_object_mut().unwrap().remove(key);
        params["command"] = json!("pwd");
        blocked(&prompt(COMMAND, &params, vec![]).unwrap());
    }
}

#[test]
fn command_action_and_amendment_objects_are_checked_before_projection() {
    for extra in [
        json!({"commandActions":[{"type":"unknown","command":"pwd","more":null}]}),
        json!({"commandActions":[{"type":"new","command":"pwd"}]}),
        json!({"commandActions":[{"type":"read","command":"cat","name":"a"}]}),
        json!({"commandActions":[{"type":"search","command":"grep","query":0}]}),
        json!({"proposedExecpolicyAmendment":["pwd",3]}),
        json!({"proposedNetworkPolicyAmendments":[{"host":"example.test","action":"new"}]}),
        json!({"proposedNetworkPolicyAmendments":[{"host":"example.test","action":"allow","scope":true}]}),
        json!({"availableDecisions":["accept", {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":[],"more":0}}]}),
        json!({"availableDecisions":["accept", {"applyNetworkPolicyAmendment":{"network_policy_amendment":{"host":"h"}}}]}),
        json!({"availableDecisions":["accept","new"]})
    ] {
        blocked(&command(extra));
    }
}

#[test]
fn invalid_file_scope_and_unknown_fields_keep_decline_available() {
    for (key, value) in [
        ("grantRoot", json!("/")), ("grantRoot", json!(false)), ("reason", json!({})),
        ("other", Value::Null), ("startedAtMs", json!(1.5)), ("turnId", json!(""))
    ] {
        let mut params = request();
        params[key] = value;
        blocked(&prompt(FILE, &params, changes(&patch())).expect("decline is available"));
    }
}

#[test]
fn both_move_spellings_show_one_destination_and_double_keys_are_rejected() {
    for key in ["move_path", "movePath"] {
        for destination in [json!("b"), Value::Null] {
            let mut params = patch();
            params["changes"][0]["kind"][key] = destination.clone();
            let edits = changes(&params);
            assert_eq!(edits.len(), 1);
            assert_eq!(edits[0].kind.get("movePath"), Some(&destination));
            allowed(&prompt(FILE, &request(), edits).unwrap());
        }
    }
    let mut params = patch();
    params["changes"][0]["kind"] = json!({"type":"update","move_path":null,"movePath":null});
    assert!(changes(&params).is_empty());
}

#[test]
fn one_unknown_or_oversize_edit_invalidates_the_whole_patch() {
    let mut unknown = patch();
    unknown["changes"].as_array_mut().unwrap().push(json!({"path":"b","kind":{"type":"add"},"diff":"+a","extra":0}));
    assert!(changes(&unknown).is_empty());
    for (key, value) in [
        ("new", json!(0)), ("threadId", Value::Null), ("turnId", json!(1)),
        ("changes", json!([])), ("changes", json!([{"path":"b","kind":{"type":"delete"},"diff":"x".repeat(128*1024)}]))
    ] {
        let mut params = patch();
        params[key] = value;
        blocked(&prompt(FILE, &request(), changes(&params)).unwrap());
    }
    for kind in [
        json!({"type":"add","move_path":null}), json!({"type":"update","move_path":false}),
        json!({"type":"rename"}), json!({"type":"update","extra":true})
    ] {
        let mut params = patch();
        params["changes"][0]["kind"] = kind;
        assert!(changes(&params).is_empty());
    }
}
