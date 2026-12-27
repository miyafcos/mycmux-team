use super::*;
use serde_json::{json, Value};

fn said(id: &str, text: &str) -> Value {
    json!({"type": "user", "uuid": id, "message": {"role": "user", "content": text}})
}

fn replied(text: &str) -> Value {
    json!({"type": "assistant", "uuid": format!("a-{}", text.len()), "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}})
}

fn tool_result() -> Value {
    json!({"type": "user", "uuid": "t1", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "x", "content": "file body"}]}})
}

fn write(path: &Path, rows: &[Value]) {
    let text: String = rows.iter().map(|row| format!("{row}\n")).collect();
    std::fs::write(path, text).unwrap();
}

fn request(kind: &str) -> NameRequest {
    NameRequest { id: "talk".into(), agent_kind: kind.into(), cwd: "C:/work/hikari-movie/".into(), ..NameRequest::default() }
}

fn folder() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("talk.jsonl");
    (dir, path)
}

#[test]
fn wrappers_and_launcher_sentences_are_taken_off_and_pasted_text_stays() {
    let text = "[Image #1] [Image #12]\n<pasted_content id=\"a1\">\n国語の動画を直してください\n</pasted_content id=\"a1\">";
    assert_eq!(strip_wrappers(text), "国語の動画を直してください");
    // Single quotes, the older double quotes, and none where a shell dropped them.
    for path in ["'C:/a b/next.md'", "\"C:\\a b\\next.md\"", "C:\\a\\next.md"] {
        let text = format!("Handoff from previous session. Read {path} and continue from where it left off.");
        assert_eq!(strip_wrappers(&text), "", "{path}");
    }
    assert_eq!(strip_wrappers("Read '/tmp/new.md' and follow the instructions in it. 急ぎです"), "急ぎです");
}

#[test]
fn the_first_task_file_of_the_first_request_is_opened_however_it_is_worded() {
    for tail in ["を読んで進めて", "を読み込んで進めて", "を読み、全部実装して", "に沿って作って", "を直して"] {
        assert_eq!(spec_path(&format!("C:/work/spec.md {tail}")), Some("C:/work/spec.md"), "{tail}");
    }
    assert_eq!(spec_path("これは/work/first.md と /work/second.md"), Some("/work/first.md"));
    assert_eq!(spec_path("Read \"C:\\work\\a.md\" and continue"), Some("C:\\work\\a.md"));
    for path in [
        "//host/share/a.md",
        "\\\\host\\share\\a.md",
        "\\\\?\\C:\\work\\a.md",
        "docs/spec.md",
        "./spec.md",
        "https://example.com/a.md",
        "C:/work/.env.md",
        "C:/work/credentials/a.md",
        "C:/work/Token/a.md",
    ] {
        assert_eq!(spec_path(&format!("{path} を読んで")), None, "{path}");
    }
}

#[test]
fn an_unreadable_first_markdown_never_selects_the_second_file() {
    let (dir, path) = folder();
    let second = dir.path().join("second.md");
    std::fs::write(&second, "not part of this task").unwrap();
    for first in ["README.md", "メモ.MD", r"docs\first.md", r"\\host\share\first.md", "C:/work/token/first.md"] {
        let prompt = format!("{first} と {}", second.display());
        assert_eq!(spec_path(&prompt), None, "{first}");
        write(&path, &[said("u1", &prompt)]);
        assert!(row(request("claude"), Some(&path), false).spec_path.is_none());
    }
    let missing = dir.path().join("missing.md");
    let prompt = format!("{} と {}", missing.display(), second.display());
    write(&path, &[said("u1", &prompt)]);
    assert_eq!(row(request("claude"), Some(&path), false).spec_path.as_deref(), missing.to_str());
}

#[test]
fn a_record_gives_the_first_request_the_last_three_and_the_count() {
    let (_dir, path) = folder();
    write(&path, &[
        said("u1", "<pasted_content id=\"p\">\n北斗学院の請求書を作り直してください\n</pasted_content id=\"p\">"),
        replied("わかりました"),
        tool_result(),
        said("u2", "金額の欄を直して"),
        said("u3", "はい"),
        said("u4", "日付も直して"),
        said("u5", "宛名を確かめて"),
        said("u6", "PDF にして"),
    ]);
    let row = row(request("claude"), Some(&path), false);
    assert_eq!(row.first, "北斗学院の請求書を作り直してください");
    assert_eq!(row.recent, ["日付も直して", "宛名を確かめて", "PDF にして"]);
    assert_eq!(row.count, 6);
    assert_eq!(row.folder, "hikari-movie");
    assert!(!row.withheld);
    let sent = serde_json::to_string(&row).unwrap();
    assert!(!sent.contains("わかりました") && !sent.contains("file body"));
}

