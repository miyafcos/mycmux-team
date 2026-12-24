//! Protocol and admission checks. All pipes and process identities here are synthetic.
use super::{
    claude_child as child, claude_wire as wire,
    protocol::Notice,
    slots::AgentKind,
    store::Phase,
    tree_stop::fake::{Ends, FakeProcesses},
    Coordinator, Trial,
};
use child::{Mode, Target};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncWriteExt, BufReader, DuplexStream};
use uuid::Uuid;

pub(super) fn target(dir: &Path) -> Target {
    Target {
        session: Uuid::new_v4(),
        cwd: dunce::canonicalize(dir).unwrap(),
        model: Some("sonnet".into()),
        mode: Mode::default(),
        resume: false,
    }
}

pub(super) fn boot(dir: &Path, proc: &Arc<FakeProcesses>) -> Coordinator {
    std::fs::write(dir.join("agent-wire-trial.v1"), "1\n").unwrap();
    std::fs::write(dir.join("agent-wire-agents.v1"), r#"{"claude":true}"#).unwrap();
    let trial = Trial::read_at_startup(Ok(dir.to_owned()));
    Coordinator::build(&trial, proc.clone()).unwrap()
}

#[test]
fn off_boot_does_not_probe_or_advertise() {
    let dir = tempfile::tempdir().unwrap();
    let trial = Trial::read_at_startup(Ok(dir.path().to_owned()));
    assert!(trial.generation().is_none());
    assert!(super::trial_boot_script_with(&trial, || panic!("probed off")).is_none());
    assert!(super::conversation_declaration(&trial).is_empty());
    assert!(!dir.path().join("agent-wire").exists());
    assert!(!dir.path().join("pane-sessions").exists());
}

#[test]
fn one_argument_builder_for_default_auto_resume_and_start_model() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = target(dir.path());
    assert_eq!(t.mode, Mode::Default);
    for mode in [Mode::Default, Mode::Auto, Mode::Plan] {
        t.mode = mode;
        for resume in [false, true] {
            t.resume = resume;
            let a = t.args().unwrap();
            for (k, v) in [
                ("--permission-mode", mode.name()),
                ("--model", "sonnet"),
                ("--setting-sources", "user,project,local"),
                ("--permission-prompt-tool", "stdio"),
                ("--input-format", "stream-json"),
                ("--output-format", "stream-json"),
            ] {
                assert_eq!(a.windows(2).filter(|x| x[0] == k && x[1] == v).count(), 1);
            }
            assert_eq!(a.iter().any(|s| s == "--resume"), resume);
            assert_eq!(a.iter().any(|s| s == "--session-id"), !resume);
            assert!(!a
                .iter()
                .any(|s| s.contains("skip-permissions") || s.contains("system-prompt") || s == "--settings"));
        }
    }
    t.model = Some("--dangerously-skip-permissions".into());
    assert!(t.args().is_err());
}

#[test]
fn test_profile_requires_exactly_one_selection_and_normal_boot_ignores_both() {
    let fake = std::env::current_exe().unwrap();
    for real in [false, true] {
        for supplied in [false, true] {
            let select = |key: &str| match key {
                "MYCMUX_TEST_REAL_CLAUDE" if real => Some("1".into()),
                "MYCMUX_TEST_FAKE_CLAUDE_EXE" if supplied => Some(fake.clone().into_os_string()),
                _ => None,
            };
            let value = child::test_image(true, select);
            assert_eq!(value.is_ok(), real != supplied);
            if supplied && !real {
                assert_eq!(value.unwrap(), Some(dunce::canonicalize(&fake).unwrap()));
            }
        }
    }
    assert!(child::test_image(false, |_| panic!("read test setting")).unwrap().is_none());
    assert!(child::test_image(true, |_| Some("relative".into())).is_err());
}

#[test]
fn search_skips_the_wrapper_and_the_command_adds_only_the_permitted_names() {
    let d = tempfile::tempdir().unwrap();
    let bin = d.path().join("native \u{65e5}\u{672c}\u{8a9e} tool");
    std::fs::create_dir(&bin).unwrap();
    let file = if cfg!(windows) { "claude.exe" } else { "claude" };
    std::fs::write(d.path().join(file), b"#!/bin/sh\n").unwrap();
    std::fs::write(d.path().join("claude.cmd"), b"exit").unwrap();
    let search = std::env::join_paths([Path::new("."), d.path(), &bin]).unwrap();
    assert!(child::locate_in(&search).is_err());
    let native = bin.join(file);
    #[cfg(windows)]
    std::fs::write(&native, b"MZ00").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&native, b"\x7fELF").unwrap();
        std::fs::set_permissions(&native, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let image = child::locate_in(&search).unwrap();
    assert_eq!(image, dunce::canonicalize(&native).unwrap());
    let cmd = target(d.path()).command(&image, search).unwrap();
    let inner = cmd.as_std();
    let mut added: Vec<_> =
        inner.get_envs().filter_map(|(k, v)| v.map(|v| (k.to_string_lossy().to_string(), v))).collect();
    added.sort();
    assert_eq!(
        added.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
        ["CLAUDE_CODE_ENTRYPOINT", "NO_COLOR", "PATH"]
    );
    assert_eq!(added[0].1, "mycmux");
    assert_eq!(inner.get_current_dir(), Some(dunce::canonicalize(d.path()).unwrap().as_path()));
    println!("Claude removed names only: {:?}", super::child_command::removed_names());
}

