// Codex 0.177.4, captured against a local fixture server. Each entry contains the
// original consecutive frames from the preview (if any) or start through the
// request. Paths in these recordings are synthetic. Never run the command.
async fn replay_recordings(source: &str, method: &str, cases: usize, requests: usize) {
    let table: Value = serde_json::from_str(source).unwrap();
    let table = table.as_object().unwrap();
    assert_eq!(table.len(), cases);
    let mut seen = 0;
    for (name, steps) in table {
        let steps = steps.as_array().unwrap();
        let (seat, stream) = replay(steps[0]["frames"].as_array().unwrap()).await;
        let mut reader = BufReader::new(stream);
        let mut previous = None;
        for step in steps {
            let frames = step["frames"].as_array().unwrap();
            let request = frames.last().unwrap();
            assert_eq!(request["method"], method, "{name}");
            if let Some(old_id) = previous {
                for frame in frames {
                    reader.get_mut().write_all((frame.to_string() + "\n").as_bytes()).await.unwrap();
                }
                tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    while seat.shown_requests() == 0 { tokio::task::yield_now().await; }
                }).await.unwrap();
                assert_ne!(seat.the_card().request_id, old_id, "{name}");
                assert!(answer(&seat, old_id, Answer::Accept).await.is_err(), "{name}");
            }
            let current = seat.the_card();
            let card = json!(current);
            assert_eq!(card["itemId"], request["params"]["itemId"], "{name}");
            assert_eq!(card["canAccept"], step["canAccept"], "{name}");
            assert_eq!(step["canAccept"], true, "{name}");
            if method == FILE {
                let mut edits = frames[frames.len() - 3]["params"]["item"]["changes"].clone();
                for edit in edits.as_array_mut().unwrap() {
                    let kind = edit["kind"].as_object_mut().unwrap();
                    if let Some(path) = kind.remove("move_path") {
                        kind.insert("movePath".to_owned(), path);
                    }
                }
                assert_eq!(card["changes"], edits, "{name}");
            } else {
                assert_eq!(card["command"], request["params"]["command"], "{name}");
                assert_eq!(card["cwd"], request["params"]["cwd"], "{name}");
            }
            let decision = match step["answer"].as_str().unwrap() {
                "accept" => Answer::Accept,
                "decline" => Answer::Decline,
                _ => panic!("unexpected decision for {name}"),
            };
            answer(&seat, current.request_id, decision).await.unwrap();
            assert!(answer(&seat, current.request_id, Answer::Accept).await.is_err(), "{name}");
            let frame = tokio::time::timeout(std::time::Duration::from_secs(3), rpc::read_frame(&mut reader))
                .await.unwrap().unwrap().unwrap();
            assert_eq!(frame, json!({"id":request["id"],"result":{"decision":step["answer"]}}), "{name}");
            assert_eq!(seat.shown_requests(), 0, "{name}");
            previous = Some(current.request_id);
            seen += 1;
        }
        assert!(tokio::time::timeout(std::time::Duration::from_millis(35), rpc::read_frame(&mut reader))
            .await.is_err(), "duplicate response for {name}");
    }
    assert_eq!(seen, requests);
}

#[tokio::test]
async fn codex_177_recorded_file_changes() {
    replay_recordings(include_str!("files.json"), FILE, 38, 40).await;
}

include!("early_flush.rs");
