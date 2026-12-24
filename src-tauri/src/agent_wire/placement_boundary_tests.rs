use super::*;
use serde_json::json;

fn fragment(name: &str) -> WindowFragment {
    WindowFragment {
        window_label: "main".into(),
        workspaces: vec![json!({
            "id": "test-workspace", "name": name,
            "panes": [{"pane_id":"test-place", "tabs":[
                {"tab_id":"test-tab", "session_id":"test-pty", "type":"terminal"}
            ]}]
        })],
        ..Default::default()
    }
}

use crate::agent_wire::{Coordinator, PlacementRef, Trial};
use uuid::Uuid;

fn registry() -> (tempfile::TempDir, WindowRegistry) {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), b"1\n").unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_path_buf()));
    let registry = WindowRegistry::new().with_agent_wire(Coordinator::from_boot(&trial));
    (runtime, registry)
}

fn current(registry: &WindowRegistry, proof: Uuid) -> PlacementRef {
    registry.wire_document_placement("main", None, proof).unwrap()
}

fn publish(registry: &WindowRegistry, name: &str, proof: Uuid, sequence: u64) {
    let fragment = fragment(name);
    registry.publish_wire_document_fragment(fragment.clone(), fragment, None, proof, sequence).unwrap();
}

fn stale_attempt(
    registry: &WindowRegistry, document: Uuid, sequence: u64, subscription: PlacementRef,
) -> (usize, usize) {
    let stale = fragment("Superseded");
    let accepted = registry.publish_wire_document_fragment(stale.clone(), stale, None, document, sequence).is_ok();
    let deliveries = registry.agent_wire().unwrap().recipient_is_current("main", subscription);
    (usize::from(accepted), usize::from(deliveries))
}

#[test]
fn c2b_acceptance_rejects_unmarked_layout_without_a_document() {
    let (_runtime, registry) = registry();
    let accepted = registry.publish_live_fragment(fragment("unmarked"), None);
    let changed = registry.fragment("main").is_some();
    assert_eq!((accepted, changed), (false, false));

    let document = registry.issue_wire_document("main").unwrap();
    publish(&registry, "registered", document, 1);
    assert!(!registry.publish_live_fragment(fragment("late_unmarked"), None));
    let current = registry.fragment("main").unwrap();
    assert_eq!(current.workspaces[0]["name"], "registered");
}

#[test]
fn delayed_publication_from_reloaded_document_cannot_commit_or_reach_old_recipient() {
    let (_runtime, registry) = registry();
    let old_document = registry.issue_wire_document("main").unwrap();
    publish(&registry, "Before reload", old_document, 1);
    let old_subscription = current(&registry, old_document);
    registry.begin_close_intent_document("main");
    let new_document = registry.issue_wire_document("main").unwrap();
    assert_ne!(old_document, new_document);
    publish(&registry, "After reload", new_document, 1);
    assert_eq!(stale_attempt(&registry, old_document, 2, old_subscription), (0, 0));
    assert!(registry.wire_document_placement("main", None, old_document).is_none());
    assert_eq!(registry.fragment("main").unwrap().workspaces[0]["name"], "After reload");
}

#[test]
fn delayed_publication_in_same_document_cannot_commit_or_reach_superseded_recipient() {
    let (_runtime, registry) = registry();
    let document = registry.issue_wire_document("main").unwrap();
    publish(&registry, "First", document, 1);
    let old_subscription = current(&registry, document);
    let mut third = fragment("Third");
    third.workspaces[0]["panes"][0]["tabs"].as_array_mut().unwrap()
        .push(json!({"tab_id":"test-tab-2", "session_id":"test-pty-2", "type":"terminal"}));
    registry.publish_wire_document_fragment(third.clone(), third, None, document, 3).unwrap();
    assert_eq!(stale_attempt(&registry, document, 2, old_subscription), (0, 0));
    assert_ne!(current(&registry, document), old_subscription);
    assert_eq!(registry.fragment("main").unwrap().workspaces[0]["name"], "Third");
}

#[test]
fn a_renamed_workspace_keeps_its_recipient_but_not_a_delayed_publication() {
    let (_runtime, registry) = registry();
    let document = registry.issue_wire_document("main").unwrap();
    publish(&registry, "First", document, 1);
    let subscription = current(&registry, document);
    publish(&registry, "Third", document, 3);
    assert_eq!(stale_attempt(&registry, document, 2, subscription), (0, 1));
    assert_eq!(current(&registry, document), subscription);
    assert_eq!(registry.fragment("main").unwrap().workspaces[0]["name"], "Third");
}