fn program(path: &Path) {
    #[cfg(windows)]
    std::fs::write(path, b"MZ00").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, b"\x7fELF").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[test]
fn claude_codex_starts_the_native_program_beside_the_launcher_the_terminal_runs() {
    let d = tempfile::tempdir().unwrap();
    let (first, second) = (d.path().join("first"), d.path().join("second"));
    for folder in [&first, &second] {
        std::fs::create_dir(folder).unwrap();
    }
    std::fs::write(second.join("claude-codex.cmd"), b"exit").unwrap();
    program(&second.join("claude-codex-native.exe"));
    let search = std::env::join_paths([Path::new("."), &first, &second]).unwrap();
    let image = child::codex_image_in(&search, None).unwrap();
    assert_eq!(image, dunce::canonicalize(second.join("claude-codex-native.exe")).unwrap());
    // The launcher takes its PowerShell path then, which is not started.
    assert_eq!(child::codex_image_in(&search, Some("0".as_ref())), Err(child::CODEX_MISSING));
    // A launcher earlier on the PATH without its program is the one in use, so nothing later stands in.
    std::fs::write(first.join("claude-codex.cmd"), b"exit").unwrap();
    assert_eq!(child::codex_image_in(&search, None), Err(child::CODEX_MISSING));
}

#[test]
fn claude_codex_keeps_the_launcher_s_stdin_open_and_the_user_s_mcp_servers() {
    let d = tempfile::tempdir().unwrap();
    let ledger = d.path().join("ledger folder");
    std::fs::create_dir(&ledger).unwrap();
    let image = d.path().join("claude-codex-native.exe");
    let seen = |agent, resume| {
        let t = Target { resume, ..target(d.path()) };
        let search = std::env::join_paths([d.path()]).unwrap();
        let command = t.command_for(agent, &image, search, &ledger).unwrap();
        let args: Vec<_> = command.as_std().get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let keep = command.as_std().get_envs().any(|(name, value)| name == "CLAUDE_CODEX_KEEP_STDIN" && value == Some("1".as_ref()));
        (args, keep)
    };
    let (args, keep) = seen(AgentKind::Claude, false);
    assert!(!keep && !args.iter().any(|arg| arg == "--mcp-config"));
    assert_eq!(std::fs::read_dir(&ledger).unwrap().count(), 0);
    // The second launch finds the file of the first.
    for resume in [false, true] {
        let (args, keep) = seen(AgentKind::ClaudeCodex, resume);
        assert!(keep);
        // Windows PowerShell, which the launcher may go through, drops the quotes inside an argument.
        assert!(!args.iter().any(|arg| arg.contains('"')), "{args:?}");
        // `--mcp-config` takes several values, so an option follows ours.
        assert_eq!((&args[1], &args[3]), (&"--mcp-config".to_owned(), &"--input-format".to_owned()));
        let config: Value = serde_json::from_slice(&std::fs::read(&args[2]).unwrap()).unwrap();
        assert_eq!(config, json!({"mcpServers":{}}));
        assert_eq!(Path::new(&args[2]).parent(), Some(ledger.as_path()));
    }
    // Without the file nothing is started.
    let search = std::env::join_paths([d.path()]).unwrap();
    let refused = target(d.path()).command_for(AgentKind::ClaudeCodex, &image, search, &d.path().join("gone"));
    assert_eq!(refused.err(), Some(child::CODEX_MCP_UNAVAILABLE));
}