#[test]
fn a_short_conversation_does_not_repeat_its_first_request() {
    let (_dir, path) = folder();
    write(&path, &[said("u1", "国語の動画を見直して"), said("u2", "2 本目も")]);
    let row = row(request("claude"), Some(&path), false);
    assert_eq!((row.first.as_str(), row.recent.as_slice()), ("国語の動画を見直して", ["2 本目も".to_string()].as_slice()));
}

#[tokio::test]
async fn a_handoff_start_uses_the_task_file_and_the_next_request() {
    let (dir, path) = folder();
    let spec = dir.path().join("next.md");
    std::fs::write(&spec, format!("\u{feff}# 動画の直し\n{}", "本".repeat(1000))).unwrap();
    for quote in ["'", "\""] {
        let start = format!("Handoff from previous session. Read {quote}{}{quote} and continue from where it left off.", spec.display());
        write(&path, &[said("u1", &start), said("u2", "残りの 3 本を直して")]);
        let mut row = row(request("claude"), Some(&path), false);
        fill_specs(std::slice::from_mut(&mut row), Instant::now() + SPEC_WAIT, read_head).await;
        assert_eq!(row.first, "残りの 3 本を直して", "{quote}");
        assert!(row.recent.is_empty());
        assert!(row.spec.starts_with("# 動画の直し"));
        assert_eq!(row.spec.chars().count(), 300);
    }
}

#[test]
fn texts_are_cut_after_masking() {
    let (_dir, path) = folder();
    // Built here so no key-like string sits in the source.
    let secret = format!("sk-{}", "a1B2".repeat(12));
    let long = format!("{} {secret}", "あ".repeat(380));
    write(&path, &[said("u1", &long), said("u2", &"い".repeat(500)), said("u3", &format!("key {secret}"))]);
    let row = row(request("claude"), Some(&path), false);
    assert!(row.first.chars().count() <= 400);
    assert_eq!(row.recent[0].chars().count(), 200);
    let sent = serde_json::to_string(&row).unwrap();
    assert!(!sent.contains("sk-a1B2"), "{sent}");
}

#[test]
fn counting_goes_on_from_where_it_stopped() {
    let (_dir, path) = folder();
    write(&path, &[said("u1", "国語の動画を見直して"), said("u2", "次も")]);
    let first = row(request("claude"), Some(&path), true);
    assert_eq!((first.count, first.counted_to), (2, std::fs::metadata(&path).unwrap().len()));
    assert!(first.first.is_empty() && first.folder.is_empty());

    let mut grown = std::fs::read_to_string(&path).unwrap();
    grown.push_str(&format!("{}\n{{\"type\":\"user\"", said("u3", "もう 1 本")));
    std::fs::write(&path, &grown).unwrap();
    let next = NameRequest { count: first.count, counted_to: first.counted_to, text_at: first.text_at, ..request("claude") };
    let second = row(next, Some(&path), true);
    // The half-written last line waits for the next time.
    assert_eq!(second.count, 3);
    assert_eq!(second.counted_to, grown.rfind('\n').unwrap() as u64 + 1);

    write(&path, &[said("u9", "作り直した記録")]);
    let rewritten = row(NameRequest { count: 3, counted_to: second.counted_to, text_at: second.text_at, ..request("claude") }, Some(&path), true);
    assert_eq!(rewritten.count, 1);
}

#[test]
fn codex_writes_one_message_twice_and_it_counts_once() {
    let (_dir, path) = folder();
    let turn = |id: &str| json!({"type": "turn_context", "payload": {"turn_id": id}});
    let item = |text: &str| json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}});
    let event = |text: &str| json!({"type": "event_msg", "payload": {"type": "user_message", "message": text}});
    write(&path, &[
        item("# AGENTS.md instructions\n\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>"),
        turn("t1"), item("国語の動画を見直して"), event("国語の動画を見直して"),
        turn("t2"), item("2 本目もお願い"), event("2 本目もお願い"),
    ]);
    let row = row(request("codex"), Some(&path), false);
    assert_eq!(row.count, 2);
    assert_eq!(row.first, "国語の動画を見直して");
    assert_eq!(row.recent, ["2 本目もお願い"]);
}

