//! Explicit, offline Windows smoke test. Only this test target can override the API host.
//! No command, account data, CLI diagnostics, HTTP headers or request bodies are logged.
#![cfg(windows)]

use super::{
    acp_child::{Launch, Started},
    claude_wire, connection,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use uuid::Uuid;

const PROMPT: &str = "Local loopback sample";
const CHUNKS: [&str; 3] = ["One ", "two ", "\u{4e09}\u{3002}"];

fn isolated_command(root: &Path, api: &TcpListener, reject: &TcpListener, session: Uuid) -> Command {
    // Unit-test homes are intentionally empty. Only this explicitly invoked
    // test accepts a native image path; no home or settings are imported.
    let exe = PathBuf::from(std::env::var_os("MYCMUX_TEST_LOOPBACK_CLAUDE_EXE").expect("supply the test CLI image"));
    assert!(exe.is_absolute() && exe.file_name().is_some_and(|name| name.eq_ignore_ascii_case("claude.exe")));
    let image = connection::native_image(&exe).expect("install the native CLI before explicitly running this test");
    let win = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    let git = Path::new(r"C:\Program Files\Git");
    let bash = git.join("usr/bin/bash.exe");
    assert!(win.is_absolute() && bash.is_file());
    let home = root.join("home");
    for dir in ["work", "tmp", "home/config", "home/Roaming", "home/Local", "home/xdg", "home/data", "home/cache"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let profile = home.to_str().unwrap();
    assert!(home.is_absolute() && profile.as_bytes().get(1) == Some(&b':'));
    let path = std::env::join_paths([win.join("System32"), win.clone(), git.join("cmd"), git.join("usr/bin")]).unwrap();
    let proxy = format!("http://{}", reject.local_addr().unwrap());
    let mut cmd = Command::new(image);
    cmd.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    cmd.current_dir(root.join("work"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env_clear()
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("HOMEDRIVE", &profile[..2])
        .env("HOMEPATH", &profile[2..])
        .env("APPDATA", home.join("Roaming"))
        .env("LOCALAPPDATA", home.join("Local"))
        .env("CLAUDE_CONFIG_DIR", home.join("config"))
        .env("XDG_CONFIG_HOME", home.join("xdg"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("SystemRoot", &win)
        .env("WINDIR", &win)
        .env("COMSPEC", win.join("System32/cmd.exe"))
        .env("PATH", path)
        .env("PATHEXT", ".EXE;.COM;.CMD;.BAT")
        .env("CLAUDE_CODE_GIT_BASH_PATH", bash)
        .env("GIT_CONFIG_GLOBAL", "NUL")
        .env("GIT_CEILING_DIRECTORIES", root)
        .env("ANTHROPIC_BASE_URL", format!("http://{}", api.local_addr().unwrap()))
        .env("ANTHROPIC_API_KEY", format!("fake-loopback-{}", Uuid::new_v4()))
        .env("CLAUDE_CODE_ENTRYPOINT", "mycmux")
        .env("HTTP_PROXY", &proxy)
        .env("HTTPS_PROXY", &proxy)
        .env("ALL_PROXY", &proxy)
        .env("NO_PROXY", "127.0.0.1,localhost,::1");
    for name in ["TEMP", "TMP", "TMPDIR"] {
        cmd.env(name, root.join("tmp"));
    }
    for name in [
        "GIT_CONFIG_NOSYSTEM",
        "NO_COLOR",
        "DO_NOT_TRACK",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
        "DISABLE_TELEMETRY",
        "DISABLE_ERROR_REPORTING",
        "DISABLE_AUTOUPDATER",
        "DISABLE_UPDATES",
        "DISABLE_BUG_COMMAND",
        "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY",
        "CLAUDE_CODE_DISABLE_FEATURE_FLAGS",
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
        "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL",
    ] {
        cmd.env(name, "1");
    }
    cmd.args([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        "default",
        "--model",
        "sonnet",
        "--effort",
        "low",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--tools",
        "",
        "--max-turns",
        "1",
        "--session-id",
    ])
    .arg(session.to_string());
    cmd
}

async fn emit(stream: &mut TcpStream, payload: Value) {
    let kind = payload["type"].as_str().unwrap();
    stream.write_all(format!("event: {kind}\ndata: {payload}\n\n").as_bytes()).await.unwrap();
}

async fn messages(api: &TcpListener) {
    let (stream, _) = api.accept().await.unwrap();
    let mut reader = BufReader::new(stream);
    let mut headers = (&mut reader).take(32 * 1024);
    let mut line = String::new();
    headers.read_line(&mut line).await.unwrap();
    let mut request = line.split_ascii_whitespace();
    assert!(request.next() == Some("POST"));
    assert!(request.next().unwrap().split('?').next() == Some("/v1/messages"));
    let mut length = None;
    loop {
        line.clear();
        assert!(headers.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').expect("malformed HTTP header");
        if name.eq_ignore_ascii_case("content-length") {
            length = Some(value.trim().parse::<usize>().unwrap());
        }
    }
    let length = length.filter(|n| (1..=4 * 1024 * 1024).contains(n)).expect("expected a bounded Messages body");
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).expect("invalid local request");
    assert!(body["stream"] == true && body["messages"].to_string().contains(PROMPT));
    let mut stream = reader.into_inner();
    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
    emit(
        &mut stream,
        json!({"type":"message_start", "message":{
            "id":"msg_loopback", "type":"message", "role":"assistant", "model":body["model"], "content":[],
            "stop_reason":null, "stop_sequence":null, "usage":{"input_tokens":24,"output_tokens":1}
        }}),
    )
    .await;
    emit(&mut stream, json!({"type":"content_block_start", "index":0, "content_block":{"type":"text","text":""}}))
        .await;
    for chunk in CHUNKS {
        emit(&mut stream, json!({"type":"content_block_delta", "index":0, "delta":{"type":"text_delta","text":chunk}}))
            .await;
        tokio::time::sleep(Duration::from_millis(85)).await;
    }
    emit(&mut stream, json!({"type":"content_block_stop","index":0})).await;
    emit(
        &mut stream,
        json!({"type":"message_delta", "delta":{"stop_reason":"end_turn","stop_sequence":null},
        "usage":{"output_tokens":9}}),
    )
    .await;
    emit(&mut stream, json!({"type":"message_stop"})).await;
    stream.shutdown().await.unwrap();
}

async fn round_trip(started: Started, cwd: &Path, session: Uuid) {
    let mut child = started.child.unwrap();
    use super::{
        claude_child::{Mode, Target},
        protocol::Notice,
    };
    let target =
        Target { session, cwd: cwd.to_owned(), model: Some("sonnet".into()), mode: Mode::Default, resume: false };
    let mut wire = claude_wire::Wire::open(target, super::AgentKind::Claude, started.reader, started.writer, None).await.unwrap();
    wire.send(PROMPT).await.unwrap();
    let mut parts = Vec::new();
    let mut completions = 0;
    'turn: loop {
        for notice in wire.next().await.unwrap() {
            match notice {
                Notice::MessageDelta { text, .. } => parts.push(text),
                Notice::MessageCompleted { text, .. } => {
                    assert!(text == CHUNKS.concat());
                    completions += 1;
                }
                Notice::TurnCompleted { status } => {
                    assert!(status == "completed");
                    break 'turn;
                }
                Notice::Approval { .. } | Notice::Question { .. } | Notice::ToolStarted { .. } => {
                    panic!("unexpected call")
                }
                _ => {}
            }
        }
    }
    assert!(parts.len() >= 2 && parts.concat() == CHUNKS.concat() && completions == 1);
    wire.close().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
#[ignore]
async fn c3c_real_cli_one_streamed_turn_on_loopback_only() {
    let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
    let sandbox = tempfile::tempdir_in(target).unwrap();
    let root = dunce::canonicalize(sandbox.path()).unwrap();
    let session = Uuid::new_v4();
    let api = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reject = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cmd = isolated_command(&root, &api, &reject, session);
    let launch = Launch::real(cmd);
    let child = (launch.start)().unwrap();
    let _job = (launch.enclose)(child.child.as_ref()).unwrap();
    eprintln!("isolated CLI pid {}", child.pid);
    let cwd = root.join("work");
    tokio::select! {
        _ = reject.accept() => panic!("unexpected outbound request blocked by loopback proxy"),
        _ = tokio::time::sleep(Duration::from_secs(30)) => panic!("isolated CLI timed out"),
        _ = async { tokio::join!(messages(&api), round_trip(child, &cwd, session)); } => {}
    }
}
