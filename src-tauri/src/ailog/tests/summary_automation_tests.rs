use crate::ai::{AiConfig, AiProvider};
use std::sync::atomic::AtomicUsize;

fn ready() -> Result<AiConfig, &'static str> {
    Ok(AiConfig::default())
}

#[test]
fn human_messages_drive_newest_first_selection_and_local_day_survives_reopen() {
    let (_dir, db) = waiting_sessions(45);
    {
        let conn = crate::ailog::open_db(&db).unwrap();
        conn.execute("UPDATE session SET user_msg_count=1,turn_count=480 WHERE session_id='s44'", []).unwrap();
        conn.execute("UPDATE session SET user_msg_count=2 WHERE session_id='s43'", []).unwrap();
        conn.execute("UPDATE session SET turn_count=1 WHERE session_id='s42'", []).unwrap();
        assert_eq!(pending_count(&conn, false, ALL_RANGE).unwrap(), 43);
        assert_eq!(fetch_pending(&conn, 1, false, ALL_RANGE, &HashSet::new()).unwrap()[0].session_id, "s42");
    }
    let report = run_over(&db, ready, |input, _, _, _| answer(input));
    assert_eq!((report.sessions_done, report.sessions_remaining), (40, 3));
    assert_eq!(report.stop_reason.as_deref(), Some(DAILY_LIMIT_MESSAGE));
    let again = run_over(&db, ready, |_, _, _, _| panic!("second window exceeded today's limit"));
    assert_eq!(again.sessions_done, 0);
    let conn = crate::ailog::open_db(&db).unwrap();
    let next_day = chrono::Local::now().date_naive().succ_opt().unwrap();
    assert!(reserve_summary(&conn, next_day).unwrap());
    assert_eq!(summary_rows(&db), 40);
}

#[test]
fn two_connections_can_only_take_one_last_slot_on_the_same_date() {
    let (_dir, db) = waiting_sessions(0);
    let day = chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    let first = crate::ailog::open_db(&db).unwrap();
    let second = crate::ailog::open_db(&db).unwrap();
    for _ in 0..39 {
        assert!(reserve_summary(&first, day).unwrap());
    }
    let won = std::thread::scope(|scope| {
        let a = scope.spawn(move || reserve_summary(&first, day).unwrap());
        let b = scope.spawn(move || reserve_summary(&second, day).unwrap());
        usize::from(a.join().unwrap()) + usize::from(b.join().unwrap())
    });
    assert_eq!(won, 1);
}