#[test]
fn claude_codex_s_proxy_is_started_with_the_launcher_s_own_command() {
    let d = tempfile::tempdir().unwrap();
    let search = std::env::join_paths([d.path()]).unwrap();
    assert!(child::codex_proxy_command(search.clone(), None).is_none());
    std::fs::write(d.path().join("claude-codex.cmd"), b"exit").unwrap();
    assert!(child::codex_proxy_command(search.clone(), None).is_none());
    let beside = d.path().join("claude-codex-proxy.cmd");
    std::fs::write(&beside, b"exit").unwrap();
    let named = d.path().join("own-proxy.cmd");
    std::fs::write(&named, b"exit").unwrap();
    for (given, expected) in [(None, &beside), (Some(named.clone().into_os_string()), &named)] {
        let command = child::codex_proxy_command(search.clone(), given).unwrap();
        assert_eq!(command.as_std().get_program(), expected.as_os_str());
        assert_eq!(command.as_std().get_args().collect::<Vec<_>>(), ["start"]);
    }
    assert!(child::codex_proxy_command(search, Some("relative.cmd".into())).is_none());
}

fn hello(id: &str, mode: Value, version: &str) -> Value {
    json!({"type":"control_response","response":{"request_id":id,"subtype":"success","pending_permission_requests":[],
        "response":{"current_permission_mode":mode,"claude_code_version":version,"models":[{"value":"sonnet","displayName":"Sonnet"}]}}})
}
pub(super) fn init(t: &Target) -> Value {
    json!({"type":"system","subtype":"init","permissionMode":t.mode.name(),"session_id":t.session.to_string(),
        "claude_code_version":"2.1.354","model":"sonnet","cwd":t.cwd})
}
pub(super) async fn emit(child: &mut BufReader<DuplexStream>, value: Value) {
    child.get_mut().write_all(format!("{value}\n").as_bytes()).await.unwrap();
}
pub(super) async fn connect(
    t: &Target,
    mode: Value,
    version: &str,
) -> (Result<wire::Wire, &'static str>, BufReader<DuplexStream>) {
    let (parent, kid) = tokio::io::duplex(65536);
    let (r, w) = tokio::io::split(parent);
    let mut kid = BufReader::new(kid);
    let fake = async {
        let frame = wire::read_frame(&mut kid).await.unwrap();
        assert_eq!(frame["request"]["subtype"], "initialize");
        emit(&mut kid, hello(frame["request_id"].as_str().unwrap(), mode, version)).await;
    };
    let (wire, ()) = tokio::join!(wire::Wire::open(t.clone(), AgentKind::Claude, r, w, None), fake);
    (wire, kid)
}

#[test]
fn model_suffix_is_a_single_argument_and_cannot_supply_flags() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = target(dir.path());
    t.model = Some("opus[1m]".into());
    let args = t.args().unwrap();
    assert_eq!(args.iter().filter(|s| s.as_str() == "--model").count(), 1);
    assert!(args.windows(2).any(|a| a == ["--model", "opus[1m]"]));
    for bad in ["-x[1m]", "opus[1m]\n", "opus [1m]", "opus[1m];x"] {
        t.model = Some(bad.into());
        assert_eq!(t.args().unwrap_err(), "trial_claude_model_invalid");
    }
}

#[tokio::test]
async fn missing_initialize_mode_explains_upgrade_without_sending_text() {
    let dir = tempfile::tempdir().unwrap();
    let (parent, kid) = tokio::io::duplex(65536);
    let (r, w) = tokio::io::split(parent);
    let mut kid = BufReader::new(kid);
    let fake = async {
        let frame = wire::read_frame(&mut kid).await.unwrap();
        let mut greeting = hello(frame["request_id"].as_str().unwrap(), json!("default"), "1.0.0");
        greeting["response"]["response"].as_object_mut().unwrap().remove("current_permission_mode");
        emit(&mut kid, greeting).await;
    };
    let (out, ()) = tokio::join!(wire::Wire::open(target(dir.path()), AgentKind::Claude, r, w, None), fake);
    assert_eq!(out.err(), Some("trial_claude_update_required"));
    let mut buf = String::new();
    tokio::io::AsyncReadExt::read_to_string(&mut kid, &mut buf).await.unwrap();
    assert!(buf.is_empty());
}

#[tokio::test]
async fn mode_before_first_input_is_mandatory() {
    let dir = tempfile::tempdir().unwrap();
    for bad in [json!("auto"), json!("bypassPermissions"), json!(null), json!(false)] {
        let (out, mut kid) = connect(&target(dir.path()), bad, "2.1.354").await;
        assert_eq!(out.err(), Some("trial_claude_permission_mode"));
        let mut buf = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut kid, &mut buf).await.unwrap();
        assert!(buf.is_empty(), "no initial text");
    }
}