#[test]
fn codex_counting_resumed_inside_a_turn_still_pairs_the_two_rows() {
    let (_dir, path) = folder();
    let item = |text: &str| json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}});
    let event = |text: &str| json!({"type": "event_msg", "payload": {"type": "user_message", "message": text}});
    // Long enough that the resumed reads cannot see where the turn started.
    let output = json!({"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c", "output": "x".repeat(PAIR_BYTES as usize)}});
    let mut rows = vec![json!({"type": "turn_context", "payload": {"turn_id": "t1"}}), item("国語の動画を見直して"), event("国語の動画を見直して"), output];
    let mut counted = NameRow::default();
    let mut count = |rows: &[Value]| {
        write(&path, rows);
        let next = NameRequest { count: counted.count, counted_to: counted.counted_to, text_at: counted.text_at, ..request("codex") };
        counted = row(next, Some(&path), true);
        counted.count
    };
    assert_eq!(count(&rows), 1);
    // Added while the reply is running: no new turn starts.
    rows.extend([item("字幕も直して"), event("字幕も直して")]);
    assert_eq!(count(&rows), 2);
    // Counted between the two rows of one message.
    rows.push(item("音も直して"));
    assert_eq!(count(&rows), 3);
    rows.push(event("音も直して"));
    assert_eq!(count(&rows), 3);
    // The same words sent again are another message.
    rows.extend([item("音も直して"), event("音も直して")]);
    assert_eq!(count(&rows), 4);
}

#[test]
fn grok_chunks_of_one_prompt_are_one_message() {
    let (_dir, path) = folder();
    let chunk = |event: &str, prompt: u32, text: &str| json!({"method": "session/update", "params": {"sessionId": "s",
        "_meta": {"eventId": event}, "update": {"sessionUpdate": "user_message_chunk", "_meta": {"promptIndex": prompt},
        "content": {"type": "text", "text": text}}}});
    write(&path, &[chunk("e1", 0, "国語の動画を "), chunk("e2", 0, "見直して"), chunk("e3", 1, "2 本目もお願い")]);
    let row = row(request("grok"), Some(&path), false);
    assert_eq!(row.count, 2);
    assert_eq!(row.first, "国語の動画を 見直して");
}

#[test]
fn a_cli_without_a_record_is_named_from_what_went_through_mycmux() {
    let passed = vec!["国語の動画を見直して".to_string(), "2 本目もお願い".to_string()];
    let row = row(NameRequest { passed, ..request("agy") }, None, false);
    assert_eq!(row.first, "国語の動画を見直して");
    assert_eq!(row.recent, ["2 本目もお願い"]);
    assert_eq!(row.count, 2);
}

#[test]
fn texts_without_a_record_are_counted_on_from_the_stored_count() {
    for text in ["国語の動画を見直して", "字幕もそろえて", "3 本目も", "音量も", "仕上げて", "もう一度見て", "書き出して"] {
        note_passed("terminal-without-record".into(), text, None, None, false);
    }
    let mut asked = NameRequest { session_id: "terminal-without-record".into(), ..request("agy") };
    add_passed(&mut asked);
    let first = row(asked, None, false);
    assert_eq!((first.count, first.counted_to), (7, 7));
    assert_eq!(first.first, "国語の動画を見直して");
    assert_eq!(first.recent, ["仕上げて", "もう一度見て", "書き出して"]);
    // The app started again: the notes are gone, the count goes on from what was stored.
    let again = NameRequest { passed: vec!["続きをお願いします".into()], count: 7, counted_to: 7, ..request("agy") };
    let second = row(again, None, true);
    assert_eq!((second.count, second.counted_to), (8, 1));
    let legacy = NameRequest { passed: vec!["続きの字幕を作って".into()], count: 1, counted_to: 1, ..request("agy") };
    let second = row(legacy, None, true);
    assert_eq!((second.count, second.counted_to), (2, 1));
}

#[tokio::test]
async fn the_only_request_can_be_a_child_launcher_pointing_to_a_task_file() {
    let (dir, path) = folder();
    let spec = dir.path().join("task.md");
    std::fs::write(&spec, "# 北斗学院の動画の字幕直し").unwrap();
    let launcher = format!("Read '{}' and follow the instructions in it.", spec.display());
    write(&path, &[said("u1", &launcher)]);
    let mut found = row(request("claude"), Some(&path), false);
    fill_specs(std::slice::from_mut(&mut found), Instant::now() + SPEC_WAIT, read_head).await;
    assert_eq!(found.count, 1);
    assert!(found.first.is_empty() && found.recent.is_empty() && !found.withheld);
    assert_eq!(found.spec, "# 北斗学院の動画の字幕直し");
}

