//! Isolated native IPC fixture. Run only with the dedicated test profile.
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;
use tauri::ipc::{CallbackFn, InvokeResponse};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Manager, RunEvent, Webview, WebviewUrl};

struct ProbeAssets;

impl tauri::Assets<tauri::Wry> for ProbeAssets {
    fn get(&self, _: &tauri::utils::assets::AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {
        Some(std::borrow::Cow::Borrowed(include_bytes!("../tests/agent_wire_probe/surface/index.html")))
    }

    fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _: &tauri::utils::assets::AssetKey)
        -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_>
    {
        Box::new(std::iter::empty())
    }
}

fn context() -> tauri::Context<tauri::Wry> {
    use std::collections::BTreeMap;
    use tauri::utils::acl::{capability::Capability, manifest::Manifest, resolved::Resolved};
    use tauri::utils::platform::Target;
    let manifests: BTreeMap<String, Manifest> = serde_json::from_str(include_str!("../gen/schemas/acl-manifests.json")).unwrap();
    let capabilities: BTreeMap<String, Capability> = serde_json::from_str(include_str!("../gen/schemas/capabilities.json")).unwrap();
    let target = if cfg!(target_os = "macos") { Target::MacOS } else if cfg!(windows) { Target::Windows } else { Target::Linux };
    let resolved = Resolved::resolve(&manifests, capabilities, target).unwrap();
    tauri::Context::new(
        serde_json::from_str(include_str!("../tests/agent_wire_probe/tauri.conf.json")).unwrap(),
        Box::new(ProbeAssets), None, None,
        tauri::PackageInfo { name: "Isolated IPC fixture".into(), version: "0.0.0".parse().unwrap(),
            authors: "", description: "Synthetic IPC requests", crate_name: "agent_wire_boundary" },
        tauri::Pattern::Brownfield, tauri::runtime_authority!(manifests, resolved), None,
    )
}

const PROFILE: &str = "c2bf-native-probe";

pub(crate) struct RunLoopTrace {
    path: PathBuf,
    veto_restart: bool,
}

impl RunLoopTrace {
    pub(crate) fn hold_restart(&self, code: Option<i32>, api: &tauri::ExitRequestApi) -> bool {
        if self.veto_restart && code == Some(i32::MAX) {
            api.prevent_exit();
            true
        } else {
            false
        }
    }

    pub(crate) fn cleanup_started(&self) {
        trace_row(&self.path, json!({"event":"cleanup-started"}));
    }
}

fn fixture_state() -> super::AppState {
    use std::sync::{Arc, OnceLock, atomic::AtomicBool};
    let sessions = Arc::new(super::SessionManager::new());
    let metadata = super::pty::monitor::new_metadata_store();
    let session_state = super::session_state::SessionStateStore::new();
    let status_feed = super::status_feed::StatusFeed::new(session_state.clone());
    super::AppState {
        session_manager: sessions.clone(),
        scrollback_dir: OnceLock::new(),
        session_state_store: session_state.clone(),
        status_feed,
        frontend_visible: Arc::new(AtomicBool::new(true)),
        metadata_store: metadata.clone(),
        livebrief_service: super::livebrief::LiveBriefService::new(sessions.clone(), metadata),
        hook_service: super::agent_state::HookService::with_session_manager(session_state, sessions),
        window_registry: super::window_registry::WindowRegistry::new(),
    }
}

fn register_process(builder: tauri::Builder<tauri::Wry>, trace: &std::path::Path, wrong_plugin: bool) -> tauri::Builder<tauri::Wry> {
    let trial = super::agent_wire::Trial::read_at_startup(Ok(trace.with_extension("runtime")));
    assert!(trial.generation().is_none(), "process parity fixture must actually boot OFF");
    if wrong_plugin {
        return super::agent_wire::probe_wrong_process_plugin(builder, trial);
    }
    super::agent_wire::register_process_plugin(builder, trial)
}