#[tokio::test]
async fn first_turn_is_bound_to_the_expected_session_mode_and_directory() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for (field, value, why) in [
        ("session_id", json!(Uuid::new_v4().to_string()), "trial_claude_session_mismatch"),
        ("permissionMode", json!("auto"), "trial_claude_permission_mode"),
        ("cwd", json!(dir.path().parent().unwrap()), "trial_claude_cwd_mismatch"),
        ("session_id", Value::Null, "trial_claude_session_mismatch"),
    ] {
        let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
        let mut w = out.unwrap();
        w.send("first").await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["message"]["content"], "first");
        let mut bad = init(&t);
        bad[field] = value;
        emit(&mut kid, bad).await;
        assert_eq!(w.next().await.err(), Some(why));
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
        assert!(w.send("never").await.is_err());
    }
}

#[tokio::test]
async fn newer_cli_warns_then_streams_without_duplicate_text() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "9.9.9").await;
    let mut w = out.unwrap();
    assert!(matches!(&w.greeting()[..],[Notice::VersionUnverified {version,..}] if version=="9.9.9"));
    for prompt in ["one", "two"] {
        w.send(prompt).await.unwrap();
        assert!(w.send("overlap").await.is_err());
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["message"]["content"], prompt);
        let mut start = init(&t);
        start["claude_code_version"] = json!("9.9.9");
        emit(&mut kid, start).await;
        w.next().await.unwrap();
        emit(&mut kid,json!({"type":"assistant","session_id":t.session.to_string(),"message":{"role":"assistant","id":"msg_fake","content":[{"type":"text","text":"answer"}]}})).await;
        let body = w.next().await.unwrap();
        assert_eq!(body.iter().filter(|n| matches!(n,Notice::MessageCompleted{text,..} if text=="answer")).count(), 1);
        emit(
            &mut kid,
            json!({"type":"result","session_id":t.session.to_string(),"subtype":"success","result":"answer"}),
        )
        .await;
        let end = w.next().await.unwrap();
        assert!(matches!(&end[..],[Notice::TurnCompleted{status}] if status=="completed"));
    }
}

#[tokio::test]
async fn each_compaction_adds_its_own_row_without_the_summary() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    w.send("first").await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    emit(&mut kid, init(&t)).await;
    w.next().await.unwrap();
    // The recorded frame of an automatic compaction, under this session.
    let samples: Value = serde_json::from_str(include_str!("../../../tests/fixtures/claudeHistory.json")).unwrap();
    let mut boundary = samples["compact"]["initial"]["stream"].as_array().unwrap().iter()
        .map(|row| row["frame"].clone()).find(|frame| frame["subtype"] == "compact_boundary").unwrap();
    boundary["session_id"] = json!(t.session.to_string());
    for uuid in [boundary["uuid"].as_str().unwrap().to_owned(), Uuid::new_v4().to_string()] {
        boundary["uuid"] = json!(uuid);
        emit(&mut kid, boundary.clone()).await;
        let rows = w.next().await.unwrap();
        assert!(matches!(&rows[..], [Notice::ContextCompaction { item_id: Some(id), completed: true, summary: None }]
            if *id == uuid));
    }
}

#[tokio::test]
async fn fragmented_utf8_bad_json_eof_and_oversized_lines_are_bounded() {
    let (mut a, b) = tokio::io::duplex(2);
    let send = async move { a.write_all("{\"type\":\"system\",\"x\":\"\u{4e09}\"}\r\n".as_bytes()).await.unwrap() };
    let mut b = BufReader::new(b);
    let (v, _) = tokio::join!(wire::read_frame(&mut b), send);
    assert_eq!(v.unwrap()["x"], "\u{4e09}");
    for x in [b"{\n".to_vec(), b"{}".to_vec(), vec![b' '; 16 * 1024 * 1024 + 1]] {
        assert!(wire::read_frame(&mut x.as_slice()).await.is_err());
    }
}

#[test]
fn refuses_a_duplicate_while_opening_unconfirmed_and_after_reboot_of_app() {
    let dir = tempfile::tempdir().unwrap();
    let proc = Arc::new(FakeProcesses::with(&[(71, 19, Ends::Never)]));
    let c = boot(dir.path(), &proc);
    let tab = Uuid::new_v4();
    let slot = child::slot(tab);
    let first = child::Opening::reserve(&c, tab, Some(2048)).unwrap();
    assert!(matches!(c.lock().store.as_ref().unwrap().view().unwrap().children[&slot].phase, Phase::Spawning));
    assert_eq!(child::Opening::reserve(&c, tab, None).err().unwrap(), "trial_conversation_stop_unconfirmed_claude");
    let lease = first.observe(71, 19, None, None).unwrap();
    assert!(matches!(
        c.lock().store.as_ref().unwrap().view().unwrap().children[&slot].phase,
        Phase::Observed { pid: 71, birth: 19 }
    ));
    assert!(lease.stop().is_err());
    assert!(child::Opening::reserve(&c, tab, None).is_err());
    let hold = child::Opening::reserve(&c, Uuid::new_v4(), None).unwrap();
    assert_eq!(child::Opening::reserve(&c, Uuid::new_v4(), None).err().unwrap(), "trial_conversation_limit_claude:2");
    hold.cancel(false);
    drop(c);
    let next = boot(dir.path(), &proc);
    next.settle_earlier_children();
    assert_eq!(child::Opening::reserve(&next, tab, None).err().unwrap(), "trial_conversation_stop_unconfirmed_claude");
    proc.living.lock().unwrap().clear();
    next.settle_earlier_children();
    child::Opening::reserve(&next, tab, Some(1024)).unwrap().cancel(false);
}