#[test]
fn absent_sources_and_unmaskable_material_skip_only_their_session() {
    let (dir, db) = waiting_sessions(4);
    let conn = crate::ailog::open_db(&db).unwrap();
    conn.execute("UPDATE source_file SET path='missing.jsonl' WHERE session_id='s3'", []).unwrap();
    conn.execute("DELETE FROM source_file WHERE session_id='s2'", []).unwrap();
    fs::write(dir.path().join("s1.jsonl"), r#"{"type":"user","message":{"content":"creds: {password: *toy}"}}"#).unwrap();
    let report = run_over(&db, ready, |input, _, _, _| {
        assert_eq!(input.id, "s0");
        answer(input)
    });
    assert_eq!((report.sessions_skipped, report.sessions_done), (3, 1));
    assert_eq!(summary_rows(&db), 1);
    assert!(report.errors.is_empty());
    assert_eq!(report.stop_reason, None);
}

#[test]
fn usage_and_settings_are_checked_again_before_each_send() {
    let (_dir, db) = waiting_sessions(4);
    let checks = AtomicUsize::new(0);
    let report = run_over(&db, || {
        if checks.fetch_add(1, Ordering::SeqCst) == 0 { ready() } else { Err("quota") }
    }, |input, _, _, _| answer(input));
    assert_eq!(checks.load(Ordering::SeqCst), 2);
    assert_eq!((report.sessions_done, report.sessions_remaining), (1, 3));
    assert_eq!(report.stop_reason.as_deref(), Some("quota"));
    let stopped = run_over(&db, || Err("unknown"), |_, _, _, _| panic!("before first send"));
    assert_eq!(stopped.stop_reason.as_deref(), Some("unknown"));
    assert_eq!(summary_rows(&db), 1);
}

#[test]
fn completed_or_claimed_after_selection_is_not_sent_again() {
    let (_dir, db) = waiting_sessions(3);
    let registry = SessionSummaryRegistry::default();
    let _busy = try_claim_session(&registry, "codex", "s1").unwrap();
    let report = run_summarize_blocking(
        db.clone(), 50, false, ALL_RANGE, ready, Arc::new(AtomicBool::new(false)),
        ChildRegistry::default(), registry, None,
        |input, _, _, _| {
            assert_eq!(input.id, "s2");
            let mut conn = crate::ailog::open_db(&db).unwrap();
            save_summary_for_writer_test(&mut conn, "codex", "s0", true).unwrap();
            answer(input)
        },
    ).unwrap();
    assert_eq!(report.sessions_done, 1);
    assert_eq!(summary_rows(&db), 2);
}

#[test]
fn single_manual_summary_ignores_batch_budget_and_rechecks_saved_result() {
    let (_dir, db) = waiting_sessions(1);
    let mut conn = crate::ailog::open_db(&db).unwrap();
    let day = chrono::Local::now().date_naive();
    for _ in 0..40 {
        assert!(reserve_summary(&conn, day).unwrap());
    }
    let run = |conn: &mut Connection| summarize_one_blocking(
        conn, "codex", "s0", ready, |input, _, _, _| answer(input),
    );
    run(&mut conn).unwrap();
    summarize_one_blocking(&mut conn, "codex", "s0", ready, |_, _, _, _| panic!("duplicate")).unwrap();
    assert_eq!(summary_rows(&db), 1);
    assert!(!reserve_summary(&conn, day).unwrap());
}

#[test]
fn measured_one_process_and_reserve_are_checked_by_provider() {
    for provider in [AiProvider::Codex, AiProvider::ClaudeCode] {
        let bytes = cli_bytes(provider);
        assert!(check_memory(provider, true, bytes + 512 * MIB).is_ok());
        assert!(check_memory(provider, true, bytes + 512 * MIB - 1).is_err());
        assert!(check_memory(provider, false, bytes).is_ok());
        assert!(check_memory(provider, false, bytes - 1).is_err());
    }
}

#[test]
fn all_prompt_sources_are_masked_before_shortening() {
    let (dir, db) = waiting_sessions(1);
    let conn = crate::ailog::open_db(&db).unwrap();
    let path = dir.path().join("s0.jsonl");
    let tool = "password=demo-command";
    let records = [
        serde_json::json!({"type":"user","message":{"content":format!("{} password=demo-message", "x".repeat(480))}}),
        serde_json::json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Bash","input":{"command":tool}}]}}),
        serde_json::json!({"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"tool_use_id":"a","content":"password=demo-error"}]}}),
        serde_json::json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"b","name":"Bash","input":{"command":tool}},{"type":"text","text":"password=demo-reply"}]}}),
    ];
    fs::write(path, records.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    conn.execute("UPDATE session SET ai_title='password=demo-title'", []).unwrap();
    conn.execute("INSERT INTO file_touch(kind,session_id,path,edit_count) VALUES ('codex','s0','password=demo-file',4)", []).unwrap();
    conn.execute("INSERT INTO tool_event(kind,session_id,name,seq,ts) VALUES ('codex','s0','password=demo-tool',1,1)", []).unwrap();
    let session = fetch_pending(&conn, 1, false, ALL_RANGE, &HashSet::new()).unwrap().remove(0);
    let input = build_input(&conn, &session).unwrap();
    assert!(!input.material.contains("demo-"));
    for heading in ["ユーザー発話", "エラー tool_result", "失敗後に再実行された Bash", "最終アシスタントメッセージ", "補足タイトル", "ツール統計", "3回以上編集したファイル"] {
        assert!(input.material.contains(heading), "{heading}");
    }
    let key = ["sk-ant-", "fake-reply-token"].concat();
    let message = format!("{} {key}", "x".repeat(487));
    let line = serde_json::json!({"type":"user","message":{"content":message}});
    fs::write(dir.path().join("s0.jsonl"), line.to_string()).unwrap();
    let material = build_input(&conn, &session).unwrap().material;
    assert!(!material.contains("sk-ant-"));
}

#[test]
fn both_clis_supply_per_session_usage_and_a_failed_reply_never_becomes_an_error_detail() {
    let (_dir, db) = waiting_sessions(2);
    let report = run_over(&db, ready, |input, _, _, _| {
        let raw = answer(input)?.text;
        if input.id == "s1" {
            let event = serde_json::json!({"type":"item.completed","item":{"type":"agent_message","text":raw}});
            let end = r#"{"type":"turn.completed","usage":{"input_tokens":123,"cached_input_tokens":31,"output_tokens":17}}"#;
            parse_cli(AiProvider::Codex, &format!("{event}\n{end}"))
        } else {
            let reply = serde_json::json!({"type":"result","result":"private bad output","usage":{"input_tokens":20,"cache_creation_input_tokens":4,"cache_read_input_tokens":3,"output_tokens":5}});
            parse_cli(AiProvider::ClaudeCode, &reply.to_string())
        }
    });
    assert_eq!((report.sessions_done, report.input_tokens, report.output_tokens), (1, 150, 22));
    let conn = crate::ailog::open_db(&db).unwrap();
    let saved = |id: &str| conn.query_row(
        "SELECT input_tokens,output_tokens,parse_error FROM summary WHERE session_id=?1",
        [id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<String>>(2)?))
    ).unwrap();
    assert_eq!(saved("s1"), (123, 17, None));
    assert_eq!(saved("s0"), (27, 5, Some("parse".into())));
    assert!(crate::ailog::query::session_detail(&conn, "codex", "s0").unwrap().summary.is_none());
    assert!(crate::ailog::query::session_detail(&conn, "codex", "s1").unwrap().summary.is_some());
    assert!(!report.errors.join("").contains("private"));
    let later = run_over(&db, ready, |_,_,_,_| panic!("already processed"));
    assert_eq!((later.input_tokens, later.output_tokens), (0, 0));
}