pub fn run() {
    super::test_profile::init_from_args().expect("valid isolated profile");
    let args: Vec<_> = std::env::args().collect();
    assert_eq!(args.len(), 6);
    let mode = args[3].clone();
    let route = args[4].clone();
    // The inherited WebView reply fixture has its own fixed profile.
    let profile = if route == "ipc" { "c2b-native-probe" } else { PROFILE };
    assert_eq!(super::test_profile::name(), Some(profile));
    let trace = PathBuf::from(&args[5]);
    let events = trace.clone();
    let forward_event_code = route == "exit-forwarded";
    assert!(matches!(mode.as_str(), "legacy" | "candidate" | "drop-child" | "zero-exit" | "wrong-plugin" | "veto"));
    let trace_state = RunLoopTrace { path: trace.clone(), veto_restart: mode == "veto" };
    let dispatch: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
        if mode == "legacy" { Box::new(super::legacy_app_handler()) } else { Box::new(super::app_handler()) };
    let drop_child = mode == "drop-child";
    let code_zero = mode == "zero-exit";
    let app = register_process(tauri::Builder::default(), &trace, mode == "wrong-plugin")
        .manage(trace_state)
        .manage(fixture_state())
        .manage(std::sync::Arc::new(super::cli_accounts::setup_token::SetupTokenRegistry::default()))
        .invoke_handler(move |invoke| {
            if drop_child && invoke.message.command() == "webpane_push_result" { return true; }
            dispatch(invoke)
        })
        .setup(move |app| {
            let main = app.get_window("main").expect("hidden main window");
            main.add_child(tauri::WebviewBuilder::new("web-pane-fixture", WebviewUrl::App("index.html".into())),
                tauri::LogicalPosition::new(0.0, 0.0), tauri::LogicalSize::new(20.0, 20.0))?;
            let app = app.handle().clone();
            std::thread::spawn(move || scenario(&app, &route, trace, code_zero));
            Ok(())
        })
        .build(context())
        .expect("isolated IPC fixture");
    let mut requested_exit = None;
    app.run(move |app, event| {
        let exiting = matches!(&event, RunEvent::Exit);
        match &event {
            RunEvent::ExitRequested { code, .. } => {
                trace_row(&events, json!({"event":"exit-requested","code":code}));
                requested_exit = *code;
            }
            RunEvent::Exit => trace_row(&events, json!({"event":"exit"})),
            _ => {}
        }
        super::commands::window::handle_app_run_event(app, event);
        if exiting && forward_event_code {
            std::process::exit(requested_exit.unwrap_or(93));
        }
    });
}

fn invoke(view: Webview, command: &str, args: Value) -> Value {
    let (send, recv) = mpsc::channel();
    let key = view.app_handle().invoke_key().to_owned();
    let app = view.app_handle().clone();
    let command = command.to_owned();
    let expected = command.clone();
    app.run_on_main_thread(move || {
        view.on_message(InvokeRequest {
            cmd: command, callback: CallbackFn(1), error: CallbackFn(2),
            url: "tauri://localhost/index.html".parse().unwrap(),
            body: args.into(), headers: Default::default(), invoke_key: key,
        }, Box::new(move |_, _, response, _, _| {
            let value = match response {
                InvokeResponse::Ok(_) => json!({"reply":"ok"}),
                InvokeResponse::Err(reason) => json!({"reply":"error","reason":reason.0}),
            };
            let _ = send.send(value);
        }));
    }).unwrap();
    match recv.recv_timeout(Duration::from_secs(2)) {
        Ok(value) => value,
        Err(_) => json!({"reply":"missing","command":expected}),
    }
}

fn trace_row(path: &std::path::Path, value: Value) {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
    writeln!(file, "{value}").unwrap();
    file.sync_all().unwrap();
}

fn scenario(app: &AppHandle, route: &str, path: PathBuf, zero: bool) {
    let primary = app.get_webview("main").unwrap();
    let child = app.get_webview("web-pane-fixture").unwrap();
    match route {
        "ipc" => {
            let (replies, observe_origin) = super::commands::webpane::agent_wire_probe_replies(&child, &primary);
            for (command, value) in replies {
                trace_row(&path, json!({"command":command, "observation":invoke(child.clone(),command,value)}));
            }
            for (view, command, value) in [
                (&child, "get_test_profile", json!({})),
                (&primary, "is_directory", json!({"path":true})),
                (&primary, "fixture_unregistered", json!({})),
            ] {
                trace_row(&path, json!({"command":command, "observation":invoke(view.clone(),command,value)}));
            }
            trace_row(&path, json!({"originalRecipients":observe_origin()}));
            trace_row(&path, json!({"command":"agent_wire_start", "observation": invoke(primary, "agent_wire_start", json!({"request":"invalid"}))}));
            app.exit(0);
        }
        "exit-valid" | "exit-forwarded" => {
            let code = if zero { 0 } else { 7 };
            trace_row(&path, json!({"probe":"exit","requested":7}));
            let reply = invoke(primary, "plugin:process|exit", json!({"code":code}));
            if reply["reply"] == "error" { trace_row(&path, reply); }
            std::thread::sleep(Duration::from_millis(500));
            app.exit(91);
        }
        "exit-zero" => {
            trace_row(&path, json!({"probe":"exit","requested":0}));
            let _ = invoke(primary, "plugin:process|exit", json!({"code":0}));
            std::thread::sleep(Duration::from_millis(500));
            app.exit(91);
        }
        "refused" => {
            trace_row(&path, invoke(child, "plugin:process|exit", json!({"code":7})));
            trace_row(&path, json!({"fixtureTeardown":true}));
            app.exit(0);
        }
        "restart" | "restart-secondary" => {
            if path.exists() {
                trace_row(&path, json!({"profile":super::test_profile::name()}));
                app.exit(0);
            } else {
                let source = if route == "restart-secondary" {
                    app.get_webview("mycmux-w1").unwrap()
                } else {
                    primary
                };
                trace_row(&path, json!({"restartRequestedBy":source.label()}));
                let reply = invoke(source, "plugin:process|restart", json!({}));
                if reply["reply"] == "error" {
                    trace_row(&path, reply);
                }
                std::thread::sleep(Duration::from_millis(500));
                app.exit(92);
            }
        }
        _ => app.exit(99),
    }
}