#[test]
fn reservations_include_concurrent_starts_and_isolate_other_slots() {
    let dir = tempfile::tempdir().unwrap();
    let proc = Arc::new(FakeProcesses::with(&[(99, 1, Ends::WhenAsked)]));
    let c = boot(dir.path(), &proc);
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    assert_eq!(child::Opening::reserve(&c, a, Some(819)).err().unwrap(), "trial_memory_short:1");
    let x = child::Opening::reserve(&c, a, Some(820)).unwrap();
    assert_eq!(child::Opening::reserve(&c, b, Some(1127)).err().unwrap(), "trial_memory_short:1");
    let y = child::Opening::reserve(&c, b, Some(1128)).unwrap();
    assert!(child::Opening::reserve(&c, Uuid::new_v4(), None).is_err());
    x.observe(99, 1, None, None).unwrap().stop().unwrap();
    assert_eq!(proc.calls(), ["ask 99"]);
    assert!(!c.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&child::slot(a)));
    assert!(c.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&child::slot(b)));
    y.cancel(false);
}

#[test]
fn unknown_start_is_not_freed_and_reused_pid_is_not_signalled() {
    let dir = tempfile::tempdir().unwrap();
    let proc = Arc::new(FakeProcesses::with(&[(82, 220, Ends::Never)]));
    let c = boot(dir.path(), &proc);
    let a = Uuid::new_v4();
    child::Opening::reserve(&c, a, None).unwrap().cancel(true);
    assert!(child::Opening::reserve(&c, a, None).is_err());
    let b = Uuid::new_v4();
    child::Opening::reserve(&c, b, None).unwrap().observe(82, 10, None, None).unwrap().stop().unwrap();
    assert!(proc.calls().is_empty());
    child::Opening::reserve(&c, b, None).unwrap().cancel(false);
}

#[test]
fn a_child_that_ended_after_an_unconfirmed_stop_no_longer_holds_an_exit_a_switch_or_a_start() {
    const HELD: &str = "trial_conversation_stop_unconfirmed_claude";
    type Step = fn(&Coordinator, Uuid) -> Result<(), String>;
    let steps: [(&str, Step); 5] = [
        ("every agent", |c, _| super::Lifecycle::acquire(c).map(drop)),
        ("quit", |c, _| super::Lifecycle::acquire_for_quit(c).map(drop)),
        ("restart", |c, _| super::Lifecycle::acquire_for_restart(c).map(drop)),
        ("switch", |c, _| super::Lifecycle::acquire_for(c, Some(AgentKind::Claude)).map(drop)),
        ("start", |c, tab| child::Opening::reserve(c, tab, None).map(|opening| opening.cancel(false))),
    ];
    for (name, step) in steps {
        let dir = tempfile::tempdir().unwrap();
        let proc = Arc::new(FakeProcesses::with(&[(71, 19, Ends::Never)]));
        let c = boot(dir.path(), &proc);
        let tab = Uuid::new_v4();
        let lease = child::Opening::reserve(&c, tab, None).unwrap().observe(71, 19, None, None).unwrap();
        assert_eq!(lease.stop(), Err(HELD));
        let calls = proc.calls();
        assert_eq!(step(&c, tab).err().as_deref(), Some(HELD), "{name}: it may still run");
        assert_eq!(proc.calls(), calls, "{name}: looking again sends nothing");
        proc.living.lock().unwrap().clear();
        assert_eq!(step(&c, tab), Ok(()), "{name}: it has ended");
        assert_eq!(proc.calls(), calls);
        let state = c.lock();
        assert!(state.store.as_ref().unwrap().view().unwrap().children.is_empty());
        assert!(state.unstopped.is_empty());
    }
}

#[tokio::test]
async fn an_unconfirmed_stop_does_not_hide_a_lost_write() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let proc = Arc::new(FakeProcesses::with(&[(99, 1, Ends::Never)]));
    let c = boot(dir.path(), &proc);
    let tab = Uuid::new_v4();
    let lease = child::Opening::reserve(&c, tab, None).unwrap().observe(99, 1, None, None).unwrap();
    let (out, kid) = connect(&t, json!("default"), wire::VERIFIED_VERSION).await;
    let mut w = out.unwrap();
    w.lease = Some(lease);
    drop(kid);
    assert_eq!(w.send("prompt").await.err(), Some("trial_claude_disconnected"));
    assert!(w.lease.is_none());
    assert!(c.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&child::slot(tab)));
}

