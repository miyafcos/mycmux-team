#![allow(dead_code)]

#[path = "../src/agent_wire/core.rs"]
mod core;
#[path = "agent_wire_core/fake.rs"]
mod fake;
/// The wire source writes to the app's log, which this crate does not have.
mod diag {
    pub fn log(_: &str) {}
}

use crate::core::{codex_schema, journal::Journal, protocol::*, rpc};
use fake::Child;
use serde_json::{json, Value};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use tokio::io::{duplex, AsyncWriteExt, BufReader};
use uuid::Uuid;

#[tokio::test]
async fn c1fr_004_revocation_blocks_a_new_write_but_cannot_retract_a_complete_frame() {
    let current = Arc::new(AtomicBool::new(true));
    let (mut child, transport, flush) = Child::with_flush_gate();
    let frame = json!({"id": 514, "result": {"decision": "accept"}});
    let send = || {
        let permitted = current.clone();
        let writer = transport.clone();
        let reply = frame.clone();
        tokio::spawn(async move {
            writer.write_checked(&reply, |_, write| {
                if permitted.load(Ordering::SeqCst) {
                    Ok(write())
                } else {
                    Err(rpc::Failure::NotSent("approval changed".into()))
                }
            }).await
        })
    };
    let write = send();
    assert_eq!(child.read().await, frame);
    flush.wait_for_flush().await;
    assert!(!write.is_finished());
    current.store(false, Ordering::SeqCst);
    flush.allow_flush();
    write.await.unwrap().unwrap();

    assert!(matches!(send().await.unwrap(), Err(rpc::Failure::NotSent(_))));
    assert!(transport.failure().is_none());
    assert!(!child.receives_another_frame().await);
}

#[tokio::test]
async fn c1fr_014_invalid_utf8_cannot_become_a_valid_frame() {
    let (mut tx, rx) = duplex(256);
    tx.write_all(b"{\"method\":\"item/agentMessage/delta\",\"params\":{\"delta\":\"\xff\"}}\n")
        .await.unwrap();
    let result = rpc::read_frame(&mut BufReader::new(rx)).await;
    assert!(result.is_err(), "invalid UTF-8 was accepted as a Codex notice");
}

#[tokio::test]
async fn c1fr_014_eof_after_an_incomplete_line_is_not_clean_eof() {
    let (mut tx, rx) = duplex(256);
    tx.write_all(br#"{"method":"turn/started"}"#).await.unwrap();
    tx.shutdown().await.unwrap();
    assert_eq!(rpc::read_frame(&mut BufReader::new(rx)).await, Err("incomplete Codex frame"));
}

#[test]
fn c1r_020_unrecognized_approval_choice_cannot_grant_permission() {
    let request = json!({"threadId":"thread","turnId":"turn","itemId":"item",
        "command": "printf sample", "availableDecisions": ["accept", "invalid"]});
    let card = codex_schema::prompt("item/commandExecution/requestApproval", &request, vec![]).unwrap();
    assert!(codex_schema::answer(&card, Answer::Accept).is_err(),
        "unknown choice was treated as a known one-time decision");
}

#[test]
fn c1r_021_usage_preserves_values_above_javascript_integer_limit() {
    let usage = TokenUsage {
        total: TokenBreakdown {
            total_tokens: u64::MAX, input_tokens: Some(9_007_199_254_740_993),
            cached_input_tokens: Some(0), output_tokens: Some(0), reasoning_output_tokens: Some(0),
        },
        last: Some(TokenBreakdown {
            total_tokens: 0, input_tokens: Some(0), cached_input_tokens: Some(0),
            output_tokens: Some(0), reasoning_output_tokens: Some(0),
        }),
        model_context_window: Some(u64::MAX),
    };
    let json = serde_json::to_value(usage).unwrap();
    assert_eq!(json["total"]["totalTokens"], "18446744073709551615");
    assert_eq!(json["total"]["inputTokens"], "9007199254740993");
    assert_eq!(json["last"]["inputTokens"], "0");
    assert_eq!(json["modelContextWindow"], "18446744073709551615");
}

#[test]
fn c1f2r_017_item_position_advances_across_unrelated_notices() {
    let mut journal = Journal::new(Uuid::new_v4());
    let subscription = journal.subscription;
    let event = |sequence, notice| Event {
        generation: Uuid::nil(), subscription_id: Some(subscription), sequence,
        thread_id: Some("fixture-thread".into()), turn_id: Some("fixture-turn".into()),
        replay: false, notice,
    };
    journal.record(&event(1, Notice::MessageStarted { item_id: "body".into(), role: Role::Assistant }));
    journal.record(&event(2, Notice::MessageDelta { item_id: "body".into(), text: "first ".into() }));
    for sequence in 3..=131 {
        journal.record(&event(sequence, Notice::ToolProgress {
            item_id: "unrelated".into(), message: "working".into(),
        }));
    }
    journal.record(&event(132, Notice::MessageDelta { item_id: "body".into(), text: "second".into() }));
    let snapshot = journal.snapshot();
    assert_eq!(snapshot[0].text, "first second");
    assert_eq!(snapshot[0].sequence, 132, "snapshot position remained at the first fragment");
}

#[tokio::test]
async fn c1r_027_fixture_contains_only_the_checked_synthetic_frames() {
    let actual = include_str!("../../tests/fixtures/agent-wire/codex-0.171.0-text.jsonl");
    assert_eq!(actual, fake::FIXTURE_BYTES);
    let mut lines = BufReader::new(actual.as_bytes());
    let mut parsed = Vec::<Value>::new();
    while let Some(frame) = rpc::read_frame(&mut lines).await.unwrap() {
        parsed.push(frame);
    }
    assert_eq!(parsed, fake::fixture_frames());
}

#[path = "agent_wire_core/history_cases.rs"]
mod history_cases;
#[path = "agent_wire_core/ownership_cases.rs"]
mod ownership_cases;
#[path = "agent_wire_core/turn_cases.rs"]
mod turn_cases;

#[tokio::test]
async fn eof_holds_the_outcome_unknown_and_does_not_retry() {
    let (mut child, rpc) = Child::spawn();
    let sender = rpc.clone();
    let request = tokio::spawn(async move {
        sender.scoped_request("turn/start", json!({}), std::time::Duration::from_secs(5), std::convert::identity).await
    });
    assert_eq!(child.read().await["method"], "turn/start");
    child.write.shutdown().await.unwrap();
    assert!(matches!(request.await.unwrap(), Err(rpc::Failure::Unknown(_))));
    assert!(rpc.failure().is_some());
    assert!(matches!(rpc.write(&json!({"method":"fixture/no-replay"})).await,
        Err(rpc::Failure::Unknown(_))));
    assert!(!child.receives_another_frame().await);
}

#[tokio::test]
async fn a_timed_out_start_keeps_its_late_receipt_without_retransmitting() {
    let (mut child, rpc) = Child::spawn();
    let sender = rpc.clone();
    let delivered = Arc::new(tokio::sync::Notify::new());
    let applied = delivered.clone();
    let request = tokio::spawn(async move {
        sender.scoped_request("turn/start", json!({}), std::time::Duration::from_millis(30), move |reply| {
            assert_eq!(reply.as_ref().unwrap()["turn"]["id"], "fixture-turn");
            applied.notify_one();
            reply
        }).await
    });
    let frame = child.read().await;
    assert!(matches!(request.await.unwrap(), Err(rpc::Failure::TimedOut)));
    assert!(!child.receives_another_frame().await);
    child.send(json!({"id":frame["id"],"result":{"turn":{"id":"fixture-turn"}}})).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), delivered.notified()).await.unwrap();
    assert!(rpc.failure().is_none());
    assert!(!child.receives_another_frame().await);
}