#[test]
fn codex_reconnect_keeps_the_completed_summary_and_its_usage() {
    let (_dir, db) = waiting_sessions(1);
    let notice = r#"{"type":"error","message":"reconnecting"}"#;
    let end = r#"{"type":"turn.completed","usage":{"input_tokens":31,"output_tokens":7}}"#;
    let report = run_over(&db, ready, |input, _, _, _| {
        let answer = answer(input)?.text;
        let event = serde_json::json!({"type":"item.completed","item":{"type":"agent_message","text":answer}});
        parse_cli(AiProvider::Codex, &format!("{notice}\n{event}\n{end}"))
    });
    assert_eq!((report.sessions_done, report.input_tokens, report.output_tokens), (1, 31, 7));
    let conn = crate::ailog::open_db(&db).unwrap();
    let saved: (i64, i64) = conn.query_row(
        "SELECT input_tokens,output_tokens FROM summary WHERE session_id='s0' AND parse_error IS NULL",
        [], |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(saved, (31, 7));
}

#[test]
fn codex_reconnect_still_requires_an_answer_and_a_successful_turn() {
    let notice = r#"{"type":"error","message":"reconnecting"}"#;
    let item = r#"{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}"#;
    let end = r#"{"type":"turn.completed","usage":{"input_tokens":31,"output_tokens":7}}"#;
    let failed = r#"{"type":"turn.failed"}"#;
    for events in [
        format!("{notice}\n{item}"),
        format!("{notice}\n{end}"),
        format!("{notice}\n{item}\n{failed}\n{end}"),
    ] {
        assert_eq!(parse_cli(AiProvider::Codex, &events).unwrap_err(), Failure::Exit(None));
    }
}

#[test]
fn summary_command_uses_only_the_dedicated_directory_and_structured_output() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("AGENTS.md"), "unused").unwrap();
    let cwd = summary_directory(dir.path()).unwrap();
    assert_eq!(cwd, dir.path().join("ai-cwd"));
    assert_eq!(fs::read_dir(&cwd).unwrap().count(), 0);
    for provider in [AiProvider::ClaudeCode, AiProvider::Codex] {
        let args = summary_args(&AiConfig { provider, ..Default::default() });
        if provider == AiProvider::ClaudeCode {
            assert!(args.windows(2).any(|a| a[0] == "--output-format" && a[1] == "json"));
        } else {
            assert!(args.iter().any(|a| a == "--json"));
            assert_eq!(args.last().unwrap(), "-");
        }
    }
    fs::write(cwd.join("CLAUDE.md"), "unexpected instructions").unwrap();
    assert!(summary_directory(dir.path()).is_err());
}

#[cfg(unix)]
fn fake_cli(script: &str) -> Command {
    use std::process::Stdio;
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", script]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd
}

#[cfg(unix)]
#[test]
fn timeout_includes_blocked_stdin_and_the_next_session_runs() {
    assert_eq!(SESSION_TIMEOUT, Duration::from_secs(120));
    let (_dir, db) = waiting_sessions(2);
    let report = run_over(&db, ready, |input, _, cancel, children| {
        if input.id == "s1" {
            let result = run_cli(fake_cli("sleep 5"), "x".repeat(2 * 1024 * 1024), cancel, children, Duration::from_millis(150));
            assert!(matches!(result, Err(Failure::Timeout)));
            assert!(children.lock().unwrap().is_empty());
            return Err(Failure::Timeout);
        }
        answer(input)
    });
    assert_eq!((report.sessions_done, report.errors.len()), (1, 1));
    let conn = crate::ailog::open_db(&db).unwrap();
    let kind: String = conn.query_row("SELECT error_kind FROM summary WHERE session_id='s1'", [], |r| r.get(0)).unwrap();
    assert_eq!(kind, "timeout");
}