#[tokio::test]
async fn bad_init_stops_the_actual_lease_before_returning() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let proc = Arc::new(FakeProcesses::with(&[(99, 1, Ends::WhenAsked)]));
    let c = boot(dir.path(), &proc);
    let tab = Uuid::new_v4();
    let lease = child::Opening::reserve(&c, tab, None).unwrap().observe(99, 1, None, None).unwrap();
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    w.lease = Some(lease);
    w.send("prompt").await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    let mut bad = init(&t);
    bad["permissionMode"] = json!("auto");
    emit(&mut kid, bad).await;
    assert!(w.next().await.is_err());
    assert_eq!(proc.calls(), ["ask 99"]);
    assert!(!c.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&child::slot(tab)));
}

fn fake_launch(
    r: tokio::io::ReadHalf<DuplexStream>,
    w: tokio::io::WriteHalf<DuplexStream>,
    assert_claim: impl FnOnce() + Send + 'static,
) -> super::acp_child::Launch {
    super::acp_child::Launch {
        start: Box::new(move || {
            assert_claim();
            Ok(super::acp_child::Started { pid: 41, birth: 6, child: None, reader: Box::new(r), writer: Box::new(w) })
        }),
        enclose: Box::new(|_| Ok(Box::new(()))),
        available_mib: Some(1024),
    }
}

#[tokio::test]
async fn claim_precedes_each_launch_even_after_retention_and_a_hook_can_precede_initialize() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = target(dir.path());
    let tab = Uuid::new_v4();
    let path = dir.path().join("pane-sessions").join(format!("wire-{tab}.txt"));
    let expected = format!("claude:{}\n", t.session);
    for generation in 0..3 {
        t.resume = generation != 0;
        if generation == 2 {
            std::fs::rename(&path, dir.path().join("old-claim")).unwrap()
        }
        let proc = Arc::new(FakeProcesses::with(&[(41, 6, Ends::WhenAsked)]));
        let c = boot(dir.path(), &proc);
        let (parent, kid) = tokio::io::duplex(65536);
        let (r, w) = tokio::io::split(parent);
        let (claim, contents) = (path.clone(), expected.clone());
        let launch = fake_launch(r, w, move || assert_eq!(std::fs::read_to_string(claim).unwrap(), contents));
        let mut kid = BufReader::new(kid);
        let fake = async {
            let msg = wire::read_frame(&mut kid).await.unwrap();
            emit(&mut kid, json!({"type":"system","subtype":"hook_started"})).await;
            emit(&mut kid, hello(msg["request_id"].as_str().unwrap(), json!("default"), wire::VERIFIED_VERSION)).await;
        };
        let (out, ()) = tokio::join!(child::start_with(&c, tab, t.clone(), launch), fake);
        let mut wire = out.unwrap();
        assert!(wire.greeting().is_empty());
        wire.send("test").await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["session_id"], t.session.to_string());
        let mut start = init(&t);
        start["claude_code_version"] = json!(wire::VERIFIED_VERSION);
        emit(&mut kid, start).await;
        wire.next().await.unwrap();
        emit(&mut kid,json!({"type":"result","session_id":t.session.to_string(),"result":"ok","subtype":"success","is_error":false})).await;
        assert!(
            matches!(&wire.next().await.unwrap()[..],[Notice::MessageStarted{..},Notice::MessageCompleted{text,..},Notice::TurnCompleted{..}] if text=="ok")
        );
        drop(kid);
        wire.close().await.unwrap();
        assert_eq!(proc.calls(), ["ask 41"]);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), expected);
    }
}

#[tokio::test]
async fn disabled_agent_and_conflicting_claim_never_reach_spawn() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let tab = Uuid::new_v4();
    let proc = Arc::new(FakeProcesses::with(&[]));
    let c = boot(dir.path(), &proc);
    c.lock().gate.switches.as_mut().unwrap().claude = false;
    let launch = || {
        let (parent, _) = tokio::io::duplex(1);
        let (r, w) = tokio::io::split(parent);
        fake_launch(r, w, || panic!("spawned despite refusal"))
    };
    assert_eq!(child::start_with(&c, tab, t.clone(), launch()).await.err().unwrap(), "trial_agent_off_claude");
    assert!(!dir.path().join("pane-sessions").exists());
    c.lock().gate.switches.as_mut().unwrap().claude = true;
    super::claude_claim::publish(dir.path(), tab, Uuid::new_v4()).unwrap();
    assert_eq!(child::start_with(&c, tab, t, launch()).await.err().unwrap(), "trial_claude_claim_conflict");
    assert!(c.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
}