#[tokio::test]
async fn a_launcher_without_other_text_keeps_its_hints_after_a_timeout() {
    let mut batch = materials(vec![NameRequest {
        passed: vec!["Read 'C:/work/task.md' and follow the instructions in it.".into()],
        label: "国語_動画".into(),
        ..request("agy")
    }], vec![], vec![], false);
    fill_specs(&mut batch.rows, Instant::now(), |_| panic!("expired read")).await;
    let row = &batch.rows[0];
    assert!(row.spec_timed_out && row.first.is_empty() && row.spec.is_empty());
    assert_eq!(row.label, "国語_動画");
    assert!(!serde_json::to_string(row).unwrap().contains("task.md"));
}

#[tokio::test]
async fn eight_spec_reads_share_one_deadline_and_keep_the_fast_results_in_order() {
    assert_eq!(SPEC_WAIT, Duration::from_secs(3));
    assert_eq!(MAX_SPEC_READS, 8);
    let requests = (0..8).map(|i| NameRequest {
        id: i.to_string(),
        passed: vec![format!("字幕を作って C:/work/{i}.md")],
        ..request("agy")
    }).collect();
    let mut batch = materials(requests, vec![], vec![], false);
    fill_specs(&mut batch.rows, Instant::now() + Duration::from_millis(500), |path| {
        if path.ends_with("0.md") {
            std::thread::sleep(Duration::from_millis(1200));
        }
        Some(format!("# {}", path.file_stem().unwrap().to_str().unwrap()))
    }).await;
    assert_eq!(batch.rows.len(), 8);
    for (i, row) in batch.rows.iter().enumerate() {
        assert_eq!(row.id, i.to_string());
        assert!(row.first.starts_with("字幕を作って"));
        assert_eq!(row.spec_timed_out, i == 0);
        assert_eq!(row.spec, if i == 0 { String::new() } else { format!("# {i}") });
    }
}

#[test]
fn the_last_request_time_survives_replies_and_a_count_saved_without_a_time() {
    let (_dir, path) = folder();
    let mut user = said("u1", "国語の動画を見直して");
    user["timestamp"] = json!("2024-01-01T00:00:00Z");
    let mut answer = replied("終わりました");
    answer["timestamp"] = json!("2024-01-01T04:00:00Z");
    write(&path, &[user, answer]);
    let first = row(request("claude"), Some(&path), true);
    assert_eq!(first.text_at, 1_704_067_200_000);
    let old = NameRequest { count: first.count, counted_to: first.counted_to, ..request("claude") };
    let recovered = row(old, Some(&path), true);
    assert_eq!((recovered.count, recovered.text_at), (1, first.text_at));
}

#[test]
fn current_name_registration_and_retry_reason_are_also_masked() {
    let value = format!("sk-{}", "a1B2".repeat(12));
    let asked = NameRequest {
        passed: vec!["動画の字幕を作って".into()],
        now: format!("現在 {value}"),
        command_label: format!("字幕_ {value}"),
        project: format!("登録 {value}"),
        redo: format!("前の答え {value}"),
        ..request("agy")
    };
    let sent = materials(vec![asked], vec![value.clone()], vec![value.clone()], false);
    let row = &sent.rows[0];
    assert!(row.command_label.starts_with("字幕_"));
    assert!(row.now.starts_with("現在") && row.project.starts_with("登録") && row.redo.starts_with("前の答え"));
    assert!(!serde_json::to_string(&sent).unwrap().contains(&value));
}