#[cfg(unix)]
#[test]
fn cancelling_while_writing_and_a_noisy_exit_leave_no_child_or_stderr() {
    let children = ChildRegistry::default();
    let cancel = AtomicBool::new(false);
    let started = Instant::now();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| run_cli(fake_cli("sleep 5"), "x".repeat(2 * 1024 * 1024), &cancel, &children, Duration::from_secs(4)));
        while children.lock().unwrap().is_empty() && started.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!children.lock().unwrap().is_empty());
        cancel.store(true, Ordering::SeqCst);
        assert!(matches!(worker.join().unwrap(), Err(Failure::Cancelled)));
    });
    assert!(children.lock().unwrap().is_empty());
    cancel.store(false, Ordering::SeqCst);
    let result = run_cli(fake_cli("cat >/dev/null; echo private-message >&2; exit 7"), "request".into(), &cancel, &children, Duration::from_secs(3));
    assert!(matches!(result, Err(Failure::Exit(Some(7)))));
    assert!(children.lock().unwrap().is_empty());
}

#[test]
fn rollout_and_chunked_sources_mask_complete_messages_and_fail_closed() {
    let (dir, db) = waiting_sessions(1);
    let conn = crate::ailog::open_db(&db).unwrap();
    let mut session = fetch_pending(&conn, 1, false, ALL_RANGE, &HashSet::new()).unwrap().remove(0);
    let path = dir.path().join("s0.jsonl");
    let rollout = [
        serde_json::json!({"type":"session_meta","payload":{"id":"s0"}}),
        serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"api_key=fake-prompt"}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"password=fake-answer"}]}}),
        serde_json::json!({"type":"response_item","payload":{"type":"function_call_output","is_error":true,"output":"Error: password=fake-error"}}),
    ];
    fs::write(&path, rollout.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    let material = build_input(&conn, &session).unwrap().material;
    assert!(material.contains("ユーザー発話") && material.contains("エラー tool_result"));
    assert!(!material.contains("fake-"));

    session.kind = crate::ailog::KIND_GROK.into();
    let chunk = |text: &str| serde_json::json!({
        "method":"session/update",
        "params":{"sessionId":"s0","update":{"sessionUpdate":"user_message_chunk",
            "_meta":{"promptIndex":1},"content":{"type":"text","text":text}}}
    }).to_string();
    fs::write(&path, format!("{}\n{}", chunk("pass"), chunk("word=fake-chunk"))).unwrap();
    let material = build_input(&conn, &session).unwrap().material;
    assert!(material.contains("ユーザー発話"));
    assert!(!material.contains("fake-chunk"));
    session.ai_title = Some("creds: {password: *toy}".into());
    assert_eq!(build_input(&conn, &session).unwrap_err(), MASK_FAILED);
}

#[test]
fn summary_login_is_not_replaced_by_inherited_billing_or_endpoint_overrides() {
    for name in ["anthropic_api_key", "ANTHROPIC_BASE_URL", "openai_api_key", "OPENAI_BASE_URL",
                 "CODEX_API_KEY", "CLAUDE_CONFIG_DIR", "Claude_Code_Use_Bedrock"] {
        assert!(!summary_env_key(name));
    }
    assert!(summary_env_key("PATH"));
}

#[cfg(unix)]
#[test]
fn timeout_also_covers_a_cli_that_finished_reading_the_prompt() {
    let result = run_cli(
        fake_cli("cat >/dev/null; sleep 5"), "request".into(),
        &AtomicBool::new(false), &ChildRegistry::default(), Duration::from_millis(200),
    );
    assert!(matches!(result, Err(Failure::Timeout)));
}

#[test]
fn a_start_failure_stops_the_batch_without_failing_every_session() {
    let (_dir, db) = waiting_sessions(3);
    let report = run_over(&db, ready, |_,_,_,_| Err(Failure::Spawn));
    assert_eq!(report.stop_reason, Some(Failure::Spawn.message()));
    assert_eq!(report.sessions_remaining, 2);
    assert_eq!(summary_rows(&db), 1);
}

#[test]
fn a_failed_refresh_does_not_hide_the_last_successful_summary() {
    let (_dir, db) = waiting_sessions(1);
    let mut conn = crate::ailog::open_db(&db).unwrap();
    save_summary_for_writer_test(&mut conn, "codex", "s0", true).unwrap();
    let detail = || {
        let db = crate::ailog::open_db(&db).unwrap();
        crate::ailog::query::session_detail(&db, "codex", "s0").unwrap().summary.unwrap()
    };
    let previous = detail();
    save_summary_for_writer_test(&mut conn, "codex", "s0", false).unwrap();
    let current = detail();
    assert_eq!(current.created_at, previous.created_at);
    assert_eq!(current.findings, previous.findings);
}