#[tokio::test]
async fn failed_job_enrollment_preserves_an_unconfirmed_child() {
    let dir = tempfile::tempdir().unwrap();
    let tab = Uuid::new_v4();
    let proc = Arc::new(FakeProcesses::with(&[(41, 6, Ends::Never)]));
    let c = boot(dir.path(), &proc);
    let (parent, _) = tokio::io::duplex(1);
    let (r, w) = tokio::io::split(parent);
    let mut launch = fake_launch(r, w, || {});
    launch.enclose = Box::new(|_| Err("trial_process_unconfirmed"));
    assert_eq!(
        child::start_with(&c, tab, target(dir.path()), launch).await.err().unwrap(),
        "trial_conversation_stop_unconfirmed_claude"
    );
    assert_eq!(proc.calls(), ["ask 41", "force 41"]);
    assert!(child::Opening::reserve(&c, tab, None).is_err());
}

#[tokio::test]
#[cfg(windows)]
async fn the_spawned_process_resolves_the_first_python_on_the_assigned_search_path() {
    use super::child_command::{self, Child};
    let root = tempfile::tempdir().unwrap();
    let first = root.path().join("first-bin");
    let last = root.path().join("other-bin");
    for folder in [&first, &last] {
        std::fs::create_dir(folder).unwrap();
        // A lookup, never an execution.
        std::fs::write(folder.join("python.exe"), b"MZ00").unwrap();
    }
    let search = std::env::join_paths([&first, &last]).unwrap();
    let finder = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/where.exe");
    let mut command = child_command::command(Child {
        agent: AgentKind::Claude,
        image: &finder,
        args: &["python.exe"],
        cwd: root.path(),
        search: Some(search),
        added: &[("CLAUDE_CODE_ENTRYPOINT", "mycmux"), ("NO_COLOR", "1")],
        group_leader: true,
        codex_home: None,
    })
    .unwrap();
    let out = command.output().await.unwrap();
    assert!(out.status.success());
    let paths = String::from_utf8_lossy(&out.stdout);
    assert_eq!(
        paths.lines().map(|line| line.rsplit('\\').nth(1)).collect::<Vec<_>>(),
        [Some("first-bin"), Some("other-bin")]
    );
}

#[cfg(test)]
mod concurrent_shutdown {
    use super::*;
    use crate::agent_wire::tree_stop::{Birth, Processes};
    use std::{
        sync::{mpsc, Mutex},
        thread,
        time::Duration,
    };

    const GUARD: Duration = Duration::from_secs(5);
    const PID: u32 = 71;
    const BIRTH: u64 = 19;

    fn concurrent_stop(ends: Ends) {
        let dir = tempfile::tempdir().unwrap();
        let proc = Arc::new(FakeProcesses::with(&[(PID, BIRTH, ends)]));
        let owner = boot(dir.path(), &proc);
        let tab = Uuid::new_v4();
        let slot = child::slot(tab);
        // The probe disconnects exactly when the lease closes its Job.
        let (job, closed) = mpsc::channel::<()>();
        let lease =
            child::Opening::reserve(&owner, tab, None).unwrap().observe(PID, BIRTH, None, Some(Box::new(job))).unwrap();
        let operation = owner.lock().store.as_ref().unwrap().view().unwrap().children[&slot].operation;
        let (entered, asked) = mpsc::channel();
        let (release, released) = mpsc::channel();
        *proc.hold.lock().unwrap() = Some((entered, released));

        // Exercise the existing recorded-stop primitive on this same operation.
        // It owns StoppingSlot and is still waiting on the synthetic process.
        let other = owner.clone();
        let first = thread::spawn(move || other.stop_earlier_child(slot, operation));
        asked.recv_timeout(GUARD).expect("the recorded stop reached the child");
        let (enter, ready) = mpsc::channel();
        let second = thread::spawn(move || {
            enter.send(()).unwrap();
            lease.stop()
        });
        ready.recv_timeout(GUARD).unwrap();
        let held = matches!(closed.recv_timeout(Duration::from_millis(250)), Err(mpsc::RecvTimeoutError::Timeout));
        // Always release and join both participants before checking the result.
        release.send(()).unwrap();
        let recorded = first.join().unwrap();
        let result = second.join().unwrap();
        let state = owner.lock();
        let remains = state.store.as_ref().unwrap().view().unwrap().children.contains_key(&slot);
        assert!(state.stopping.is_empty());
        assert_eq!(remains, ends == Ends::Never);
        if ends == Ends::Never {
            assert_eq!(proc.calls(), ["ask 71", "force 71"]);
            assert_eq!(recorded, Err("trial_conversation_stop_unconfirmed_claude"));
        } else {
            assert_eq!(proc.calls(), ["ask 71"]);
            assert_eq!(recorded, Ok(()));
        }
        assert!(held, "Job closed during the first stop; recorded={recorded:?}, lease={result:?}");
        assert_eq!(result, recorded, "the waiter must take the first stop's result");
    }