#[test]
fn records_and_cached_paths_are_scoped_to_the_account_even_for_equal_ids() {
    let dir = tempfile::tempdir().unwrap();
    let session = uuid::Uuid::new_v4().to_string();
    let find = |kind: &str, account: Option<&str>, id: &str| {
        assert_eq!(kind, "codex");
        assert_eq!(id, session);
        Ok(dir.path().join(account.unwrap()).join("talk.jsonl"))
    };
    for (account, text) in [("A", "国語の動画を直して"), ("B", "算数の動画を直して")] {
        let path = dir.path().join(account).join("talk.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        write(&path, &[json!({"type":"event_msg", "payload":{"type":"user_message","message":text}})]);
        let asked = NameRequest {
            agent_session_id: Some(session.clone()),
            account_id: Some(account.into()),
            ..request("codex")
        };
        assert_eq!(locate(&asked, &find), Some(path));
        let got = materials(vec![asked], vec![], vec![], false);
        assert_eq!(got.rows[0].first, text);
    }
}

#[test]
fn a_compressed_record_does_not_hide_the_later_plain_copy() {
    let (dir, path) = folder();
    let compressed = dir.path().join("talk.jsonl.zst");
    std::fs::write(&compressed, b"test").unwrap();
    let asked = NameRequest { agent_session_id: Some(uuid::Uuid::new_v4().to_string()), ..request("codex") };
    let find = |_: &str, _: Option<&str>, _: &str| {
        Ok(if path.is_file() { path.clone() } else { compressed.clone() })
    };
    assert_eq!(locate(&asked, &find), None);
    std::fs::write(&path, b"{}\n").unwrap();
    assert_eq!(locate(&asked, &find), Some(path.clone()));
}

#[test]
fn codex_reads_only_the_material_and_does_not_scan_for_a_session_title() {
    let (_dir, path) = folder();
    write(&path, &[json!({"type":"event_msg", "payload":{"type":"user_message","message":"字幕を直して"}})]);
    let asked = NameRequest { agent_session_id: Some(uuid::Uuid::new_v4().to_string()), ..request("codex") };
    assert_eq!(locate(&asked, |_, _, _| Ok(path.clone())), Some(path.clone()));
    let _ = row(asked.clone(), Some(&path), false);
    let direct = crate::transcript_io::bytes_read(&path);
    assert!(direct > 0);
    let _ = materials(vec![asked], vec![], vec![], false);
    assert_eq!(crate::transcript_io::bytes_read(&path), 2 * direct);
}

#[test]
fn a_reused_terminal_does_not_mix_gemini_with_other_clis_or_conversations() {
    let agy = NameRequest {
        session_id: "reused-terminal".into(), agent_session_id: Some("one".into()), account_id: Some("A".into()),
        ..request("agy")
    };
    let read = |mut asked: NameRequest| {
        add_passed(&mut asked);
        row(asked, None, false)
    };
    for next in [
        NameRequest { agent_kind: "codex".into(), ..agy.clone() },
        NameRequest { agent_session_id: Some("two".into()), ..agy.clone() },
        NameRequest { account_id: Some("B".into()), ..agy.clone() },
    ] {
        note_passed(agy.session_id.clone(), "国語の動画を見直して", None, None, true);
        // The conversation number can become known after the first message.
        assert_eq!(read(agy.clone()).count, 1);
        let got = read(next);
        assert!(got.first.is_empty() && got.recent.is_empty() && got.spec.is_empty());
        assert_eq!(got.count, 0);
        assert_eq!(read(agy.clone()).count, 0);
    }
    let direct = read(NameRequest { passed: vec!["国語の動画を見直して".into()], ..request("codex") });
    assert!(direct.first.is_empty() && direct.count == 0);
}

#[test]
fn a_new_gemini_conversation_can_send_before_the_next_poll() {
    let terminal = "gemini-fast-switch";
    for (id, text) in [("one", "国語の動画を直して"), ("two", "算数の動画を直して")] {
        note_passed(terminal.into(), text, Some(id.into()), None, false);
    }
    let mut asked = NameRequest {
        session_id: terminal.into(), agent_session_id: Some("two".into()), ..request("agy")
    };
    add_passed(&mut asked);
    let got = row(asked, None, false);
    assert_eq!(got.first, "算数の動画を直して");
    assert_eq!(got.count, 1);
}

#[test]
fn one_gemini_message_before_and_one_after_a_restart_are_two_in_total() {
    let terminal = "gemini-restart";
    let mut saved = NameRow::default();
    for (expected, text) in [(1, "国語の動画を見直して"), (2, "字幕を直してください")] {
        note_passed(terminal.into(), text, None, None, true);
        let previous_run = saved.passed_run.clone();
        // Poll twice per launch. The second poll must never count the same text again.
        for _ in 0..2 {
            let mut asked = NameRequest {
                session_id: terminal.into(), count: saved.count, counted_to: saved.counted_to,
                passed_run: saved.passed_run.clone(), ..request("agy")
            };
            add_passed(&mut asked);
            saved = row(asked, None, false);
            assert_eq!(saved.first, text);
            assert_eq!((saved.count, saved.counted_to), (expected, 1));
            assert_ne!(saved.passed_run, previous_run);
            assert!(saved.text_at > 0);
        }
    }
}