#[test]
fn c1b_r032_plan_and_file_output_fragments_are_marked_as_appends() {
    for (method, kind) in [
        ("item/plan/delta", "planDelta"),
        ("item/fileChange/outputDelta", "fileOutputDelta"),
    ] {
        for text in ["first ", "second"] {
            let notice = codex_schema::stream_notice(method, &json!({"itemId":"sample","delta":text})).unwrap();
            let encoded = serde_json::to_value(notice).unwrap();
            assert_eq!(encoded, json!({"kind":kind,"itemId":"sample","text":text}));
        }
    }
}

#[tokio::test]
async fn a_partial_line_cannot_be_reused_or_resent() {
    let (mut child, rpc) = Child::with_capacity(8);
    let current = Arc::new(AtomicBool::new(true));
    let written = Arc::new(tokio::sync::Notify::new());
    let allowed = current.clone();
    let started = written.clone();
    let writer = rpc.clone();
    let send = tokio::spawn(async move {
        writer.write_checked(&json!({"method":"sample/message"}), |_, write| {
            if !allowed.load(Ordering::SeqCst) {
                return Err(rpc::Failure::NotSent("ticket revoked".into()));
            }
            let result = write();
            if matches!(result, std::task::Poll::Ready(Ok(n)) if n > 0) {
                started.notify_one();
            }
            Ok(result)
        }).await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), written.notified()).await.unwrap();
    current.store(false, Ordering::SeqCst);
    let mut prefix = [0; 8];
    child.prefix(&mut prefix).await;
    assert!(!prefix.contains(&b'\n'));
    assert!(matches!(send.await.unwrap(), Err(rpc::Failure::Unknown(_))));
    assert!(matches!(rpc.write(&json!({"method":"sample/again"})).await, Err(rpc::Failure::Unknown(_))));
    assert!(!child.receives_another_frame().await);
}

#[test]
fn verified_network_and_file_move_scope_are_visible_to_allow_once() {
    let command = json!({
        "threadId":"thread","turnId":"turn","itemId":"item",
        "networkApprovalContext":{"host":"preview.example.test","protocol":"https"},
        "availableDecisions":["accept","decline"]
    });
    let network = codex_schema::prompt("item/commandExecution/requestApproval", &command, vec![]).unwrap();
    assert!(codex_schema::answer(&network, Answer::Accept).is_ok());
    let file = json!({"threadId":"thread","turnId":"turn","itemId":"item"});
    let edit = FileEdit {
        path: "notes/sample.txt".into(),
        kind: json!({"type":"update","movePath":"notes/preview.txt"}),
        diff: "-old sample\n+new sample\n".into(),
    };
    let prompt = codex_schema::prompt("item/fileChange/requestApproval", &file, vec![edit.clone()]).unwrap();
    assert_eq!(serde_json::to_value(&prompt).unwrap()["changes"][0]["kind"]["movePath"], "notes/preview.txt");
    assert!(codex_schema::answer(&prompt, Answer::Accept).is_ok());
    let missing = FileEdit { kind: json!({"type":"update","movePath":""}), ..edit };
    let prompt = codex_schema::prompt("item/fileChange/requestApproval", &file, vec![missing]).unwrap();
    assert!(codex_schema::answer(&prompt, Answer::Accept).is_err());
}