    #[test]
    fn lease_waits_for_the_same_successful_stop_before_releasing_the_job() {
        concurrent_stop(Ends::WhenAsked);
    }

    #[test]
    fn lease_waits_for_an_unconfirmed_stop_without_sending_a_second_signal() {
        concurrent_stop(Ends::Never);
    }

    // A single-thread runtime cannot make progress if it enters a synchronous
    // process wait. Detect that case by thread identity without hanging the test.
    struct Probe {
        proc: Arc<FakeProcesses>,
        worker: thread::ThreadId,
        entered: tokio::sync::mpsc::UnboundedSender<bool>,
        release: Mutex<mpsc::Receiver<()>>,
    }

    impl Processes for Probe {
        fn birth(&self, pid: u32) -> Birth {
            self.proc.birth(pid)
        }

        fn ask_to_end(&self, pid: u32, birth: u64) {
            let on_worker = thread::current().id() == self.worker;
            self.entered.send(on_worker).unwrap();
            if !on_worker {
                // The asynchronous side must keep running while this thread waits.
                self.release.lock().unwrap().recv_timeout(GUARD).expect("runtime blocked by the stop");
            }
            self.proc.ask_to_end(pid, birth);
        }

        fn force_end(&self, pid: u32, birth: u64) {
            self.proc.force_end(pid, birth);
        }

        fn end_rest(&self, pid: u32) {
            self.proc.end_rest(pid);
        }

        fn wait(&self) -> Duration {
            self.proc.wait()
        }
    }

    async fn check_worker(reject_open: bool) {
        let dir = tempfile::tempdir().unwrap();
        let proc = Arc::new(FakeProcesses::with(&[(PID, BIRTH, Ends::WhenAsked)]));
        let owner = boot(dir.path(), &proc);
        let (entered, mut asked) = tokio::sync::mpsc::unbounded_channel();
        let (release, released) = mpsc::channel();
        owner.lock().processes = Arc::new(Probe {
            proc: proc.clone(),
            worker: thread::current().id(),
            entered,
            release: Mutex::new(released),
        });
        let tab = Uuid::new_v4();
        let lease = child::Opening::reserve(&owner, tab, None).unwrap().observe(PID, BIRTH, None, None).unwrap();
        let exercise = async {
            if reject_open {
                let (parent, kid) = tokio::io::duplex(4096);
                let (reader, writer) = tokio::io::split(parent);
                let mut kid = BufReader::new(kid);
                let reject = async {
                    let request = wire::read_frame(&mut kid).await.unwrap();
                    assert_eq!(request["request"]["subtype"], "initialize");
                    emit(
                        &mut kid,
                        json!({"type":"control_response","response":{
                            "request_id":request["request_id"], "subtype":"error", "error":"fixture refusal"
                        }}),
                    )
                    .await;
                };
                let open = wire::Wire::open(target(dir.path()), AgentKind::Claude, reader, writer, Some(lease));
                let (result, ()) = tokio::join!(open, reject);
                assert_eq!(result.err(), Some("trial_claude_initialization_failed"));
                assert!(!owner.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&child::slot(tab)));
            } else {
                drop(lease);
            }
        };
        let heartbeat = async {
            let on_worker = asked.recv().await.unwrap();
            release.send(()).unwrap();
            on_worker
        };
        let on_worker = tokio::time::timeout(GUARD, async {
            let ((), on_worker) = tokio::join!(exercise, heartbeat);
            // A detached Drop cleanup may finish after the caller returns.
            loop {
                let done = {
                    let state = owner.lock();
                    let slot = child::slot(tab);
                    !state.stopping.contains(&slot)
                        && !state.store.as_ref().unwrap().view().unwrap().children.contains_key(&slot)
                };
                if done {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            on_worker
        })
        .await
        .expect("the stop must finish and release its ledger record");
        assert_eq!(proc.calls(), ["ask 71"]);
        assert!(!on_worker, "synchronous process stop entered the sole Tokio worker");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn lease_drop_keeps_the_worker_free_while_the_child_stops() {
        check_worker(false).await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rejected_open_keeps_the_worker_free_while_the_child_stops() {
        check_worker(true).await;
    }
}
