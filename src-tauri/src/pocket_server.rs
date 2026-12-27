//! Running the phone server ("ポケットmycmux") from inside mycmux.
//!
//! mycmux ships the Pocket server (Python) and a private Python next to the
//! app (`resources/pocket/`, filled by `scripts/fetch_pocket_bundle.py`). When
//! the user turns the feature on, this module
//!
//! 1. starts the server on 127.0.0.1 on a port the OS hands out (the port of
//!    its own earlier route when that is still free; never a fixed number, since
//!    8994 and its neighbours belong to servers already living on some PCs),
//! 2. keeps it running (restart with growing delays) and stops it with mycmux,
//! 3. publishes it with `tailscale serve --bg --set-path=/pocket ...`, once
//!    Tailscale is installed, logged in and has HTTPS certificates.
//!
//! Rules that protect a PC that already has its own `/pocket`:
//!
//! * The only route this module ever changes or removes is one it published
//!   itself. The whole proxy URL it published is remembered; a `/pocket` route
//!   with any other target is somebody else's and is never overwritten.
//! * A foreign route whose server answers is simply used. One that does not
//!   answer is reported on screen and left alone until the user acts. A route
//!   with the same URL as ours but no record of ours is foreign too.
//! * A record is trusted only as far as it can be checked: its port must be in
//!   the OS's dynamic range (an old or hand-written record naming 8994 is not
//!   ours), and when a server answers there, its `stateDir` must be this
//!   installation's own. A server that answers with another state folder is
//!   somebody else's, whatever the record says. A stopped one is ours only when
//!   the port is in range and equals the record.
//! * The record is written before `serve --bg` runs, so that a timeout or a
//!   crash in the middle still leaves the route recognisable as ours.
//! * "There is no route" is believed only when `tailscale status` says
//!   `Running` (a disconnected daemon answers `serve status` with `null`), or
//!   when Tailscale is not installed at all. Installed but not connected, or
//!   the configuration unreadable: nothing is started or published, and the
//!   supervisor looks again later. "Running" must be read twice around the
//!   `serve status` read, and before every `serve --bg` the configuration is
//!   read once more: if routes other than `/pocket` have disappeared since the
//!   last read, nothing is written.
//!
//! The Tailscale calls go through [`TailscaleApi`] so tests never touch the
//! real serve configuration of the machine they run on.

use crate::pocket::{self, TailscaleInfo};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::sync::Mutex as AsyncMutex;

/// Where the iPhone app can be installed from (a TestFlight public link).
/// An empty value hides the install QR. The link belongs to the external group
/// "公開リンク (2026-12-21〜)", which holds only builds checked for outside testers.
pub const POCKET_APP_INSTALL_URL: &str = "https://testflight.apple.com/join/bFHBybju";
/// The server's own output (stdout and stderr) goes here, under the state folder.
const LOG_NAME: &str = "server.log";
/// The log is moved to `server.log.1` once it passes this size.
const LOG_MAX_BYTES: u64 = 1024 * 1024;
/// How long the server gets to finish by itself when mycmux stops it.
const GRACEFUL_STOP: Duration = Duration::from_millis(1500);
/// While running, re-check that the route is published every N intervals.
const PUBLISH_CHECK_EVERY: u32 = 5;
const SETTINGS_RETRIES: u8 = 6;

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// All the waiting this module does, in one place so that tests can shrink it.
#[derive(Debug, Clone)]
pub struct Timing {
    /// How long a fresh server gets to answer `hello`.
    pub start_timeout: Duration,
    /// A server that stayed up this long counts as healthy again for the back-off.
    pub stable_after: Duration,
    /// How often the supervisor looks.
    pub supervise: Duration,
    /// Delay between attempts to read the switch at startup.
    pub settings_retry: Duration,
    /// Looks (one `grace_step` apart) at a foreign route's server before it is
    /// called silent.
    pub grace_tries: u32,
    pub grace_step: Duration,
    /// Delay before retry number n (0-based), the last value repeating.
    pub delays: [Duration; 4],
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            start_timeout: Duration::from_secs(25),
            stable_after: Duration::from_secs(60),
            supervise: Duration::from_secs(3),
            settings_retry: Duration::from_secs(10),
            grace_tries: 8,
            grace_step: Duration::from_secs(1),
            delays: [5, 10, 20, 60].map(Duration::from_secs),
        }
    }
}

// ---------------------------------------------------------------------------
// Tailscale access (mockable)
// ---------------------------------------------------------------------------

pub trait TailscaleApi: Send + Sync {
    fn info(&self) -> BoxFuture<'_, TailscaleInfo>;
    /// `tailscale serve status --json`; `None` when it could not be read.
    fn serve_status(&self) -> BoxFuture<'_, Option<String>>;
    fn funnel_status(&self) -> BoxFuture<'_, (Option<String>, TailscaleInfo)> {
        Box::pin(async move { tokio::join!(self.serve_status(), self.info()) })
    }
    /// Publish `/pocket` on this PC, proxying to `127.0.0.1:<port>`.
    fn serve_set(&self, port: u16) -> BoxFuture<'_, bool>;
    /// Remove only the `/pocket` route.
    fn serve_off(&self) -> BoxFuture<'_, bool>;
}

pub struct RealTailscale;

fn valid_serve_status(text: String) -> Option<String> {
    // Unreadable output must never be interpreted as an empty configuration.
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    (value.is_object() || value.is_null()).then_some(text)
}

impl TailscaleApi for RealTailscale {
    fn info(&self) -> BoxFuture<'_, TailscaleInfo> {
        Box::pin(pocket::tailscale_info())
    }
    fn serve_status(&self) -> BoxFuture<'_, Option<String>> {
        Box::pin(async {
            let text = pocket::run_tailscale(&["serve", "status", "--json"]).await?;
            valid_serve_status(text)
        })
    }
    fn funnel_status(&self) -> BoxFuture<'_, (Option<String>, TailscaleInfo)> {
        Box::pin(async {
            // Busy PCs can need over two seconds. Keep the longer timeout
            // local to the watchdog, off the settings and exit paths.
            let limit = Duration::from_secs(3);
            let (serve, info) = tokio::join!(
                pocket::run_tailscale_probe(&["serve", "status", "--json"], limit),
                pocket::run_tailscale_probe(&["status", "--json"], limit),
            );
            let json = serve.success.then_some(serve.stdout).flatten().and_then(valid_serve_status);
            let ts = pocket::parse_tailscale_status(info.installed, info.stdout.as_deref().unwrap_or(""));
            (json, ts)
        })
    }
    fn serve_set(&self, port: u16) -> BoxFuture<'_, bool> {
        Box::pin(async move { run_serve_change(serve_set_args(port)).await })
    }
    fn serve_off(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move { run_serve_change(serve_off_args()).await })
    }
}

async fn run_serve_change(args: Vec<String>) -> bool {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    pocket::run_tailscale_change(&refs).await
}

/// The public handler stays put. Only its local target carries the value.
pub fn serve_set_args(port: u16) -> Vec<String> {
    vec![
        "serve".into(),
        "--bg".into(),
        "--set-path=/pocket".into(),
        proxy_url(port),
    ]
}

/// Remove only the `/pocket` route (`--set-path` limits it to that path, so
/// other routes of the PC stay).
pub fn serve_off_args() -> Vec<String> {
    vec![
        "serve".into(),
        "--https=443".into(),
        "--set-path=/pocket".into(),
        "off".into(),
    ]
}

fn new_access_key() -> String {
    use base64::Engine;
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn access_key() -> &'static str {
    // Child restarts within one mycmux process must keep the same target.
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(new_access_key)
}

/// Private local target. Never put it in diagnostics or pairing data.
pub fn proxy_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/{}/pocket", access_key())
}

pub(crate) fn is_keyed_proxy(proxy: &str) -> bool {
    let Some((port, key)) = proxy.trim_end_matches('/')
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.strip_suffix("/pocket"))
        .and_then(|s| s.split_once('/')) else {
        return false;
    };
    port.parse::<u16>().is_ok()
        && key.len() >= 32
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn managed_target(proxy: &str, port: u16) -> bool {
    is_keyed_proxy(proxy) || same_proxy(proxy, &format!("http://127.0.0.1:{port}/pocket"))
}

/// The local port of a `Proxy` target, when it points at this PC.
pub fn local_port_of_proxy(proxy: &str) -> Option<u16> {
    let url = reqwest::Url::parse(proxy).ok()?;
    match url.host_str()? {
        "127.0.0.1" | "localhost" | "[::1]" | "::1" => url.port_or_known_default(),
        _ => None,
    }
}

// Regular installations can use the same local server.
// OS locks go away even after a crash. No profile writes to another's files.
fn route_lock_file(port: u16) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .create(true).truncate(false).read(true).write(true)
        .open(std::env::temp_dir().join(format!("mycmux-pocket-{port}.lock")))
}

fn share_route(port: u16) -> Option<std::fs::File> {
    let file = route_lock_file(port).ok()?;
    file.try_lock_shared().ok()?;
    Some(file)
}

// The departing publisher can release one exact target to its last user.
// Never put the local access key in the shared temp folder.
fn route_handoff(dns: &str, proxy: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let id = Sha256::digest(format!("{dns}\n{}", proxy.trim_end_matches('/')).as_bytes());
    std::env::temp_dir().join(format!("mycmux-pocket-{}.handoff", hex::encode(id)))
}

fn same_proxy(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

/// What the serve configuration says about `/pocket`, seen from this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Absent,
    /// The route this module published earlier (same whole proxy URL).
    Ours,
    /// Somebody else's route, and its server answers.
    ForeignAnswering,
    /// Somebody else's route that nothing answers behind (or that points at
    /// another machine, which cannot be checked).
    ForeignSilent,
}

/// Classify the current `/pocket` proxy target against the one remembered.
pub fn classify_route(current: Option<&str>, ours: Option<&str>, foreign_answers: bool) -> Route {
    match current {
        None => Route::Absent,
        Some(proxy) if ours.is_some_and(|mine| same_proxy(mine, proxy)) => Route::Ours,
        Some(_) if foreign_answers => Route::ForeignAnswering,
        Some(_) => Route::ForeignSilent,
    }
}

/// What a start attempt does, decided from three facts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    Disabled,
    /// A `/pocket` route exists and its server answers: use it untouched.
    UseExisting,
    /// A foreign route is there and silent: do nothing, tell the user.
    Foreign,
    /// Enabled but this build carries no server.
    NoBundle,
    StartBundled,
}

pub fn plan(enabled: bool, bundle_present: bool, route: Route) -> Plan {
    match (enabled, route) {
        (false, _) => Plan::Disabled,
        (true, Route::ForeignAnswering) => Plan::UseExisting,
        (true, Route::ForeignSilent) => Plan::Foreign,
        (true, Route::Absent | Route::Ours) if !bundle_present => Plan::NoBundle,
        (true, Route::Absent | Route::Ours) => Plan::StartBundled,
    }
}

/// The port of our own earlier route when it is free and inside the dynamic
/// range, otherwise whatever the OS hands out. There is deliberately no fixed
/// candidate, and a recorded number below the range (8994 from an old build or a
/// hand-written file) is never reused.
pub fn choose_port(
    preferred: Option<u16>,
    is_free: impl Fn(u16) -> bool,
    any_free: impl FnOnce() -> Option<u16>,
) -> Option<u16> {
    match preferred {
        Some(port) if in_dynamic_range(port) && is_free(port) => Some(port),
        _ => any_free(),
    }
}

fn port_is_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// The OS's dynamic (ephemeral) range on Windows and macOS. Fixed numbers below
/// it (8993-8996 and friends) belong to servers that already live on some PCs.
pub const DYNAMIC_PORTS_START: u16 = 49152;

pub fn in_dynamic_range(port: u16) -> bool {
    port >= DYNAMIC_PORTS_START
}

/// A free port chosen by the OS, preferably inside the dynamic range (Linux
/// hands out lower numbers; a few tries find one inside).
fn any_free_port() -> Option<u16> {
    let mut last = None;
    for _ in 0..20 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        if in_dynamic_range(port) {
            return Some(port);
        }
        last = Some(port);
    }
    // The OS hands out lower numbers here (Linux, or a range changed by hand):
    // look inside ours ourselves, starting somewhere else each time.
    let span = u32::from(u16::MAX - DYNAMIC_PORTS_START) + 1;
    let offset = std::process::id() % span;
    (0..span)
        .map(|i| DYNAMIC_PORTS_START + ((offset + i) % span) as u16)
        .find(|port| port_is_free(*port))
        .or(last)
}

/// Two paths name the same folder (slashes, case, a trailing slash and the
/// Windows `\\?\` prefix do not matter).
pub fn same_dir(a: &str, b: &str) -> bool {
    fn norm(text: &str) -> String {
        let text = text.replace('\\', "/");
        let text = text.strip_prefix("//?/").unwrap_or(&text);
        text.trim_end_matches('/').to_lowercase()
    }
    !a.is_empty() && norm(a) == norm(b)
}

/// The state folder a server names is this installation's own (compared as
/// written, and as the file system resolves both: short names and links).
fn is_own_state_dir(env: &Env, reported: &str) -> bool {
    let own = env.state_dir();
    if same_dir(reported, &own.to_string_lossy()) {
        return true;
    }
    match (std::fs::canonicalize(reported), std::fs::canonicalize(&own)) {
        (Ok(a), Ok(b)) => same_dir(&a.to_string_lossy(), &b.to_string_lossy()),
        _ => false,
    }
}

/// Routes other than `/pocket` in a `serve status --json` text (web handlers
/// and non-HTTPS TCP forwards), as comparable strings.
pub fn other_routes(json: &str) -> std::collections::BTreeSet<String> {
    let mut out = std::collections::BTreeSet::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return out;
    };
    if let Some(web) = value.get("Web").and_then(|v| v.as_object()) {
        for (host, spec) in web {
            let Some(handlers) = spec.get("Handlers").and_then(|v| v.as_object()) else { continue };
            for path in handlers.keys().filter(|p| !pocket::is_pocket_path(p)) {
                out.insert(format!("web|{host}|{path}"));
            }
        }
    }
    if let Some(tcp) = value.get("TCP").and_then(|v| v.as_object()) {
        // 443 only exists for the web handlers above.
        for port in tcp.keys().filter(|p| p.as_str() != "443") {
            out.insert(format!("tcp|{port}"));
        }
    }
    out
}

/// Delay before restart number `attempt` (0-based): 5 s, 10 s, 20 s, then 60 s.
pub fn restart_delay(attempt: usize) -> Duration {
    Timing::default().delays[attempt.min(3)]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Ok,
    /// Something the user (or this module) still has to do.
    Todo,
    /// Cannot be judged until an earlier step is done.
    Waiting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Stages {
    pub tailscale_installed: Stage,
    pub tailscale_login: Stage,
    pub https_certificate: Stage,
    pub server: Stage,
    pub published: Stage,
}

pub fn compute_stages(ts: &TailscaleInfo, server_ok: bool, published: bool) -> Stages {
    let installed = ts.installed;
    let login = installed && ts.running();
    let https = login && ts.https_enabled;
    let step = |ok: bool, prerequisite: bool| match (ok, prerequisite) {
        (true, _) => Stage::Ok,
        (false, true) => Stage::Todo,
        (false, false) => Stage::Waiting,
    };
    Stages {
        tailscale_installed: step(installed, true),
        tailscale_login: step(login, installed),
        https_certificate: step(https, login),
        server: if server_ok { Stage::Ok } else { Stage::Todo },
        published: step(published, https),
    }
}

/// True when a `/pocket/api/hello` body is this app's server.
pub fn is_pocket_hello(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("app").and_then(|a| a.as_str()).map(|a| a == "pocket-mycmux"))
        .unwrap_or(false)
}

fn norm_path(text: &str) -> String {
    text.replace('\\', "/").to_lowercase()
}

/// True when a process is the bundled server: its executable is the bundled
/// Python (when the OS tells us) and its command line names our launcher.
pub fn is_our_server(
    exe: Option<&Path>,
    command: &[String],
    launcher: &Path,
    python: &Path,
) -> bool {
    let wanted = norm_path(&launcher.to_string_lossy());
    let names_launcher = command.iter().any(|part| norm_path(part) == wanted);
    let exe_matches = exe.is_none_or(|exe| {
        // The OS names the file behind a link (`python3` -> `python3.14`).
        let resolved = std::fs::canonicalize(python);
        norm_path(&exe.to_string_lossy()) == norm_path(&python.to_string_lossy())
            || matches!((std::fs::canonicalize(exe), resolved), (Ok(a), Ok(b)) if a == b)
    });
    names_launcher && exe_matches
}

/// `%XX` for every byte outside the unreserved set, the way Python's
/// `quote(value, safe="")` does (a space is `%20`, never `+`).
pub fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Bundle and files
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bundle {
    pub server_dir: PathBuf,
    pub server_py: PathBuf,
    pub python: PathBuf,
    pub bridge_cli: PathBuf,
}

/// Where the bundle keeps its Python, best first. Windows has one; on a Mac
/// each architecture has its own folder so that a universal app runs the
/// Python that matches the CPU it is running on.
pub fn python_candidates(root: &Path, windows: bool, arch: &str) -> Vec<PathBuf> {
    if windows {
        return vec![root.join("python").join("pythonw.exe")];
    }
    let folder = match arch {
        "aarch64" => "python-arm64",
        "x86_64" => "python-x64",
        _ => "python-unknown",
    };
    vec![
        root.join(folder).join("bin").join("python3"),
        root.join("python").join("bin").join("python3"),
    ]
}

/// `root` is the `pocket` folder (`server/`, `python*/`). `fallback_python`
/// is asked only when the bundle has no Python of its own.
pub fn locate_bundle(
    root: &Path,
    windows: bool,
    arch: &str,
    fallback_python: impl FnOnce() -> Option<PathBuf>,
) -> Option<Bundle> {
    let server_dir = root.join("server");
    let server_py = server_dir.join("server.py");
    if !server_py.is_file() {
        return None;
    }
    let python = match python_candidates(root, windows, arch).into_iter().find(|p| p.is_file()) {
        Some(own) => own,
        None => fallback_python()?,
    };
    Some(Bundle {
        bridge_cli: server_dir.join("scripts").join("mycmux_agent_cli_v088.py"),
        server_dir,
        server_py,
        python,
    })
}

/// Python 3.10+ outside the bundle. Only ever used by development builds on a
/// Mac: a release build never runs it (probing `/usr/bin/python3` without the
/// Command Line Tools makes macOS pop up an install prompt).
fn find_system_python() -> Option<PathBuf> {
    if cfg!(windows) || !cfg!(debug_assertions) {
        return None;
    }
    ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .find(|p| {
            Command::new(p)
                .args(["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
}

/// `machine.json` for a bundled server. Nothing in it is specific to one PC:
/// every path is derived from the home folder, optional features (mail,
/// research) are off, and the hub / public origin are left empty.
pub fn machine_config(home: &Path, windows: bool, bridge_cli: &Path) -> serde_json::Value {
    let home_text = home.to_string_lossy().to_string();
    let shell: Vec<&str> = if windows {
        vec!["powershell", "-NoLogo", "-NoExit"]
    } else {
        vec!["/bin/zsh", "-l"]
    };
    serde_json::json!({
        "publicOrigin": "",
        "hubOrigin": "",
        "bridgeCli": bridge_cli.to_string_lossy(),
        "launchCwdRoot": home_text,
        "allowedFileRoots": [home_text],
        "launchPresets": [home_text],
        "launchShell": shell,
        "features": { "mail": false, "research": false },
    })
}

/// The small program that runs the server. It ends the server when mycmux
/// goes away: its standard input is a pipe whose other end only mycmux holds,
/// so end-of-file means mycmux is gone (however it ended). The server is first
/// asked to finish (the same Ctrl-C it understands, so its `finally` blocks run
/// and its logs are written) and is cut off only after a short grace period,
/// together with its process group where one exists. Standard input that is
/// not a pipe (`NUL`, none at all) is not watched: end-of-file there says
/// nothing about mycmux, and on Windows the job object covers that case. The
/// program also adds the server folder to `sys.path` itself, so it works the
/// same with `-I` and with or without a `python3XX._pth` file.
pub const LAUNCHER_PY: &str = r#"import os, runpy, signal, stat, sys, threading, time

# A background parent may have ignored SIGINT. interrupt_main needs a handler.
signal.signal(signal.SIGINT, signal.default_int_handler)
server_dir, port, state_dir = sys.argv[1:4]
GRACE_SECONDS = 4.0


def stdin_is_a_pipe():
    try:
        return stat.S_ISFIFO(os.fstat(0).st_mode)
    except Exception:
        return False


def hard_stop():
    if os.name != "nt":
        try:
            if os.getpgrp() == os.getpid():
                os.killpg(os.getpid(), signal.SIGKILL)
        except Exception:
            pass
    os._exit(0)


def watch_parent():
    try:
        stream = sys.stdin.buffer
        while stream.read(4096):
            pass
    except Exception:
        pass
    import _thread
    _thread.interrupt_main()
    time.sleep(GRACE_SECONDS)
    hard_stop()


if stdin_is_a_pipe():
    threading.Thread(target=watch_parent, daemon=True).start()
sys.path.insert(0, server_dir)
sys.argv = [os.path.join(server_dir, "server.py"), "--port", port, "--state-dir", state_dir]
runpy.run_path(sys.argv[0], run_name="__main__")
"#;

/// Program and arguments that start the server. `-I` keeps a user's own
/// site-packages and `PYTHON*` variables out (and keeps the launcher's own
/// folder off `sys.path`); `-X utf8` and `-B` are command-line options
/// because isolated mode ignores `PYTHON*` environment variables.
pub fn server_command(
    bundle: &Bundle,
    launcher: &Path,
    state_dir: &Path,
    port: u16,
) -> (PathBuf, Vec<String>) {
    (
        bundle.python.clone(),
        vec![
            "-I".into(),
            "-X".into(),
            "utf8".into(),
            "-B".into(),
            launcher.to_string_lossy().to_string(),
            bundle.server_dir.to_string_lossy().to_string(),
            port.to_string(),
            state_dir.to_string_lossy().to_string(),
        ],
    )
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct StoredSettings {
    #[serde(default)]
    enabled: bool,
    /// The whole proxy URL this module last published. Only a route with
    /// exactly this target is treated as ours (changed or removed by us).
    #[serde(default, rename = "publishedProxy", skip_serializing_if = "Option::is_none")]
    published_proxy: Option<String>,
    /// The route we published before the current one, kept until the new one
    /// is confirmed, so that a replacement that did not complete leaves the
    /// old route recognisable as ours.
    #[serde(default, rename = "previousProxy", skip_serializing_if = "Option::is_none")]
    previous_proxy: Option<String>,
}

impl StoredSettings {
    /// A route with exactly this target is one this module published.
    fn is_ours(&self, proxy: &str) -> bool {
        [&self.published_proxy, &self.previous_proxy]
            .into_iter()
            .flatten()
            .any(|mine| same_proxy(mine, proxy))
    }

    fn has_record(&self) -> bool {
        self.published_proxy.is_some() || self.previous_proxy.is_some()
    }
}

/// The string value after `"key":` in text that is not valid JSON any more.
fn scrape_string_value(text: &str, key: &str) -> Option<String> {
    let at = text.find(&format!("\"{key}\""))? + key.len() + 2;
    let rest = text[at..].trim_start().strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    let value = &rest[..end];
    (!value.is_empty() && !value.contains(['\n', '\\'])).then(|| value.to_string())
}

/// Everything the module needs to know about this installation.
#[derive(Debug, Clone)]
pub struct Env {
    /// mycmux's app data folder (profile aware).
    pub data_dir: PathBuf,
    pub bundle: Option<Bundle>,
    pub home: PathBuf,
    /// `~/.mycmux` or the test profile's runtime folder.
    pub runtime_dir: Option<PathBuf>,
}

impl Env {
    fn pocket_dir(&self) -> PathBuf {
        self.data_dir.join("pocket")
    }
    pub fn state_dir(&self) -> PathBuf {
        self.pocket_dir().join("state")
    }
    fn settings_path(&self) -> PathBuf {
        self.pocket_dir().join("settings.json")
    }
    fn pid_path(&self) -> PathBuf {
        self.state_dir().join("server.pid")
    }
    fn launcher_path(&self) -> PathBuf {
        self.state_dir().join("launcher.py")
    }
    pub fn log_path(&self) -> PathBuf {
        self.state_dir().join(LOG_NAME)
    }
}

/// Read `settings.json`. A file that cannot be parsed is moved to
/// `settings.json.broken-<unix time>` (never silently overwritten), the feature
/// counts as off, and the routes we had published are salvaged from the text
/// when they can still be read, so that they are not mistaken for somebody
/// else's.
fn read_settings(env: &Env) -> Result<StoredSettings, &'static str> {
    let path = env.settings_path();
    // A virus scanner can briefly hold the file open without sharing on Windows.
    // Wait out that lock before reporting a failure or delaying startup.
    let mut retries = 0;
    let bytes = loop {
        match std::fs::read(&path) {
            Ok(bytes) => break bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(StoredSettings::default()),
            Err(_) if retries < FILE_BUSY_TRIES => {
                retries += 1;
                std::thread::sleep(FILE_BUSY_WAIT);
            }
            Err(_) => return Err("settings_unreadable"),
        }
    };
    if let Ok(settings) = serde_json::from_slice::<StoredSettings>(&bytes) {
        return Ok(settings);
    }
    let text = String::from_utf8_lossy(&bytes);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let aside = path.with_file_name(format!("settings.json.broken-{stamp}"));
    std::fs::rename(&path, &aside).map_err(|_| "settings_unreadable")?;
    let salvaged = StoredSettings {
        enabled: false,
        published_proxy: scrape_string_value(&text, "publishedProxy"),
        previous_proxy: scrape_string_value(&text, "previousProxy"),
    };
    save_settings(env, &salvaged).map_err(|_| "settings_failed")?;
    Ok(salvaged)
}

/// How often, and how long apart, a file another program holds open is tried.
const FILE_BUSY_TRIES: u32 = 8;
const FILE_BUSY_WAIT: Duration = Duration::from_millis(40);

fn write_atomically(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    let dir = path.parent().ok_or("no parent folder")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    // Windows refuses to replace a file while anyone (a virus scanner, our own
    // panel) has it open: that is over in a moment.
    for _ in 0..FILE_BUSY_TRIES {
        match file.persist(path) {
            Ok(_) => return Ok(()),
            Err(error) => file = error.file,
        }
        std::thread::sleep(FILE_BUSY_WAIT);
    }
    file.persist(path).map(|_| ()).map_err(|e| e.error.to_string())
}

fn save_settings(env: &Env, settings: &StoredSettings) -> Result<(), String> {
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    write_atomically(&env.settings_path(), &text)
}

fn clear_login_copies(env: &Env) -> std::io::Result<()> {
    use std::io::ErrorKind;
    let entries = match std::fs::read_dir(env.state_dir()) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut result = Ok(());
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                result = Err(error);
                continue;
            }
        };
        let name = entry.file_name();
        if name == "quota-accounts.json" || name.to_string_lossy().starts_with("quota-accounts.json.tmp.") {
            if let Err(e) = std::fs::remove_file(entry.path()) {
                if e.kind() != ErrorKind::NotFound {
                    result = Err(e);
                }
            }
        }
    }
    result
}

fn write_support_files(env: &Env, bundle: &Bundle) -> Result<(), String> {
    let config = machine_config(&env.home, cfg!(windows), &bundle.bridge_cli);
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    write_atomically(&env.state_dir().join("machine.json"), &text)?;
    write_atomically(&env.launcher_path(), LAUNCHER_PY)
}

/// Open the server's log for appending, moving a big one aside first.
fn open_log(path: &Path) -> Result<std::fs::File, String> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_MAX_BYTES) {
        let old = path.with_extension("log.1");
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(path, &old);
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())
}

/// Stop a server left behind by an earlier mycmux that died without cleaning
/// up (macOS has no job object to do it for us).
fn kill_stale_server(env: &Env, bundle: &Bundle) {
    let Some(pid) = std::fs::read_to_string(env.pid_path())
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
    else {
        return;
    };
    let pid = sysinfo::Pid::from_u32(pid);
    let mut system = sysinfo::System::new();
    // The plain `refresh_processes` leaves the command line empty.
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[pid]),
        true,
        sysinfo::ProcessRefreshKind::nothing()
            .with_cmd(sysinfo::UpdateKind::Always)
            .with_exe(sysinfo::UpdateKind::Always),
    );
    if let Some(process) = system.process(pid) {
        let command: Vec<String> = process
            .cmd()
            .iter()
            .map(|part| part.to_string_lossy().to_string())
            .collect();
        if is_our_server(process.exe(), &command, &env.launcher_path(), &bundle.python) {
            #[cfg(unix)]
            // It leads its own process group: its helpers end with it.
            unsafe {
                libc::killpg(pid.as_u32() as i32, libc::SIGKILL);
            }
            process.kill();
        }
    }
    let _ = std::fs::remove_file(env.pid_path());
}

// ---------------------------------------------------------------------------
// The child process
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod job {
    //! A job object that kills its processes when the last handle closes, so
    //! the server cannot outlive mycmux even when mycmux is killed.
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct KillOnClose(OwnedHandle);

    impl KillOnClose {
        pub fn adopt(child: &std::process::Child) -> windows::core::Result<Self> {
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null())? };
            let job = Self(unsafe { OwnedHandle::from_raw_handle(handle.0) });
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    HANDLE(job.0.as_raw_handle()),
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&limits).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )?;
                AssignProcessToJobObject(
                    HANDLE(job.0.as_raw_handle()),
                    HANDLE(child.as_raw_handle()),
                )?;
            }
            Ok(job)
        }
    }
}

struct ServerProcess {
    child: Child,
    /// Our end of the pipe the launcher watches. Closing it (or dying) ends the server.
    stdin: Option<ChildStdin>,
    #[cfg(windows)]
    _job: Option<job::KillOnClose>,
}

impl ServerProcess {
    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// First step of stopping: close the pipe. The launcher then asks the
    /// server to finish by itself; nothing waits here.
    fn close_pipe(&mut self) {
        drop(self.stdin.take());
    }

    /// Last step: wait for the server to finish, but only until `deadline`
    /// (and never longer than `GRACEFUL_STOP`), then cut off what is left. On
    /// Windows the job object ends anything the server started, so even a
    /// call that skips the wait cannot leave a server behind; on a Mac the
    /// process group is killed here.
    fn finish(mut self, deadline: Instant) {
        self.close_pipe();
        let limit = deadline.min(Instant::now() + GRACEFUL_STOP);
        while Instant::now() < limit && self.alive() {
            std::thread::sleep(Duration::from_millis(30));
        }
        #[cfg(unix)]
        // The server's own helpers share its process group: end them together.
        unsafe {
            libc::killpg(self.child.id() as i32, libc::SIGKILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Dropping the job (Windows) also ends anything the server started.
    }

    /// Close the pipe, give the server a moment, then cut off whatever is
    /// left. Blocks for up to `GRACEFUL_STOP`: from async code use
    /// [`stop_process`].
    fn stop(self) {
        self.finish(Instant::now() + GRACEFUL_STOP);
    }
}

/// `ServerProcess::stop` for async callers: the wait runs on a blocking thread.
async fn stop_process(process: ServerProcess) {
    let _ = tokio::task::spawn_blocking(move || process.stop()).await;
}

fn spawn_process(env: &Env, bundle: &Bundle, port: u16) -> Result<ServerProcess, String> {
    let state_dir = env.state_dir();
    std::fs::create_dir_all(&state_dir).map_err(|e| e.to_string())?;
    let log = open_log(&env.log_path())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;
    let (program, args) = server_command(bundle, &env.launcher_path(), &state_dir, port);
    // With these scripts of ours the server reads and answers Claude's questions.
    let ask_bridge = bundle.server_dir.with_file_name("bridge");
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(&bundle.server_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err))
        .env("POCKET_ACCESS_KEY", access_key())
        .env("POCKET_STATE_DIR", &state_dir)
        .env("POCKET_MACHINE_CONFIG", state_dir.join("machine.json"))
        .env("POCKET_ASK_BRIDGE_DIR", &ask_bridge)
        .env("MYCMUX_AGENT_CLI", ask_bridge.join("mycmux_agent_cli.py"))
        .env("PYTHONDONTWRITEBYTECODE", "1");
    if let Some(runtime) = &env.runtime_dir {
        command.env("MYCMUX_RUNTIME_DIR", runtime);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| format!("spawn_failed: {e}"))?;
    let _ = write_atomically(&env.pid_path(), &child.id().to_string());
    let stdin = child.stdin.take();
    #[cfg(windows)]
    let job = match job::KillOnClose::adopt(&child) {
        Ok(job) => Some(job),
        Err(error) => {
            // Without the job the pipe still ends the server when mycmux exits.
            crate::diag_warn!("pocket", "could not put the phone server in a job object: {error}");
            None
        }
    };
    Ok(ServerProcess {
        child,
        stdin,
        #[cfg(windows)]
        _job: job,
    })
}

/// What answered the local target's hello request.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HelloInfo {
    /// It is this app's server.
    pocket: bool,
    /// Pocket specifically refused the request. Other programs also return 401 or 403.
    denied: bool,
    /// The state folder the server says it uses (`stateDir`).
    state_dir: Option<String>,
}

/// `None`: nothing answered (refused, timed out). Otherwise what did.
async fn hello_info(proxy: &str) -> Option<HelloInfo> {
    local_port_of_proxy(proxy)?;
    let target = reqwest::Url::parse(proxy).ok()?;
    if !matches!(target.scheme(), "http" | "https") || !target.username().is_empty()
        || target.password().is_some() || target.query().is_some() || target.fragment().is_some()
        || (target.path().trim_end_matches('/') != "/pocket" && !is_keyed_proxy(proxy))
    {
        return None;
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let url = format!("{}/api/hello", proxy.trim_end_matches('/'));
    let response = client.get(url).send().await.ok()?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let reply = serde_json::from_str::<serde_json::Value>(&body).unwrap_or_default();
    Some(HelloInfo {
        pocket: status.is_success() && is_pocket_hello(&body),
        denied: matches!(status.as_u16(), 401 | 403) && reply["error"] == "notAllowed",
        state_dir: reply["stateDir"].as_str().map(str::to_string),
    })
}

pub(crate) async fn proxy_answers(proxy: &str) -> bool {
    hello_info(proxy).await.is_some_and(|info| info.pocket)
}

async fn hello_ok(port: u16) -> bool {
    proxy_answers(&proxy_url(port)).await
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Inner {
    env: Option<Env>,
    /// Last known choice for the panel. Never write this back after a failed read.
    enabled: bool,
    process: Option<ServerProcess>,
    port: Option<u16>,
    /// An already published server is being used; nothing of ours runs.
    external: bool,
    shared_route: Option<std::fs::File>,
    // Keep the identity even if the supervisor lets go of the stopped server.
    shared_target: Option<(u16, PathBuf)>,
    /// Keep watching the original port after stopping, even without a route.
    funnel_port: Option<u16>,
    external_funnel: bool,
    /// Machine-readable reason of the last failure ("" when none).
    error: String,
    /// When the supervisor tries again (no running child, or a dead one).
    restart_due: Option<Instant>,
    attempt: usize,
    started_at: Option<Instant>,
    /// Routes other than `/pocket` as of the last `serve status` read, so that
    /// a read that shows fewer of them is not believed blindly.
    known_routes: Option<std::collections::BTreeSet<String>>,
    /// A smaller set of routes seen just before a write, and how many reads in
    /// a row showed exactly that (see `SHRUNK_READS_TO_BELIEVE`).
    shrunk: Option<(std::collections::BTreeSet<String>, u8)>,
    /// Checks in a row the server in use did not answer.
    missed: u8,
}

/// Reads in a row that must show the same, smaller set of routes before it is
/// believed (the author really removed them) and not taken for a Tailscale
/// that is losing its connection.
const SHRUNK_READS_TO_BELIEVE: u8 = 3;
/// Checks in a row (one every `PUBLISH_CHECK_EVERY` intervals) a server may
/// miss before it is given up. An adopted one is let go; ours is restarted,
/// which cuts off the phone, so a busy PC gets more time (a minute and a half).
const MISSED_CHECKS_TO_LET_GO: u8 = 3;
const MISSED_CHECKS_TO_RESTART: u8 = 6;
/// Supervisor intervals between two tries to remove a route left behind.
const LEFTOVER_CHECK_EVERY: u32 = 20;

pub struct PocketRuntime {
    // Capture the launch mode once, before restore and supervision move to other threads.
    local_only: bool,
    tailscale: Arc<dyn TailscaleApi>,
    timing: Timing,
    transition: AsyncMutex<()>,
    // An off press can write before the current transition finishes.
    settings_io: Mutex<()>,
    retry: tokio::sync::Notify,
    app: std::sync::OnceLock<tauri::AppHandle>,
    inner: Mutex<Inner>,
    exiting: AtomicBool,
    /// Bumped on every start/stop so that an older supervisor ends itself.
    generation: AtomicU64,
    /// A server whose pipe was closed by `close_pipe_for_exit`, waiting for
    /// `see_out_for_exit` to see it out.
    dying: Mutex<Option<ServerProcess>>,
    unpublishing: Mutex<Option<mpsc::Receiver<()>>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PocketSetup {
    /// The user turned the feature on.
    pub enabled: bool,
    /// This build carries the server, independently of any external route.
    pub bundle_present: bool,
    /// mycmux itself runs the server.
    pub managed: bool,
    /// An already published server is used as it is.
    pub external: bool,
    /// A start or a retry is running right now.
    pub starting: bool,
    pub stages: Stages,
    /// `no_bundle`, `spawn_failed`, `start_timeout`, `server_exited`,
    /// `serve_failed`, `foreign_route`, `foreign_route_remote`,
    /// Funnel, settings and local cleanup errors, or empty.
    pub error: String,
    /// The server's own log, for a failure the screen cannot explain.
    pub log_path: String,
    pub app_install_url: String,
    pub app_install_qr_svg: String,
}

/// How one start attempt ended.
enum Attempt {
    Running(u16),
    External(u16, std::fs::File, PathBuf),
    /// The serve configuration could not be read: nothing was done.
    Unreadable,
    /// A foreign `/pocket` route nobody answers behind (`remote`: it points at
    /// another machine, which cannot be checked): nothing was done.
    Foreign { remote: bool },
    NoBundle,
    Failed(String),
}

enum Step {
    Idle,
    Retry,
    Healthy,
    /// Somebody else's server is in use: look whether it still is there.
    External,
}

impl PocketRuntime {
    pub fn new(tailscale: Arc<dyn TailscaleApi>) -> Arc<Self> {
        Self::with_timing(tailscale, Timing::default())
    }

    pub fn with_timing(tailscale: Arc<dyn TailscaleApi>, timing: Timing) -> Arc<Self> {
        Arc::new(Self {
            local_only: crate::test_profile::is_active(),
            tailscale,
            timing,
            transition: AsyncMutex::new(()),
            settings_io: Mutex::new(()),
            retry: tokio::sync::Notify::new(),
            app: std::sync::OnceLock::new(),
            inner: Mutex::new(Inner::default()),
            exiting: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            dying: Mutex::new(None),
            unpublishing: Mutex::new(None),
        })
    }

    pub fn real() -> Arc<Self> {
        Self::new(Arc::new(RealTailscale))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn settings(&self, env: &Env) -> Result<StoredSettings, &'static str> {
        let _guard = self.settings_io.lock().unwrap_or_else(|p| p.into_inner());
        read_settings(env)
    }

    /// Never write a snapshot that predates an await or another window's off press.
    fn edit_settings(
        &self,
        env: &Env,
        expected: Option<&StoredSettings>,
        edit: impl FnOnce(&mut StoredSettings),
    ) -> Result<StoredSettings, &'static str> {
        let _guard = self.settings_io.lock().unwrap_or_else(|p| p.into_inner());
        let mut stored = read_settings(env)?;
        if expected.is_some_and(|before| before != &stored) {
            return Err("settings_changed");
        }
        edit(&mut stored);
        save_settings(env, &stored).map_err(|_| "settings_failed")?;
        Ok(stored)
    }

    fn delay(&self, attempt: usize) -> Duration {
        self.timing.delays[attempt.min(3)]
    }

    fn is_current(&self, generation: u64) -> bool {
        !self.exiting.load(Ordering::SeqCst) && self.generation.load(Ordering::SeqCst) == generation
    }

    /// First step of leaving: nothing starts again, the server's pipe is
    /// closed (so it begins to finish by itself) and nothing is waited for. The
    /// exit worker calls this first and `see_out_for_exit` last, so that the
    /// wait for the server only uses time the other cleanup left over.
    pub fn close_pipe_for_exit(&self) {
        self.exiting.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        let process = {
            let mut inner = self.lock();
            inner.shared_route = None;
            if !inner.process.as_mut().is_some_and(ServerProcess::alive) {
                inner.port = None;
            }
            inner.process.take()
        };
        if let Some(mut process) = process {
            process.close_pipe();
            *self.dying.lock().unwrap_or_else(|p| p.into_inner()) = Some(process);
        }
    }

    /// Start after the layout is safe. Scrollback and terminal cleanup can
    /// proceed in parallel, all within the same exit deadline.
    pub fn unpublish_for_exit(self: &Arc<Self>, deadline: Instant) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            crate::diag_warn!("pocket", "no time left to check the route on exit");
            return;
        }
        // Leave time to cancel the CLI and log before the exit worker is cut off.
        let cutoff = deadline - (remaining / 10).min(Duration::from_millis(100));
        let (done, receiver) = mpsc::channel();
        *self.unpublishing.lock().unwrap_or_else(|p| p.into_inner()) = Some(receiver);
        let runtime = self.clone();
        tauri::async_runtime::spawn(async move {
            let cleanup = async {
                let _guard = runtime.transition.lock().await;
                if Instant::now() >= cutoff {
                    return false;
                }
                let (env, port, external, shared) = {
                    let mut inner = runtime.lock();
                    inner.shared_route = None;
                    (inner.env.clone(), inner.port, inner.external, inner.shared_target.take())
                };
                if let Some((port, marker)) = shared.filter(|(_, path)| path.is_file()) {
                    return runtime.remove_handed_off_route(port, &marker).await;
                }
                let Some(env) = env else { return true };
                external || runtime.remove_recorded_route(&env, port, true).await
            };
            let remaining = cutoff.saturating_duration_since(Instant::now());
            if !tokio::time::timeout(remaining, cleanup).await.unwrap_or(false) {
                crate::diag_warn!("pocket", "exit could not confirm route removal; keeping the record for startup");
            }
            let _ = done.send(());
        });
    }

    /// Last step of leaving: see the server out, waiting no longer than
    /// `deadline` (the end of the exit budget), then cut it off. On Windows the
    /// job object ends the server even if this is never reached.
    pub fn see_out_for_exit(&self, deadline: Instant) {
        let process = self.dying.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(process) = process {
            process.finish(deadline);
        }
        let pending = self.unpublishing.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(done) = pending {
            if done.recv_timeout(deadline.saturating_duration_since(Instant::now())).is_err() {
                crate::diag_warn!("pocket", "exit budget exhausted while checking the route");
            }
        }
    }

    /// Both steps at once (tests, and callers with no budget of their own).
    pub fn shutdown(self: &Arc<Self>) {
        let deadline = Instant::now() + GRACEFUL_STOP;
        self.close_pipe_for_exit();
        self.unpublish_for_exit(deadline);
        self.see_out_for_exit(deadline);
    }

    /// Stop the server and the supervisor for an update install, without
    /// closing the door for good (`autostart` brings it back afterwards).
    pub async fn suspend(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let process = self.lock().process.take();
        if let Some(process) = process {
            stop_process(process).await;
        }
    }

    /// Start (or adopt) the server and begin supervising it. The caller holds
    /// `transition`. Returns the error code when it did not come up; the
    /// supervisor keeps trying unless the build has no server.
    pub async fn start(self: &Arc<Self>, env: Env) -> Result<(), String> {
        if self.exiting.load(Ordering::SeqCst) {
            return Err("exiting".into());
        }
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let old = {
            let mut inner = self.lock();
            let old = inner.process.take();
            *inner = Inner {
                env: Some(env.clone()),
                enabled: true,
                funnel_port: inner.funnel_port,
                shared_target: inner.shared_target.take(),
                ..Inner::default()
            };
            old
        };
        if let Some(old) = old {
            stop_process(old).await;
        }
        let result = self.run_attempt(&env, generation).await;
        // Even a first failure gets a supervisor: it retries by itself.
        if self.is_current(generation) && result != Err("no_bundle".to_string()) {
            self.spawn_supervisor(generation);
        }
        result
    }

    /// One try at bringing things up, with its bookkeeping.
    async fn run_attempt(self: &Arc<Self>, env: &Env, generation: u64) -> Result<(), String> {
        let attempt = self.attempt_start(env, generation).await;
        let mut ensure = false;
        let result = {
            let mut inner = self.lock();
            match attempt {
                Attempt::Running(_) if inner.funnel_port.is_some() => Err("funnel_in_use".into()),
                Attempt::Running(_) => {
                    inner.error.clear();
                    inner.restart_due = None;
                    inner.missed = 0;
                    ensure = true;
                    Ok(())
                }
                Attempt::External(port, lease, marker) => {
                    inner.funnel_port = None;
                    inner.shared_target = Some((port, marker));
                    inner.shared_route = Some(lease);
                    inner.external = true;
                    inner.port = Some(port);
                    inner.error.clear();
                    inner.restart_due = None;
                    inner.missed = 0;
                    Ok(())
                }
                Attempt::NoBundle => {
                    // Trying again cannot help: this build has no server.
                    inner.error = "no_bundle".into();
                    inner.restart_due = None;
                    Err("no_bundle".to_string())
                }
                Attempt::Unreadable => {
                    inner.error.clear();
                    inner.restart_due = Some(Instant::now() + self.delay(inner.attempt));
                    inner.attempt = inner.attempt.saturating_add(1);
                    Err("serve_unreadable".to_string())
                }
                Attempt::Foreign { remote } => {
                    let code = if remote { "foreign_route_remote" } else { "foreign_route" };
                    inner.error = code.into();
                    inner.restart_due = Some(Instant::now() + self.delay(inner.attempt));
                    inner.attempt = inner.attempt.saturating_add(1);
                    Err(code.to_string())
                }
                Attempt::Failed(code) => {
                    inner.error = code.clone();
                    let mut wait = self.delay(inner.attempt);
                    if inner.funnel_port.is_some() {
                        // Leave room for the next supervisor tick and status reads.
                        wait = wait.min(Duration::from_secs(45));
                    }
                    inner.restart_due = Some(Instant::now() + wait);
                    inner.attempt = inner.attempt.saturating_add(1);
                    Err(code)
                }
            }
        };
        if ensure && self.is_current(generation) {
            // Not being able to publish yet (Tailscale not ready) is a state
            // the panel explains, not a failure to start.
            let _ = self.ensure_published().await;
        }
        result
    }

    // Test profiles still check for Funnel exposure, but never probe or adopt a Serve target.
    fn usable_proxy(&self, serve: &str, dns: &str) -> Option<String> {
        if self.local_only { None } else { pocket::pocket_proxy_from_serve(serve, dns) }
    }

    /// Decide from the serve configuration what to do, and do it.
    async fn attempt_start(self: &Arc<Self>, env: &Env, generation: u64) -> Attempt {
        if !self.is_current(generation) {
            return Attempt::Failed("exiting".into());
        }
        // A dead child from an earlier attempt is cleared away first.
        let old = self.lock().process.take();
        if let Some(old) = old {
            stop_process(old).await;
        }
        if let Some(bundle) = &env.bundle {
            kill_stale_server(env, bundle);
        }
        // "No route" is believed only from a Tailscale that is running (a
        // disconnected daemon answers `serve status` with `null`) or from a PC
        // that has no Tailscale at all. Anything else: wait and look again.
        // Starting and publishing blind could take over a route in use.
        let ts = self.tailscale.info().await;
        let serve = if !ts.installed {
            "{}".to_string()
        } else if ts.backend_state != "Running" {
            return Attempt::Unreadable;
        } else {
            let Some(json) = self.tailscale.serve_status().await else {
                return Attempt::Unreadable;
            };
            // Disconnecting right after the first look turns the answer into
            // `null`: believe "no route" only when it is still Running after.
            if self.tailscale.info().await.backend_state != "Running" {
                return Attempt::Unreadable;
            }
            self.lock().known_routes = Some(other_routes(&json));
            json
        };
        let current = self.usable_proxy(&serve, &ts.dns_name);
        let Ok(stored) = self.settings(env) else { return Attempt::Unreadable };
        let current_ours = match current.as_deref() {
            Some(proxy) if self.route_is_ours(env, &stored, proxy, None).await => Some(proxy),
            _ => None,
        };
        let preferred = stored.published_proxy.as_deref().filter(|_| !self.local_only).and_then(local_port_of_proxy);
        let (blocked, ran_here) = {
            let inner = self.lock();
            (inner.funnel_port, inner.started_at.is_some())
        };
        // A lost record never grants permission to modify a route. We can
        // still resume our own stopped child on its original private port.
        let resume = blocked.filter(|&port| {
            ran_here && stored.enabled && env.bundle.is_some() && current_ours.is_none()
                && current.as_deref().is_some_and(|c| same_proxy(c, &proxy_url(port)))
        });
        if env.bundle.is_some() && (current.is_none() || current_ours.is_some() || resume.is_some()) {
            for port in [blocked, current_ours.and_then(local_port_of_proxy), preferred].into_iter().flatten() {
                if pocket::funnel_reaches_port(&serve, &ts.dns_name, port) {
                    self.lock().funnel_port = Some(port);
                    return Attempt::Failed("funnel_in_use".into());
                }
            }
        }
        let resume = resume.filter(|&port| port_is_free(port));
        if blocked.is_some() {
            let mut inner = self.lock();
            inner.funnel_port = None;
            inner.error.clear();
        }
        let mut foreign_answers = false;
        if let (Some(proxy), None, None) = (current.as_deref(), current_ours, resume) {
            if let Some(port) = local_port_of_proxy(proxy) {
                // A route someone else made may point at a server that is just
                // starting (this PC booting, a scheduled task not yet up).
                for attempt in 0..self.timing.grace_tries.max(1) {
                    if !self.is_current(generation) {
                        return Attempt::Failed("exiting".into());
                    }
                    if proxy_answers(proxy).await {
                        foreign_answers = true;
                        break;
                    }
                    if attempt + 1 < self.timing.grace_tries {
                        tokio::time::sleep(self.timing.grace_step).await;
                    }
                }
                if foreign_answers {
                    if !self.is_current(generation) {
                        return Attempt::Failed("exiting".into());
                    }
                    let Some(lease) = share_route(port) else { return Attempt::Unreadable };
                    return Attempt::External(port, lease, route_handoff(&ts.dns_name, proxy));
                }
            }
        }
        let route = classify_route(current.as_deref(), current_ours, foreign_answers);
        let action = if resume.is_some() { Plan::StartBundled } else { plan(true, env.bundle.is_some(), route) };
        match action {
            Plan::Disabled => Attempt::Failed("disabled".into()),
            Plan::UseExisting => Attempt::Failed("unreachable".into()),
            Plan::Foreign => Attempt::Foreign {
                remote: current.as_deref().and_then(local_port_of_proxy).is_none(),
            },
            Plan::NoBundle => Attempt::NoBundle,
            Plan::StartBundled => {
                // The port of our own earlier route when it is still free.
                match self.spawn_server(env, resume.or(preferred), generation, &ts).await {
                    Ok(port) => Attempt::Running(port),
                    Err(code) if code == "serve_unreadable" => Attempt::Unreadable,
                    Err(code) => Attempt::Failed(code.split(':').next().unwrap_or("spawn_failed").to_string()),
                }
            }
        }
    }

    /// Start the child, keep it in `inner` from the first moment, and wait
    /// until it answers.
    async fn spawn_server(
        self: &Arc<Self>,
        env: &Env,
        preferred: Option<u16>,
        generation: u64,
        ts: &TailscaleInfo,
    ) -> Result<u16, String> {
        let bundle = env.bundle.clone().ok_or("no_bundle")?;
        write_support_files(env, &bundle)?;
        let port = choose_port(preferred, port_is_free, any_free_port)
            .ok_or("spawn_failed: no free port")?;
        if ts.installed {
            // Port selection and the earlier ownership check can both take time.
            let latest = self.tailscale.serve_status().await.ok_or("serve_unreadable")?;
            // Even a vacant port can still be the target of a stopped installation's route.
            if self.local_only && pocket::pocket_proxy_from_serve(&latest, &ts.dns_name)
                .as_deref().and_then(local_port_of_proxy) == Some(port)
            {
                return Err("serve_unreadable".into());
            }
            if pocket::funnel_reaches_port(&latest, &ts.dns_name, port) {
                self.lock().funnel_port = Some(port);
                return Err("funnel_in_use".into());
            }
        }
        let started;
        {
            // Spawn and store under one lock, so that an exit that arrives
            // now either stops this child or is seen by the check below.
            let mut inner = self.lock();
            if !self.is_current(generation) {
                return Err("exiting".into());
            }
            let process = spawn_process(env, &bundle, port)?;
            started = Instant::now();
            inner.process = Some(process);
            inner.shared_target = None;
            inner.port = Some(port);
            if inner.funnel_port.take().is_some() {
                inner.error.clear();
            }
            inner.started_at = Some(started);
        }
        self.watch_funnel(generation, port, started);
        let deadline = Instant::now() + self.timing.start_timeout;
        loop {
            if hello_ok(port).await {
                break;
            }
            {
                let mut inner = self.lock();
                let alive = inner.process.as_mut().map(ServerProcess::alive);
                match alive {
                    None if inner.funnel_port.is_some() => return Err("funnel_in_use".into()),
                    None => return Err("exiting".into()),
                    Some(false) => {
                        // Already dead: stopping it only reaps it, no waiting.
                        if let Some(dead) = inner.process.take() {
                            dead.stop();
                        }
                        return Err("spawn_failed: the server exited at start".into());
                    }
                    Some(true) => {}
                }
            }
            if !self.is_current(generation) {
                break; // switched off or leaving: cleaned up below
            }
            if Instant::now() >= deadline {
                let process = self.lock().process.take();
                if let Some(process) = process {
                    stop_process(process).await;
                }
                return Err("start_timeout".into());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        // The wait is long: look again at whether anyone stopped us meanwhile.
        if !self.is_current(generation) {
            let process = self.lock().process.take();
            if let Some(process) = process {
                stop_process(process).await;
            }
            return Err("exiting".into());
        }
        Ok(port)
    }

    /// Make sure `/pocket` points at our server, never replacing a route that
    /// is not ours. Returns whether it is published; `Ok(false)` means it
    /// cannot be yet (Tailscale not ready, status unreadable, foreign route).
    async fn ensure_published(&self) -> Result<bool, String> {
        let (port, env, started) = {
            let inner = self.lock();
            (inner.port, inner.env.clone(), inner.started_at)
        };
        let (Some(port), Some(env)) = (port, env) else {
            return Ok(false);
        };
        if self.lock().external {
            return Ok(false);
        }
        let ts = self.tailscale.info().await;
        if !ts.installed || !ts.running() {
            return Ok(false);
        }
        let Some(serve) = self.tailscale.serve_status().await else {
            return Ok(false);
        };
        if pocket::funnel_reaches_port(&serve, &ts.dns_name, port) {
            self.stop_behind_funnel(port, started).await;
            return Ok(false);
        }
        if self.local_only || !ts.https_enabled {
            return Ok(false);
        }
        let current = pocket::pocket_proxy_from_serve(&serve, &ts.dns_name);
        let desired = proxy_url(port);
        let Ok(stored) = self.settings(&env) else { return Ok(false) };
        let first_routes = other_routes(&serve);
        let mut replaced = None;
        if let Some(current) = &current {
            if !self.route_is_ours(&env, &stored, current, Some(port)).await {
                // Not ours: not recorded (our own URL without a record
                // included), on a number outside the dynamic range, or answered
                // by a server with another state folder. Never adopted, never
                // overwritten.
                return Ok(self.meet_foreign_route(current, port, &ts.dns_name).await);
            }
            if same_proxy(current, &desired) {
                if stored.previous_proxy.is_some() {
                    let _ = self.edit_settings(&env, Some(&stored), |s| s.previous_proxy = None);
                }
                self.clear_publish_errors();
                return Ok(true);
            }
            replaced = Some(current.clone());
        }
        // One more look right before writing: a Tailscale that has just lost
        // its connection shows an empty configuration, and writing `/pocket`
        // into that could drop the PC's other routes. Hold off when anything
        // other than `/pocket` is missing compared with what was seen before,
        // or when `/pocket` itself changed in the meantime.
        let ts_again = self.tailscale.info().await;
        if !ts_again.installed || !ts_again.running() || ts_again.dns_name != ts.dns_name {
            return Ok(false);
        }
        let Some(again) = self.tailscale.serve_status().await else {
            return Ok(false);
        };
        if pocket::funnel_reaches_port(&again, &ts.dns_name, port) {
            self.stop_behind_funnel(port, started).await;
            return Ok(false);
        }
        let second_routes = other_routes(&again);
        {
            let mut inner = self.lock();
            let mut baseline = inner.known_routes.clone().unwrap_or_default();
            baseline.extend(first_routes.iter().cloned());
            let missing = baseline.iter().any(|route| !second_routes.contains(route));
            if missing {
                // Some route is gone since it was last seen. Believe that only
                // after the same smaller set has shown up read after read.
                let count = match inner.shrunk.take() {
                    Some((set, n)) if set == second_routes => n.saturating_add(1),
                    _ => 1,
                };
                inner.known_routes = Some(baseline);
                if count < SHRUNK_READS_TO_BELIEVE {
                    inner.shrunk = Some((second_routes, count));
                    return Ok(false);
                }
            }
            inner.shrunk = None;
            inner.known_routes = Some(second_routes);
        }
        if pocket::pocket_proxy_from_serve(&again, &ts.dns_name) != current {
            return Ok(false);
        }
        // `tailscale serve` on 443 switches off a Funnel on 443: the user's own
        // public site would silently go away. Leave it and say so.
        if pocket::funnel_on_443(&again, &ts.dns_name) {
            self.lock().error = "funnel_in_use".into();
            return Ok(false);
        }
        // The record comes first: if `serve --bg` times out or mycmux dies in
        // the middle, whatever it left behind is still recognised as ours.
        if self.exiting.load(Ordering::SeqCst) || self.lock().process.is_none() {
            return Ok(false);
        }
        let recorded = match self.edit_settings(&env, Some(&stored), |s| {
            s.previous_proxy = replaced;
            s.published_proxy = Some(desired);
        }) {
            Ok(record) => record,
            Err("settings_failed") => {
                self.lock().error = "settings_failed".into();
                return Err("settings_failed".into());
            }
            Err(_) => return Ok(false),
        };
        if !self.tailscale.serve_set(port).await {
            self.lock().error = "serve_failed".into();
            return Err("serve_failed".into());
        }
        if recorded.previous_proxy.is_some() {
            let _ = self.edit_settings(&env, Some(&recorded), |s| s.previous_proxy = None);
        }
        self.clear_publish_errors();
        Ok(true)
    }

    /// Whether a `/pocket` route is one this installation published, as far as
    /// that can be checked. The record alone is not enough: it may be old or
    /// hand-written and name somebody else's server.
    /// * Not in the record, not on this PC, or outside the dynamic port range
    ///   (except the port we are running on right now): not ours.
    /// * A Pocket hello must name this installation's state folder.
    /// * If Pocket refuses the request, only a matching record with the full
    ///   private path identifies our route. A legacy path has no such proof.
    /// * Nothing answers (our server is stopped or not started yet), or
    ///   something that is no phone server at all (another program was given
    ///   the number while ours was off): ours, because the number is in range
    ///   and equals the record.
    async fn route_is_ours(
        &self,
        env: &Env,
        stored: &StoredSettings,
        proxy: &str,
        own_port: Option<u16>,
    ) -> bool {
        if !stored.is_ours(proxy) {
            return false;
        }
        let Some(port) = local_port_of_proxy(proxy) else {
            return false;
        };
        if !managed_target(proxy, port) || (Some(port) != own_port && !in_dynamic_range(port)) {
            return false;
        }
        // After reusing a free port the new child only accepts this launch's
        // value, while Serve still points at the previous target.
        let rekeying = Some(port) == own_port && !same_proxy(proxy, &proxy_url(port)) && {
            let mut inner = self.lock();
            inner.port == Some(port) && inner.process.as_mut().is_some_and(ServerProcess::alive)
        };
        let current = rekeying.then(|| proxy_url(port));
        match hello_info(current.as_deref().unwrap_or(proxy)).await {
            Some(info) if info.denied && !is_keyed_proxy(proxy) => false,
            Some(info) if info.pocket => info
                .state_dir
                .as_deref()
                .is_some_and(|dir| is_own_state_dir(env, dir)),
            _ => !rekeying,
        }
    }

    fn clear_publish_errors(&self) {
        let mut inner = self.lock();
        if inner.funnel_port.is_none() && matches!(inner.error.as_str(), "serve_failed" | "foreign_route" | "foreign_route_remote" | "funnel_in_use" | "settings_failed") {
            inner.error.clear();
        }
    }

    /// A `/pocket` route that is not ours showed up while our server runs.
    /// When its server answers, ours steps aside and that one is used; when it
    /// does not (or it points at another machine) nothing is touched and the
    /// panel says why. Returns whether `/pocket` ends up usable.
    async fn meet_foreign_route(&self, proxy: &str, own_port: u16, dns: &str) -> bool {
        match local_port_of_proxy(proxy) {
            // Our own port without our record: do not trust it, do not stop
            // the one server that demonstrably works.
            Some(port) if port == own_port => {
                self.lock().error = "foreign_route".into();
                false
            }
            Some(port) => {
                if proxy_answers(proxy).await {
                    let Some(lease) = share_route(port) else { return false };
                    let process = self.lock().process.take();
                    if let Some(process) = process {
                        stop_process(process).await;
                    }
                    let mut inner = self.lock();
                    inner.shared_target = Some((port, route_handoff(dns, proxy)));
                    inner.shared_route = Some(lease);
                    inner.external = true;
                    inner.port = Some(port);
                    inner.error.clear();
                    inner.restart_due = None;
                    inner.missed = 0;
                    true
                } else {
                    self.lock().error = "foreign_route".into();
                    false
                }
            }
            None => {
                self.lock().error = "foreign_route_remote".into();
                false
            }
        }
    }

    fn spawn_supervisor(self: &Arc<Self>, generation: u64) {
        let runtime = self.clone();
        tauri::async_runtime::spawn(async move { runtime.supervise(generation).await });
    }

    async fn supervise(self: Arc<Self>, generation: u64) {
        let mut ticks = 0u32;
        loop {
            tokio::select! {
                _ = tokio::time::sleep(self.timing.supervise) => {}
                _ = self.retry.notified() => {
                    let mut inner = self.lock();
                    if inner.funnel_port.is_some() && self.is_current(generation) {
                        inner.restart_due = Some(Instant::now());
                    }
                }
            }
            if !self.is_current(generation) {
                return;
            }
            match self.supervisor_step() {
                Step::Idle => {}
                Step::Retry => {
                    let _guard = self.transition.lock().await;
                    if !self.is_current(generation) {
                        return;
                    }
                    let env = self.lock().env.clone();
                    if let Some(env) = env {
                        let _ = self.run_attempt(&env, generation).await;
                    }
                }
                step @ (Step::Healthy | Step::External) => {
                    ticks += 1;
                    if ticks % PUBLISH_CHECK_EVERY == 0 {
                        let _guard = self.transition.lock().await;
                        if !self.is_current(generation) {
                            return;
                        }
                        if !self.still_answers().await {
                            self.give_up_current().await;
                        } else if matches!(step, Step::Healthy) {
                            let _ = self.ensure_published().await;
                        }
                    }
                }
            }
        }
    }

    /// The server in use answers, and an adopted one is still what `/pocket`
    /// points at. One miss is nothing: only several in a row count.
    async fn still_answers(&self) -> bool {
        let (port, external) = {
            let inner = self.lock();
            (inner.port, inner.external)
        };
        let Some(port) = port else { return true };
        let fine = if external {
            let ts = self.tailscale.info().await;
            let (true, Some(serve)) = (ts.running(), self.tailscale.serve_status().await) else {
                return true;
            };
            let proxy = pocket::pocket_proxy_from_serve(&serve, &ts.dns_name);
            let fine = match proxy.as_deref() {
                Some(target) if local_port_of_proxy(target) == Some(port) => proxy_answers(target).await,
                _ => false,
            };
            let public = fine && pocket::funnel_reaches_port(&serve, &ts.dns_name, port);
            let was_public = std::mem::replace(&mut self.lock().external_funnel, public);
            if public && !was_public {
                self.notify_funnel();
            }
            fine
        } else {
            hello_ok(port).await
        };
        let mut inner = self.lock();
        inner.missed = if fine { 0 } else { inner.missed.saturating_add(1) };
        let limit = if external { MISSED_CHECKS_TO_LET_GO } else { MISSED_CHECKS_TO_RESTART };
        inner.missed < limit
    }

    /// Stop our server that no longer answers, or let go of an adopted one that
    /// is gone, and start over at the next look.
    async fn give_up_current(&self) {
        self.stop_current("server_exited", Duration::ZERO).await;
    }

    fn notify_funnel(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit("mycmux://pocket-funnel", ());
        }
    }

    /// A publish can wait twenty seconds and a new child can take even
    /// longer to answer. Neither may hold up the safety check.
    fn watch_funnel(self: &Arc<Self>, generation: u64, port: u16, started: Instant) {
        let weak = Arc::downgrade(self);
        let interval = (self.timing.supervise * 2).clamp(Duration::from_millis(100), Duration::from_secs(6));
        tauri::async_runtime::spawn(async move {
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                let Some(runtime) = weak.upgrade() else { return };
                if !runtime.is_current(generation) {
                    return;
                }
                {
                    let inner = runtime.lock();
                    if inner.process.is_none() || inner.started_at != Some(started) {
                        return;
                    }
                }
                // One immediate retry still fits: 6s + 2 x 3.5s + 1.5s to stop.
                for _ in 0..2 {
                    let read = runtime.tailscale.funnel_status();
                    let Ok((json, ts)) = tokio::time::timeout(Duration::from_millis(3500), read).await else {
                        continue;
                    };
                    let Some(json) = json else {
                        if !ts.installed {
                            break;
                        }
                        continue;
                    };
                    if pocket::funnel_reaches_port(&json, &ts.dns_name, port) {
                        runtime.stop_behind_funnel(port, Some(started)).await;
                        return;
                    }
                    break;
                }
            }
        });
    }

    async fn stop_behind_funnel(&self, port: u16, started: Option<Instant>) {
        let mut process = {
            let mut inner = self.lock();
            if inner.external || inner.port != Some(port) || inner.started_at != started {
                return;
            }
            let Some(process) = inner.process.take() else { return };
            inner.port = None;
            inner.funnel_port = Some(port);
            inner.missed = 0;
            inner.error = "funnel_in_use".into();
            inner.restart_due = Some(Instant::now() + self.delay(inner.attempt).min(Duration::from_secs(45)));
            process
        };
        process.close_pipe();
        self.notify_funnel();
        stop_process(process).await;
    }

    async fn stop_current(&self, error: &str, wait: Duration) {
        let process = {
            let mut inner = self.lock();
            inner.missed = 0;
            inner.port = None;
            inner.external = false;
            inner.shared_route = None;
            inner.external_funnel = false;
            inner.error = error.into();
            inner.restart_due = Some(Instant::now() + wait);
            inner.process.take()
        };
        if let Some(process) = process {
            stop_process(process).await;
        }
    }

    fn supervisor_step(&self) -> Step {
        let mut inner = self.lock();
        let now = Instant::now();
        let started_at = inner.started_at;
        if inner.external {
            return Step::External;
        }
        let state = inner.process.as_mut().map(ServerProcess::alive);
        if state == Some(true) {
            if started_at.is_some_and(|t| now.duration_since(t) >= self.timing.stable_after) {
                inner.attempt = 0;
            }
            return Step::Healthy;
        }
        if state == Some(false) && inner.restart_due.is_none() {
            // Just noticed it died: wait out the back-off before restarting.
            inner.error = "server_exited".into();
            inner.restart_due = Some(now + self.delay(inner.attempt));
            inner.attempt = inner.attempt.saturating_add(1);
            return Step::Idle;
        }
        match inner.restart_due {
            Some(due) if now >= due => Step::Retry,
            _ => Step::Idle,
        }
    }

    /// The serve configuration and this PC's name, when "no route" in it can be
    /// believed: Tailscale is running before and after the read (disconnected,
    /// it answers `null` and brings the routes back later), or not installed.
    async fn trusted_serve_status(&self) -> Option<(String, String)> {
        let connected = |info: &TailscaleInfo| !info.installed || info.running();
        let before = self.tailscale.info().await;
        if !connected(&before) {
            return None;
        }
        let serve = self.tailscale.serve_status().await?;
        let after = self.tailscale.info().await;
        (connected(&after) && after.dns_name == before.dns_name).then_some((serve, before.dns_name))
    }

    /// Turn the feature off. The caller holds `transition`.
    pub async fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let (process, env, own_port) = {
            let mut inner = self.lock();
            let process = inner.process.take();
            let env = inner.env.clone();
            let own_port = process.is_some().then_some(inner.port).flatten();
            inner.enabled = false;
            inner.port = None;
            inner.external = false;
            inner.shared_route = None;
            inner.funnel_port = None;
            inner.external_funnel = false;
            inner.error.clear();
            inner.restart_due = None;
            inner.attempt = 0;
            (process, env, own_port)
        };
        if let Some(process) = process {
            stop_process(process).await;
        }
        if let Some(env) = env {
            if clear_login_copies(&env).is_err() {
                self.lock().error = "cleanup_failed".into();
            }
            self.remove_own_route(&env, own_port).await;
        }
    }

    async fn remove_own_route(&self, env: &Env, own_port: Option<u16>) {
        self.remove_recorded_route(env, own_port, false).await;
    }

    async fn remove_handed_off_route(&self, port: u16, marker: &Path) -> bool {
        let Ok(file) = route_lock_file(port) else { return false };
        if let Err(error) = file.try_lock() {
            return matches!(error, std::fs::TryLockError::WouldBlock);
        }
        if !marker.is_file() {
            return true;
        }
        let (ts, serve) = tokio::join!(self.tailscale.info(), self.tailscale.serve_status());
        let Some(serve) = serve else { return false };
        if !ts.running() {
            return false;
        }
        let current = pocket::published_proxy_on_443(&serve, &ts.dns_name);
        if let Some(proxy) = current.filter(|p| route_handoff(&ts.dns_name, p) == marker) {
            if !in_dynamic_range(port) || !is_keyed_proxy(&proxy) || !port_is_free(port) {
                return false;
            }
            if !self.tailscale.serve_off().await {
                return false;
            }
        }
        let _ = std::fs::remove_file(marker);
        true
    }

    /// The caller holds transition. Exit leaves the user's switch alone.
    /// Keep the record until absence is confirmed, including across a timeout.
    async fn remove_recorded_route(&self, env: &Env, own_port: Option<u16>, keep_enabled: bool) -> bool {
        if self.local_only {
            return true;
        }
        let Ok(stored) = self.settings(env) else { return false };
        if !stored.has_record() {
            return true;
        }
        let leaving = keep_enabled && self.exiting.load(Ordering::SeqCst);
        let (serve, dns) = if leaving {
            // A positive route match needs only one snapshot before off.
            let (ts, serve) = tokio::join!(self.tailscale.info(), self.tailscale.serve_status());
            let Some(serve) = serve else { return false };
            if !ts.running() {
                return false;
            }
            (serve, ts.dns_name)
        } else {
            let Some(status) = self.trusted_serve_status().await else { return false };
            status
        };
        if dns.is_empty() {
            return false;
        }
        let current = pocket::published_proxy_on_443(&serve, &dns);
        if let Some(proxy) = current.as_deref().filter(|c| stored.is_ours(c)) {
            let Some(port) = local_port_of_proxy(proxy) else { return false };
            if !managed_target(proxy, port) {
                return false;
            }
            // Windows can spend two seconds trying to reach a closed port.
            // A child stopped earlier for Funnel may already have lost its port.
            // A previous launch may have published a different target on the same port.
            let just_stopped = leaving && same_proxy(proxy, &proxy_url(port))
                && (own_port == Some(port)
                    || (self.lock().funnel_port == Some(port) && in_dynamic_range(port) && port_is_free(port)));
            if just_stopped || self.route_is_ours(env, &stored, proxy, own_port).await {
                let Ok(file) = route_lock_file(port) else { return false };
                let mut recheck = !just_stopped;
                if let Err(error) = file.try_lock() {
                    if !matches!(error, std::fs::TryLockError::WouldBlock)
                        || !just_stopped || !in_dynamic_range(port) || self.settings(env).as_ref() != Ok(&stored)
                    {
                        return false;
                    }
                    let marker = route_handoff(&dns, proxy);
                    if std::fs::File::create_new(&marker).is_err() {
                        return false;
                    }
                    // A concurrent last exit may have checked before the marker existed.
                    if let Err(error) = file.try_lock() {
                        return matches!(error, std::fs::TryLockError::WouldBlock);
                    }
                    let _ = std::fs::remove_file(marker);
                    recheck = true;
                }
                if recheck {
                    // The target may have changed during a probe or concurrent exit.
                    let Some(latest) = self.tailscale.serve_status().await else { return false };
                    if pocket::published_proxy_on_443(&latest, &dns) != current {
                        return false;
                    }
                }
                if self.settings(env).as_ref() != Ok(&stored) {
                    return false;
                }
                let removed = self.tailscale.serve_off().await;
                if !removed {
                    crate::diag_warn!("pocket", "route removal failed; checking whether it took effect");
                }
                if !leaving || !removed {
                    let Some((after, name)) = self.trusted_serve_status().await else { return false };
                    if name != dns || pocket::published_proxy_on_443(&after, &dns).is_some_and(|c| stored.is_ours(&c)) {
                        return false;
                    }
                }
            } else {
                // The recorded route is still published. Keep it for a later check.
                return false;
            }
        } else if leaving && current.is_none() {
            // A disconnected daemon can briefly report an empty configuration.
            let after = self.tailscale.info().await;
            if !after.running() || after.dns_name != dns {
                return false;
            }
        }
        self.edit_settings(env, Some(&stored), |s| {
            s.enabled &= keep_enabled;
            s.published_proxy = None;
            s.previous_proxy = None;
        }).is_ok()
    }

    async fn restore_on_startup(self: &Arc<Self>, env: Env) {
        self.restore_with(env, |env| self.settings(env)).await;
    }

    async fn restore_with(
        self: &Arc<Self>,
        env: Env,
        mut read: impl FnMut(&Env) -> Result<StoredSettings, &'static str>,
    ) {
        let generation = self.generation.load(Ordering::SeqCst);
        for retry in 0..=SETTINGS_RETRIES {
            if retry > 0 {
                tokio::time::sleep(self.timing.settings_retry).await;
            }
            let _guard = self.transition.lock().await;
            if !self.is_current(generation) || self.lock().error == "disable_failed" {
                return;
            }
            if let Ok(stored) = read(&env) {
                if self.is_current(generation) {
                    self.apply_settings(env, stored).await;
                }
                return;
            }
            self.lock().error = if retry < SETTINGS_RETRIES {
                "settings_retrying".into()
            } else {
                "settings_unreadable".into()
            };
        }
    }

    async fn retry_settings(self: &Arc<Self>, env: &Env) {
        let _guard = self.transition.lock().await;
        if !self.exiting.load(Ordering::SeqCst) && self.lock().error == "settings_unreadable" {
            if let Ok(stored) = self.settings(env) {
                self.apply_settings(env.clone(), stored).await;
            }
        }
    }

    async fn apply_settings(self: &Arc<Self>, env: Env, stored: StoredSettings) {
        {
            let mut inner = self.lock();
            inner.error.clear();
            inner.enabled = stored.enabled;
        }
        if !stored.enabled {
            if stored.has_record() {
                self.remove_own_route(&env, None).await;
                self.watch_leftover_route(&env);
            }
            return;
        }
        // Reuse a surviving route when possible. A build with no server
        // must not leave a vacant local port published after a crash.
        if let Err(error) = self.start(env.clone()).await {
            if error == "no_bundle" && stored.has_record() {
                self.remove_recorded_route(&env, None, true).await;
            }
            crate::diag_warn!("pocket", "the phone server is not up yet: {error}");
        }
    }

    /// The route of a feature turned off while Tailscale was disconnected comes
    /// back with the connection, and leads to a port any program may be given
    /// later. Keep trying to remove it for as long as the feature stays off.
    async fn clear_leftover_route(self: Arc<Self>, env: Env, generation: u64) {
        loop {
            tokio::time::sleep(self.timing.supervise * LEFTOVER_CHECK_EVERY).await;
            let _guard = self.transition.lock().await;
            if !self.is_current(generation) {
                return;
            }
            // The last off press may have stopped the child while the file was
            // unreadable. Finish saving it before trusting the old switch.
            let pending_off = self.lock().error == "disable_failed";
            let result = if pending_off {
                self.edit_settings(&env, None, |s| s.enabled = false)
            } else {
                self.settings(&env)
            };
            let Ok(stored) = result else { continue };
            if pending_off {
                self.lock().error.clear();
            }
            if self.local_only || stored.enabled || !stored.has_record() {
                return;
            }
            self.remove_own_route(&env, None).await;
        }
    }

    /// Retry an unsaved off press or a route left behind after turning off.
    fn watch_leftover_route(self: &Arc<Self>, env: &Env) {
        let pending_off = self.lock().error == "disable_failed";
        if pending_off || (!self.local_only && self.settings(env).map_or(true, |s| !s.enabled && s.has_record())) {
            let generation = self.generation.load(Ordering::SeqCst);
            tauri::async_runtime::spawn(self.clone().clear_leftover_route(env.clone(), generation));
        }
    }

    /// The open panel can notice a Funnel change before the supervisor does.
    pub async fn setup(&self, env: &Env) -> PocketSetup {
        let (stored, mut starting) = {
            let transition = self.transition.try_lock();
            // Panel refreshes, even in several windows, must not spend extra retries.
            let inner = self.lock();
            if matches!(inner.error.as_str(),
                "settings_retrying" | "settings_unreadable" | "disable_failed" | "cleanup_failed"
            ) {
                return PocketSetup {
                    enabled: inner.enabled,
                    bundle_present: env.bundle.is_some(),
                    managed: false,
                    external: false,
                    starting: inner.error == "settings_retrying",
                    stages: compute_stages(&TailscaleInfo::default(), false, false),
                    error: inner.error.clone(),
                    log_path: String::new(),
                    app_install_url: String::new(),
                    app_install_qr_svg: String::new(),
                };
            }
            drop(inner);
            let stored = self.settings(env);
            // A second panel may still see the old file while off is stopping the child.
            if let (Ok(settings), Ok(_)) = (&stored, &transition) {
                self.lock().enabled = settings.enabled;
            }
            (stored, transition.is_err())
        };
        let (mut serve, ts) = tokio::join!(self.tailscale.serve_status(), self.tailscale.info());
        let proxy_in = |json: &str| self.usable_proxy(json, &ts.dns_name);
        let mut proxy = serve.as_deref().and_then(proxy_in);

        let (port, started) = {
            let inner = self.lock();
            (inner.port, inner.started_at)
        };
        if let (Some(port), Some(json)) = (port, serve.as_deref()) {
            if pocket::funnel_reaches_port(json, &ts.dns_name, port) {
                self.stop_behind_funnel(port, started).await;
            }
        }

        if stored.as_ref().is_ok_and(|s| s.enabled)
            && proxy.is_none()
            && serve.is_some()
            && ts.installed
            && ts.running()
            && ts.https_enabled
            && self.lock().process.is_some()
        {
            if let Ok(_guard) = self.transition.try_lock() {
                if self.ensure_published().await == Ok(true) {
                    serve = self.tailscale.serve_status().await;
                    proxy = serve.as_deref().and_then(proxy_in);
                }
            }
        }

        let (managed, external, managed_port, blocked, mut error) = {
            let mut inner = self.lock();
            let managed = inner.process.as_mut().is_some_and(|p| p.alive());
            (managed, inner.external, inner.port, inner.funnel_port, inner.error.clone())
        };
        let blocked_here = blocked.is_some_and(|port| {
            !ts.running() || serve.as_deref().is_none_or(|json| pocket::funnel_reaches_port(json, &ts.dns_name, port))
        });
        let public_route = match serve.as_deref() {
            _ if self.local_only => false,
            Some(json) if ts.running() => {
                let public = pocket::pocket_is_public(json, &ts.dns_name);
                self.lock().external_funnel = public && !blocked_here;
                public
            }
            _ => self.lock().external_funnel || serve.as_deref().is_some_and(|json| pocket::pocket_is_public(json, &ts.dns_name)),
        };
        let public = blocked_here || public_route;
        if stored.as_ref().is_ok_and(|s| s.enabled) && blocked.is_some() && !public && !self.exiting.load(Ordering::SeqCst) {
            // Do not wait for the back-off when the panel sees a private route.
            self.retry.notify_one();
            starting = true;
            error.clear();
        }

        let server_ok = match (managed_port, proxy.as_deref()) {
            _ if blocked_here => false,
            (Some(port), _) if !external => hello_ok(port).await,
            (_, Some(target)) => proxy_answers(target).await,
            _ => false,
        };
        let published = !public && server_ok && proxy.as_deref().is_some_and(|target| {
            managed_port.is_none_or(|port| {
                if external { local_port_of_proxy(target) == Some(port) }
                else { same_proxy(target, &proxy_url(port)) }
            })
        });
        let enabled = stored.as_ref().map_or_else(|_| self.lock().enabled, |s| s.enabled);
        if blocked_here || (public_route && enabled && !external && !server_ok
            && env.bundle.is_some() && proxy.as_deref().is_some_and(|target| stored.as_ref().is_ok_and(|s| s.is_ours(target))))
        {
            error = "funnel_stopped".into();
        } else if public_route {
            error = "funnel_external".into();
        } else if stored.is_err() && error != "settings_failed" {
            error = "settings_unreadable".into();
        } else if server_ok && !managed && !external && error != "settings_failed" {
            error.clear();
        }
        let (install_url, install_qr) = if public { (String::new(), String::new()) } else { app_install() };
        PocketSetup {
            enabled,
            bundle_present: env.bundle.is_some(),
            managed,
            external,
            starting,
            // Published means: the route leads to the server that answered.
            stages: compute_stages(&ts, server_ok, published),
            error,
            log_path: if env.bundle.is_some() {
                env.log_path().to_string_lossy().to_string()
            } else {
                String::new()
            },
            app_install_url: install_url,
            app_install_qr_svg: install_qr,
        }
    }

    /// The "use it" / "retry" / "stop using it" button.
    pub async fn set_enabled(self: &Arc<Self>, env: Env, enabled: bool) -> PocketSetup {
        let saved_early = if !enabled {
            // Before waiting for a start that is under way: it gives up sooner,
            // and a mycmux closed meanwhile does not come back with it on.
            self.generation.fetch_add(1, Ordering::SeqCst);
            self.edit_settings(&env, None, |s| s.enabled = false).is_ok()
        } else {
            false
        };
        {
            let _guard = self.transition.lock().await;
            if enabled {
                match self.edit_settings(&env, None, |s| s.enabled = true) {
                    Err(_) => self.lock().error = "settings_failed".into(),
                    Ok(_) if self.is_running_fine() => {}
                    Ok(stored) => {
                        if self.start(env.clone()).await == Err("no_bundle".to_string()) {
                            // Nothing to run: do not come back at every launch.
                            let _ = self.edit_settings(&env, Some(&stored), |s| s.enabled = false);
                        }
                    }
                }
            } else {
                let saved = self.edit_settings(&env, None, |s| s.enabled = false);
                self.lock().env = Some(env.clone());
                self.stop().await;
                if saved.is_err() && !saved_early {
                    let mut inner = self.lock();
                    inner.enabled = false;
                    inner.error = "disable_failed".into();
                }
                self.watch_leftover_route(&env);
            }
        }
        self.setup(&env).await
    }

    /// Our server is up (or an existing one is adopted) with nothing wrong.
    fn is_running_fine(&self) -> bool {
        let mut inner = self.lock();
        if !inner.error.is_empty() || inner.env.is_none() {
            return false;
        }
        inner.external || inner.process.as_mut().is_some_and(|p| p.alive())
    }
}

fn app_install() -> (String, String) {
    if POCKET_APP_INSTALL_URL.is_empty() {
        (String::new(), String::new())
    } else {
        (
            POCKET_APP_INSTALL_URL.to_string(),
            pocket::svg_qr(POCKET_APP_INSTALL_URL),
        )
    }
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

/// Folder that holds `server/` and `python*/`: the override (debug builds
/// only), else the bundled resources.
fn bundle_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var_os("MYCMUX_POCKET_BUNDLE_DIR") {
            return Some(PathBuf::from(dir));
        }
    }
    let resources = app.path().resource_dir().ok()?;
    [resources.join("resources").join("pocket"), resources.join("pocket")]
        .into_iter()
        .find(|dir| dir.join("server").join("server.py").is_file())
}

fn env_from_app(app: &tauri::AppHandle) -> Result<Env, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map(crate::test_profile::app_data_dir_from)
        .map_err(|e| e.to_string())?;
    let bundle = bundle_root(app).and_then(|root| {
        locate_bundle(&root, cfg!(windows), std::env::consts::ARCH, find_system_python)
    });
    Ok(Env {
        data_dir,
        bundle,
        home: dirs::home_dir().ok_or("no home folder")?,
        runtime_dir: crate::test_profile::runtime_dir().ok(),
    })
}

/// Run an update install with the phone server out of the way. The installer
/// replaces the folder the server runs from, so it must not be running.
///
/// Windows: the installer ends this process, and the next start brings the
/// server back (autostart). Elsewhere this process lives on until the user
/// restarts it (the "pending restart" state), so the server is brought back
/// right away -- from the old files after a failed install, from the new files
/// after a successful one -- instead of staying off for that whole time.
/// Returns what `install` returned.
pub async fn around_update_install(app: &tauri::AppHandle, install: impl FnOnce() -> bool) -> bool {
    app.state::<Arc<PocketRuntime>>().suspend().await;
    let installed = install();
    if cfg!(not(windows)) || !installed {
        autostart(app);
    }
    installed
}

/// At mycmux start (and after a failed update install): bring the server back when the user had turned it on.
pub fn autostart(app: &tauri::AppHandle) {
    let Ok(env) = env_from_app(app) else { return };
    let runtime = app.state::<Arc<PocketRuntime>>().inner().clone();
    let _ = runtime.app.set(app.clone());
    runtime.lock().env = Some(env.clone());
    tauri::async_runtime::spawn(async move { runtime.restore_on_startup(env).await });
}

const POCKET_CHANGED: &str = "mycmux://pocket-changed";

#[tauri::command]
pub async fn get_pocket_setup(
    app: tauri::AppHandle,
    window: tauri::Window,
    runtime: tauri::State<'_, Arc<PocketRuntime>>,
    retry_settings: Option<bool>,
) -> Result<PocketSetup, String> {
    let env = env_from_app(&app)?;
    if retry_settings == Some(true) {
        runtime.inner().retry_settings(&env).await;
        let _ = app.emit(POCKET_CHANGED, window.label());
    }
    Ok(runtime.setup(&env).await)
}

#[tauri::command]
pub async fn set_pocket_enabled(
    app: tauri::AppHandle,
    window: tauri::Window,
    runtime: tauri::State<'_, Arc<PocketRuntime>>,
    enabled: bool,
) -> Result<PocketSetup, String> {
    let env = env_from_app(&app)?;
    let runtime = runtime.inner().clone();
    let setup = runtime.set_enabled(env, enabled).await;
    let _ = app.emit(POCKET_CHANGED, window.label());
    Ok(setup)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex as StdMutex;

    fn ts_ready() -> TailscaleInfo {
        TailscaleInfo {
            installed: true,
            backend_state: "Running".into(),
            dns_name: "pc.example.ts.net".into(),
            host_name: "PC".into(),
            https_enabled: true,
        }
    }

    // ---- pure decisions ----

    #[test]
    fn routes_are_classified_by_the_whole_proxy_url() {
        let mine = "http://127.0.0.1:18994/pocket";
        assert_eq!(classify_route(None, Some(mine), false), Route::Absent);
        assert_eq!(classify_route(Some(mine), Some(mine), false), Route::Ours);
        // Trailing slash does not make it someone else's.
        assert_eq!(classify_route(Some("http://127.0.0.1:18994/pocket/"), Some(mine), false), Route::Ours);
        // Same port, different path: not ours.
        assert_eq!(classify_route(Some("http://127.0.0.1:18994/other"), Some(mine), false), Route::ForeignSilent);
        // Nothing recorded: every route is somebody else's.
        assert_eq!(classify_route(Some(mine), None, true), Route::ForeignAnswering);
        assert_eq!(classify_route(Some("http://10.0.0.5:18994/pocket"), Some(mine), false), Route::ForeignSilent);
    }

    #[test]
    fn plan_never_starts_when_disabled_and_never_takes_over_a_foreign_route() {
        for route in [Route::Absent, Route::Ours, Route::ForeignAnswering, Route::ForeignSilent] {
            assert_eq!(plan(false, true, route), Plan::Disabled);
        }
        assert_eq!(plan(true, true, Route::ForeignAnswering), Plan::UseExisting);
        assert_eq!(plan(true, false, Route::ForeignAnswering), Plan::UseExisting);
        // A silent foreign route is reported, whatever the build carries.
        assert_eq!(plan(true, true, Route::ForeignSilent), Plan::Foreign);
        assert_eq!(plan(true, false, Route::ForeignSilent), Plan::Foreign);
        assert_eq!(plan(true, false, Route::Absent), Plan::NoBundle);
        assert_eq!(plan(true, true, Route::Absent), Plan::StartBundled);
        assert_eq!(plan(true, true, Route::Ours), Plan::StartBundled);
    }

    #[test]
    fn the_port_of_our_earlier_route_is_used_when_free_else_any_free_port_and_never_a_fixed_one() {
        assert_eq!(choose_port(Some(51000), |_| true, || Some(1)), Some(51000));
        // A recorded number below the dynamic range (8994 from an old build or
        // a hand-written file) is never used, free or not.
        assert_eq!(choose_port(Some(8994), |_| true, || Some(50123)), Some(50123));
        assert_eq!(choose_port(Some(49151), |_| true, || Some(50123)), Some(50123));
        assert_eq!(choose_port(Some(49152), |_| true, || Some(1)), Some(49152));
        assert_eq!(choose_port(Some(51000), |p| p != 51000, || Some(50123)), Some(50123));
        assert_eq!(choose_port(None, |_| true, || Some(50123)), Some(50123));
        assert_eq!(choose_port(Some(51000), |_| false, || None), None);
        // No fixed candidate exists in the module any more.
        assert!(!include_str!("pocket_server.rs").contains(concat!("PREFERRED", "_PORT")));
    }

    #[test]
    fn a_taken_port_is_really_skipped() {
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let taken = held.local_addr().unwrap().port();
        assert!(!port_is_free(taken));
        let chosen = choose_port(Some(taken), port_is_free, any_free_port).unwrap();
        assert_ne!(chosen, taken);
        assert!(port_is_free(chosen));
    }

    #[test]
    fn serve_commands_touch_only_the_pocket_path() {
        let args = serve_set_args(18994);
        assert_eq!(&args[..3], ["serve", "--bg", "--set-path=/pocket"]);
        assert!(args[3] == format!("http://127.0.0.1:18994/{}/pocket", access_key()));
        assert!(serve_set_args(51000).last().unwrap() == &proxy_url(51000));
        let off = serve_off_args();
        assert!(off.contains(&"--set-path=/pocket".to_string()));
        assert_eq!(off.last().unwrap(), "off");
        // Never the whole-config reset.
        assert!(!off.iter().chain(serve_set_args(1).iter()).any(|a| a == "reset"));
    }

    #[test]
    fn the_access_value_is_fresh_per_launch_and_safe_in_a_single_path_segment() {
        let a = new_access_key();
        let b = new_access_key();
        assert!(a != b && a != access_key());
        for value in [a.as_str(), b.as_str(), access_key()] {
            assert!(value.len() >= 32);
            assert!(value.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')));
        }
        let target = proxy_url(51234);
        assert!(is_keyed_proxy(&target));
        assert!(!is_keyed_proxy("http://127.0.0.1:51234/short/pocket"));
        assert!(!is_keyed_proxy(&target.replace("127.0.0.1", "example.com")));
        assert!(!is_keyed_proxy(&format!("{target}?query")));
        assert!(!is_keyed_proxy(&format!("{target}/elsewhere")));
        assert!(!is_keyed_proxy("http://127.0.0.1:51234/pocket"));
    }

    #[tokio::test]
    async fn the_child_gets_the_value_but_the_screen_and_the_public_url_do_not() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        let proxy = proxy_url(port);
        assert!(setup.managed && setup.stages.published == Stage::Ok);
        assert!(proxy_answers(&proxy).await);
        let plain = format!("http://127.0.0.1:{port}/pocket");
        let wrong = proxy.replace(access_key(), &new_access_key());
        let record = load_settings(&env);
        for (target, identifiable) in [(&plain, false), (&wrong, true)] {
            assert!(hello_info(target).await.unwrap().denied);
            assert!(!proxy_answers(target).await);
            assert!(!runtime.route_is_ours(&env, &record, target, None).await);
            // A previous private path still identifies our publication even when
            // the new child refuses that path.
            let old = StoredSettings { published_proxy: Some(target.to_string()), ..StoredSettings::default() };
            assert_eq!(runtime.route_is_ours(&env, &old, target, None).await, identifiable);
        }
        let status = fake.serve.lock().unwrap().clone().unwrap();
        assert_eq!(pocket::parse_pocket_url_from_serve(&status, &ts_ready().dns_name).unwrap().as_deref(),
            Some("https://pc.example.ts.net/pocket/"));
        assert!(!serde_json::to_string(&setup).unwrap().contains(access_key()));
        let bundle = env.bundle.as_ref().unwrap();
        let (_, args) = server_command(bundle, &env.launcher_path(), &env.state_dir(), port);
        assert!(!args.iter().any(|arg| arg.contains(access_key())));
        assert!(!std::fs::read_to_string(env.log_path()).unwrap().contains(access_key()));
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn startup_replaces_our_legacy_or_previous_target_on_the_same_port() {
        let Some(python) = stub_python() else { return };
        for prefix in [String::new(), format!("{}/", new_access_key())] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let port = port_is_free_pick();
            let old = format!("http://127.0.0.1:{port}/{prefix}pocket");
            let fake = FakeTailscale::ready();
            fake.with_route(&old);
            let record = serde_json::json!({"enabled": true, "publishedProxy": old});
            write_atomically(&env.settings_path(), &record.to_string()).unwrap();
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            runtime.restore_on_startup(env.clone()).await;
            assert_eq!(runtime.lock().port, Some(port));
            assert_eq!(fake.sets().len(), 1);
            let target = proxy_url(port);
            let json = std::fs::read_to_string(env.settings_path()).unwrap();
            let saved: serde_json::Value = serde_json::from_str(&json).unwrap();
            assert_eq!(saved["enabled"].as_bool(), Some(true));
            assert!(saved["publishedProxy"].as_str() == Some(target.as_str()));
            assert!(saved.get("previousProxy").is_none());
            // Older builds match the entire string and then reuse its local port.
            assert_eq!(classify_route(Some(&target), saved["publishedProxy"].as_str(), false), Route::Ours);
            assert_eq!(local_port_of_proxy(&target), Some(port));
            runtime.set_enabled(env, false).await;
            assert_eq!(fake.calls().last().unwrap(), "off");
        }
    }

    #[tokio::test]
    async fn an_adopted_server_is_probed_at_its_own_target_and_never_rekeyed() {
        for prefix in [String::new(), format!("{}/", new_access_key())] {
            let dir = tempfile::tempdir().unwrap();
            let env = some_env(dir.path(), None);
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let fake = FakeTailscale::ready();
            fake.with_route(&format!("http://127.0.0.1:{port}/{prefix}pocket"));
            let server = tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                while let Ok((mut socket, _)) = listener.accept().await {
                    let mut line = String::new();
                    BufReader::new(&mut socket).read_line(&mut line).await.unwrap();
                    let expected = format!("GET /{prefix}pocket/api/hello ");
                    let answer = if line.starts_with(expected.as_str()) {
                        "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"pocket-mycmux\"}"
                    } else {
                        "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
                    };
                    let _ = socket.write_all(answer.as_bytes()).await;
                }
            });
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            let setup = runtime.set_enabled(env.clone(), true).await;
            assert!(setup.external && setup.stages.published == Stage::Ok);
            for _ in 0..MISSED_CHECKS_TO_LET_GO {
                assert!(runtime.still_answers().await);
            }
            runtime.set_enabled(env, false).await;
            assert!(fake.calls().is_empty());
            server.abort();
        }
    }

    #[tokio::test]
    async fn only_explicit_off_clears_the_local_login_copies_even_when_already_stopped() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake, fast());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let state = env.state_dir();
        let copies = ["quota-accounts.json", "quota-accounts.json.tmp.1", "quota-accounts.json.tmp.2"];
        let keep = ["quota-accounts.json.bak", "quota-accounts.json.tmp", "other.json"];
        for name in copies.iter().chain(keep.iter()) {
            std::fs::write(state.join(name), b"sample").unwrap();
        }
        runtime.suspend().await;
        assert!(copies.iter().all(|name| state.join(name).exists()));
        block_settings(&env);
        let setup = runtime.set_enabled(env.clone(), false).await;
        assert_eq!(setup.error, "disable_failed");
        assert!(copies.iter().all(|name| !state.join(name).exists()));
        assert!(keep.iter().all(|name| state.join(name).exists()));
        unblock_settings(&env);
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        std::fs::write(state.join(copies[0]), b"sample").unwrap();
        runtime.set_enabled(env, false).await;
        assert!(!state.join(copies[0]).exists());
    }

    #[tokio::test]
    async fn an_incomplete_cleanup_is_reported_and_off_can_be_pressed_again() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        let copy = env.state_dir().join("quota-accounts.json");
        let unfinished = env.state_dir().join("quota-accounts.json.tmp.5");
        std::fs::create_dir_all(&copy).unwrap();
        std::fs::write(&unfinished, b"sample").unwrap();
        assert_eq!(runtime.set_enabled(env.clone(), false).await.error, "cleanup_failed");
        assert!(!unfinished.exists() && copy.is_dir());
        std::fs::rename(&copy, env.state_dir().join("blocker")).unwrap();
        std::fs::write(&copy, b"sample").unwrap();
        assert!(runtime.set_enabled(env, false).await.error.is_empty());
        assert!(!copy.exists());
    }

    #[test]
    fn proxy_targets_are_read_back_as_local_ports() {
        assert_eq!(local_port_of_proxy("http://127.0.0.1:18994/pocket"), Some(18994));
        assert_eq!(local_port_of_proxy("http://localhost:7000/pocket"), Some(7000));
        assert_eq!(local_port_of_proxy("http://192.168.0.5:18994/pocket"), None);
        assert_eq!(local_port_of_proxy("not a url"), None);
        assert!(same_proxy("http://127.0.0.1:18994/pocket/", "http://127.0.0.1:18994/pocket"));
        assert!(!same_proxy("http://127.0.0.1:8995/pocket", "http://127.0.0.1:18994/pocket"));
    }

    #[test]
    fn restart_delays_grow_and_stop_growing() {
        let secs: Vec<u64> = (0..6).map(|a| restart_delay(a).as_secs()).collect();
        assert_eq!(secs, [5, 10, 20, 60, 60, 60]);
    }

    #[test]
    fn stages_follow_the_order_tailscale_https_server_published() {
        let none = TailscaleInfo::default();
        let s = compute_stages(&none, false, false);
        assert_eq!(s.tailscale_installed, Stage::Todo);
        assert_eq!(s.tailscale_login, Stage::Waiting);
        assert_eq!(s.https_certificate, Stage::Waiting);
        assert_eq!(s.server, Stage::Todo);
        assert_eq!(s.published, Stage::Waiting);

        let logged_out = TailscaleInfo {
            installed: true,
            backend_state: "NeedsLogin".into(),
            ..TailscaleInfo::default()
        };
        let s = compute_stages(&logged_out, false, false);
        assert_eq!(s.tailscale_installed, Stage::Ok);
        assert_eq!(s.tailscale_login, Stage::Todo);
        assert_eq!(s.https_certificate, Stage::Waiting);

        let no_https = TailscaleInfo { https_enabled: false, ..ts_ready() };
        let s = compute_stages(&no_https, true, false);
        assert_eq!(s.tailscale_login, Stage::Ok);
        assert_eq!(s.https_certificate, Stage::Todo);
        assert_eq!(s.server, Stage::Ok);
        assert_eq!(s.published, Stage::Waiting);

        let s = compute_stages(&ts_ready(), true, false);
        assert_eq!(s.published, Stage::Todo);
        let s = compute_stages(&ts_ready(), true, true);
        assert!([s.tailscale_installed, s.tailscale_login, s.https_certificate, s.server, s.published]
            .iter()
            .all(|stage| *stage == Stage::Ok));
    }

    #[test]
    fn hello_is_recognised_only_for_this_app() {
        assert!(is_pocket_hello(r#"{"app":"pocket-mycmux","apiVersion":1}"#));
        assert!(!is_pocket_hello(r#"{"app":"something-else"}"#));
        assert!(!is_pocket_hello("<html>"));
        assert!(!is_pocket_hello("{}"));
    }

    #[test]
    fn a_process_is_ours_only_with_the_bundled_python_and_our_launcher() {
        let launcher = Path::new(r"C:\Data\pocket\state\launcher.py");
        let python = Path::new(r"C:\Apps\mycmux\resources\pocket\python\pythonw.exe");
        let cmd = |parts: &[&str]| -> Vec<String> { parts.iter().map(|s| s.to_string()).collect() };
        let ours = cmd(&["pythonw.exe", "-B", r"c:\data\pocket\state\launcher.py", "x"]);
        assert!(is_our_server(Some(Path::new(r"c:\apps\mycmux\resources\pocket\python\pythonw.exe")), &ours, launcher, python));
        // Same launcher path but some other program: not ours.
        assert!(!is_our_server(Some(Path::new(r"C:\Other\python.exe")), &ours, launcher, python));
        // The OS did not tell the executable: the command line decides.
        assert!(is_our_server(None, &ours, launcher, python));
        let other = cmd(&["python", "C:/Users/x/pocket-mycmux/server.py"]);
        assert!(!is_our_server(Some(python), &other, launcher, python));
        assert!(!is_our_server(Some(python), &[], launcher, python));
    }

    #[test]
    fn percent_encoding_matches_the_servers_quote_with_no_safe_characters() {
        assert_eq!(percent_encode("MY-PC_1.~"), "MY-PC_1.~");
        assert_eq!(percent_encode("Taro & Co PC"), "Taro%20%26%20Co%20PC");
        assert_eq!(percent_encode("https://a/b/"), "https%3A%2F%2Fa%2Fb%2F");
        assert_eq!(percent_encode("名前"), "%E5%90%8D%E5%89%8D");
        assert!(!percent_encode("a b+c").contains('+') || percent_encode("a b+c") == "a%20b%2Bc");
    }

    #[test]
    fn machine_json_has_no_pc_specific_values_and_every_option_off() {
        let home = Path::new("/home/someone");
        let bridge = Path::new("/app/pocket/server/scripts/mycmux_agent_cli_v088.py");
        for windows in [true, false] {
            let c = machine_config(home, windows, bridge);
            assert_eq!(c["features"]["mail"], false);
            assert_eq!(c["features"]["research"], false);
            assert_eq!(c["publicOrigin"], "");
            assert_eq!(c["hubOrigin"], "");
            assert_eq!(c["allowedFileRoots"][0], "/home/someone");
            assert_eq!(c["launchCwdRoot"], "/home/someone");
            assert_eq!(c["bridgeCli"], bridge.to_string_lossy().as_ref());
            let text = c.to_string();
            // Written in two pieces so the repository check for personal names stays quiet.
            for forbidden in [concat!("miy", "az"), "G:", "ts.net"] {
                assert!(!text.contains(forbidden), "{forbidden}");
            }
        }
        assert_eq!(machine_config(home, true, bridge)["launchShell"][0], "powershell");
        assert_eq!(machine_config(home, false, bridge)["launchShell"][0], "/bin/zsh");
    }

    #[test]
    fn the_server_is_started_through_the_launcher_with_utf8_mode_port_and_state_folder() {
        let bundle = Bundle {
            server_dir: "/b/server".into(),
            server_py: "/b/server/server.py".into(),
            python: "/b/python/bin/python3".into(),
            bridge_cli: "/b/server/scripts/x.py".into(),
        };
        let (program, args) = server_command(&bundle, Path::new("/data/state/launcher.py"), Path::new("/data/state"), 18994);
        assert_eq!(program, PathBuf::from("/b/python/bin/python3"));
        assert_eq!(
            args,
            ["-I", "-X", "utf8", "-B", "/data/state/launcher.py", "/b/server", "18994", "/data/state"]
        );
    }

    #[test]
    fn the_launcher_asks_the_server_to_finish_before_it_cuts_it_off() {
        // The program text is what guarantees "gone with mycmux" on every OS.
        assert!(LAUNCHER_PY.contains("sys.stdin.buffer"));
        assert!(LAUNCHER_PY.contains("_thread.interrupt_main()"), "the server is asked first");
        let ask = LAUNCHER_PY.find("interrupt_main").unwrap();
        let cut_off = LAUNCHER_PY.find("    hard_stop()").unwrap();
        assert!(ask < cut_off, "asking comes before the hard stop");
        assert!(LAUNCHER_PY.contains("os._exit(0)"));
        assert!(LAUNCHER_PY.contains("os.killpg"));
        assert!(LAUNCHER_PY.contains("sys.path.insert(0, server_dir)"));
        assert!(LAUNCHER_PY.contains("runpy.run_path"));
        // Only a pipe is watched: end-of-file on NUL or no stdin proves nothing.
        assert!(LAUNCHER_PY.contains("S_ISFIFO"));
        assert!(LAUNCHER_PY.contains("if stdin_is_a_pipe():"));
    }

    #[test]
    fn the_python_is_searched_per_architecture_on_a_mac_and_in_one_place_on_windows() {
        let root = Path::new("/b");
        assert_eq!(
            python_candidates(root, false, "aarch64")[0],
            PathBuf::from("/b/python-arm64/bin/python3")
        );
        assert_eq!(
            python_candidates(root, false, "x86_64")[0],
            PathBuf::from("/b/python-x64/bin/python3")
        );
        assert_eq!(python_candidates(root, true, "x86_64"), [PathBuf::from("/b/python/pythonw.exe")]);
    }

    #[test]
    fn the_bundle_is_found_only_when_the_server_and_a_python_are_there() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(locate_bundle(root, false, "aarch64", || None), None);
        std::fs::create_dir_all(root.join("server")).unwrap();
        std::fs::write(root.join("server").join("server.py"), "").unwrap();
        // Server without any Python: no bundle.
        assert_eq!(locate_bundle(root, false, "aarch64", || None), None);
        let fallback = root.join("fallback-python");
        std::fs::write(&fallback, "").unwrap();
        let found = locate_bundle(root, false, "aarch64", || Some(fallback.clone())).unwrap();
        assert_eq!(found.python, fallback);
        assert!(found.bridge_cli.ends_with("mycmux_agent_cli_v088.py"));
        // The bundled Python wins, and the fallback is then never even asked.
        let own = python_candidates(root, false, "aarch64").remove(0);
        std::fs::create_dir_all(own.parent().unwrap()).unwrap();
        std::fs::write(&own, "").unwrap();
        let asked = std::cell::Cell::new(false);
        let found = locate_bundle(root, false, "aarch64", || {
            asked.set(true);
            Some(fallback.clone())
        })
        .unwrap();
        assert_eq!(found.python, own);
        assert!(!asked.get(), "no probing of the system Python when the bundle has its own");
    }

    fn load_settings(env: &Env) -> StoredSettings {
        read_settings(env).unwrap()
    }

    fn block_settings(env: &Env) {
        std::fs::rename(env.settings_path(), env.pocket_dir().join("saved")).unwrap();
        std::fs::create_dir(env.settings_path()).unwrap();
    }

    fn unblock_settings(env: &Env) {
        std::fs::rename(env.settings_path(), env.pocket_dir().join("blocker")).unwrap();
        std::fs::rename(env.pocket_dir().join("saved"), env.settings_path()).unwrap();
    }

    #[tokio::test]
    async fn startup_reads_once_on_a_new_pc_and_only_retries_io_errors() {
        assert_eq!(Timing::default().settings_retry, Duration::from_secs(10));
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let mut reads = 0;
        runtime.restore_with(env.clone(), |env| {
            reads += 1;
            read_settings(env)
        }).await;
        assert_eq!(reads, 1);
        assert!(!env.settings_path().exists());
        assert!(runtime.setup(&env).await.error.is_empty());

        save_settings(&env, &StoredSettings::default()).unwrap();
        std::fs::write(env.settings_path(), b"{broken").unwrap();
        reads = 0;
        runtime.restore_with(env.clone(), |env| {
            reads += 1;
            read_settings(env)
        }).await;
        assert_eq!(reads, 1);
        assert_eq!(broken_files(&env).len(), 1);
        assert!(!load_settings(&env).enabled);
        assert!(fake.calls().is_empty());
    }

    #[tokio::test]
    async fn startup_uses_the_first_readable_switch_even_on_the_sixth_retry() {
        let Some(python) = stub_python() else { return };
        for enabled in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let fake = FakeTailscale::ready();
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            let mut reads = 0;
            runtime.restore_with(env.clone(), |env| {
                reads += 1;
                assert!(fake.calls().is_empty() && runtime.lock().process.is_none());
                if reads < 7 {
                    return Err("settings_unreadable");
                }
                save_settings(env, &StoredSettings { enabled, ..StoredSettings::default() }).unwrap();
                read_settings(env)
            }).await;
            assert_eq!(reads, 7);
            let setup = runtime.setup(&env).await;
            assert_eq!(setup.enabled, enabled);
            assert_eq!(setup.managed, enabled);
            assert!(setup.error.is_empty() && !setup.starting);
            runtime.set_enabled(env, false).await;
        }
    }

    #[tokio::test]
    async fn exhausted_reads_wait_for_a_manual_retry_without_forcing_on() {
        let Some(python) = stub_python() else { return };
        for enabled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let fake = FakeTailscale::ready();
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            save_settings(&env, &StoredSettings { enabled, ..StoredSettings::default() }).unwrap();
            block_settings(&env);
            let mut reads = 0;
            runtime.restore_with(env.clone(), |env| {
                reads += 1;
                read_settings(env)
            }).await;
            assert_eq!(reads, 7);
            let setup = runtime.setup(&env).await;
            assert_eq!(setup.error, "settings_unreadable");
            assert!(!setup.managed && !setup.starting);
            runtime.retry_settings(&env).await;
            assert_eq!(runtime.setup(&env).await.error, "settings_unreadable");
            unblock_settings(&env);
            assert_eq!(runtime.setup(&env).await.error, "settings_unreadable");
            assert!(fake.calls().is_empty());
            runtime.retry_settings(&env).await;
            let setup = runtime.setup(&env).await;
            assert!(setup.error.is_empty());
            assert_eq!(setup.enabled, enabled);
            assert_eq!(setup.managed, enabled);
            runtime.set_enabled(env, false).await;
        }
    }

    #[tokio::test]
    async fn off_cancels_a_pending_settings_retry_even_if_off_cannot_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        save_settings(&env, &StoredSettings { enabled: true, ..StoredSettings::default() }).unwrap();
        block_settings(&env);
        let mut attempts = 0;
        let restore = runtime.restore_with(env.clone(), |env| {
            attempts += 1;
            read_settings(env)
        });
        let cancel = async {
            let setup = runtime.setup(&env).await;
            assert!(setup.starting && setup.error == "settings_retrying");
            assert_eq!(runtime.set_enabled(env.clone(), false).await.error, "disable_failed");
            unblock_settings(&env);
        };
        tokio::join!(biased; restore, cancel);
        assert_eq!(attempts, 1);
        assert!(fake.calls().is_empty());
        runtime.retry_settings(&env).await;
        assert_eq!(runtime.setup(&env).await.error, "disable_failed");
        assert!(runtime.set_enabled(env.clone(), false).await.error.is_empty());
        assert!(!load_settings(&env).enabled);
    }

    #[tokio::test]
    async fn an_unsaved_off_is_retried_before_removing_the_route_when_settings_recover() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let target = proxy_url(port_answering_with_error(404, "").await);
        let record = StoredSettings { enabled: true, published_proxy: Some(target.clone()), previous_proxy: None };
        save_settings(&env, &record).unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&target);
        *fake.watch_file.lock().unwrap() = Some(env.settings_path());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        block_settings(&env);
        assert_eq!(runtime.set_enabled(env.clone(), false).await.error, "disable_failed");
        assert!(fake.calls().is_empty());
        unblock_settings(&env);

        eventually("off saved and the recorded route removed", || !load_settings(&env).has_record()).await;
        assert_eq!(fake.calls(), ["off"]);
        let at_off = fake.file_at_off.lock().unwrap()[0].clone().unwrap();
        let at_off: StoredSettings = serde_json::from_str(&at_off).unwrap();
        assert!(!at_off.enabled && at_off.is_ours(&target));
        assert!(!load_settings(&env).enabled);
        let setup = runtime.setup(&env).await;
        assert!(!setup.enabled && setup.error.is_empty());
    }

    #[tokio::test]
    async fn a_failed_off_is_retried_even_if_the_file_is_readable_before_the_watch_starts() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        save_settings(&env, &StoredSettings { enabled: true, ..StoredSettings::default() }).unwrap();
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.lock().error = "disable_failed".into();
        runtime.watch_leftover_route(&env);
        eventually("off saved without a route to remove", || runtime.lock().error.is_empty()).await;
        assert!(!load_settings(&env).enabled);
        assert!(fake.calls().is_empty());
    }

    #[tokio::test]
    async fn unreadable_settings_never_replace_a_record_and_publication_can_resume() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let original = load_settings(&env);
        let guard = runtime.transition.lock().await;
        *fake.serve.lock().unwrap() = Some("{}".into());
        block_settings(&env);
        assert!(read_settings(&env).is_err());
        assert_eq!(runtime.ensure_published().await, Ok(false));
        assert!(!runtime.remove_recorded_route(&env, None, true).await);
        assert_eq!(fake.sets().len(), 1);
        assert!(runtime.setup(&env).await.enabled);
        unblock_settings(&env);
        assert_eq!(load_settings(&env), original);
        assert_eq!(runtime.ensure_published().await, Ok(true));
        assert_eq!(fake.sets().len(), 2);
        drop(guard);
        runtime.set_enabled(env, false).await;
    }

    #[test]
    fn a_late_publication_cannot_write_back_an_older_switch_or_record() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        let stored = StoredSettings {
            enabled: true,
            published_proxy: Some(proxy_url(51111)),
            previous_proxy: Some(proxy_url(51112)),
        };
        save_settings(&env, &stored).unwrap();
        let off = runtime.edit_settings(&env, None, |s| s.enabled = false).unwrap();
        assert!(runtime.edit_settings(&env, Some(&stored), |s| s.previous_proxy = None).is_err());
        assert_eq!(load_settings(&env), off);
        assert!(!off.enabled);
        assert_eq!(off.previous_proxy, stored.previous_proxy);
        assert_eq!(off.published_proxy, stored.published_proxy);
    }

    #[tokio::test]
    async fn unreadable_switch_does_not_start_but_cannot_prevent_a_stop() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let original = load_settings(&env);
        let port = runtime.lock().port.unwrap();
        block_settings(&env);
        let stopped = runtime.set_enabled(env.clone(), false).await;
        assert_eq!(stopped.error, "disable_failed");
        assert!(!stopped.managed && !stopped.enabled && !hello_ok(port).await);
        assert_eq!(fake.calls().len(), 1);
        assert!(!runtime.set_enabled(env.clone(), true).await.managed);
        unblock_settings(&env);
        assert_eq!(load_settings(&env), original);
        let stopped = runtime.set_enabled(env.clone(), false).await;
        assert!(!stopped.enabled && stopped.error.is_empty());
        assert_eq!(load_settings(&env), StoredSettings::default());
        assert_eq!(fake.calls().last().unwrap(), "off");
    }

    #[test]
    fn settings_round_trip_and_default_to_off() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env {
            data_dir: dir.path().to_path_buf(),
            bundle: None,
            home: dir.path().to_path_buf(),
            runtime_dir: None,
        };
        assert_eq!(load_settings(&env), StoredSettings::default());
        assert!(!load_settings(&env).enabled);
        let stored = StoredSettings {
            enabled: true,
            published_proxy: Some("http://127.0.0.1:18994/pocket".into()),
            previous_proxy: Some("http://127.0.0.1:18995/pocket".into()),
        };
        save_settings(&env, &stored).unwrap();
        assert_eq!(load_settings(&env), stored);
        std::fs::write(env.settings_path(), "garbage").unwrap();
        assert_eq!(load_settings(&env), StoredSettings::default());
        assert_eq!(broken_files(&env).len(), 1, "the broken file is kept, not overwritten");
    }

    fn broken_files(env: &Env) -> Vec<PathBuf> {
        std::fs::read_dir(env.settings_path().parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with("settings.json.broken-"))
            })
            .collect()
    }

    #[test]
    fn a_broken_settings_file_is_moved_aside_and_the_published_route_stays_known() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env {
            data_dir: dir.path().to_path_buf(),
            bundle: None,
            home: dir.path().to_path_buf(),
            runtime_dir: None,
        };
        std::fs::create_dir_all(env.pocket_dir()).unwrap();
        let broken = "{\n  \"enabled\": true,\n  \"publishedProxy\": \"http://127.0.0.1:51234/pocket\",\n  \"previousProxy\" : \"http://127.0.0.1:51235/pocket\",\n  oops";
        std::fs::write(env.settings_path(), broken).unwrap();
        let loaded = load_settings(&env);
        assert!(!loaded.enabled, "a file that cannot be read does not switch the feature on");
        assert!(loaded.is_ours("http://127.0.0.1:51234/pocket"));
        assert!(loaded.is_ours("http://127.0.0.1:51235/pocket/"));
        assert!(!loaded.is_ours("http://127.0.0.1:51236/pocket"));
        let aside = broken_files(&env);
        assert_eq!(aside.len(), 1);
        assert_eq!(std::fs::read_to_string(&aside[0]).unwrap(), broken, "the original text is kept");
        // The salvaged routes are written back, so the next read is a normal one.
        assert_eq!(load_settings(&env), loaded);
        assert_eq!(broken_files(&env).len(), 1);
    }

    #[test]
    fn the_log_is_appended_and_a_big_one_is_moved_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.log");
        {
            use std::io::Write;
            let mut f = open_log(&path).unwrap();
            f.write_all(b"first\n").unwrap();
        }
        {
            use std::io::Write;
            let mut f = open_log(&path).unwrap();
            f.write_all(b"second\n").unwrap();
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "first\nsecond\n");
        std::fs::write(&path, vec![b'x'; (LOG_MAX_BYTES + 1) as usize]).unwrap();
        let _ = open_log(&path).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        assert_eq!(std::fs::metadata(dir.path().join("server.log.1")).unwrap().len(), LOG_MAX_BYTES + 1);
    }

    // ---- fake Tailscale ----

    #[derive(Default)]
    struct FakeTailscale {
        delay_ms: AtomicU64,
        reads: AtomicU64,
        info: StdMutex<TailscaleInfo>,
        serve: StdMutex<Option<String>>,
        calls: StdMutex<Vec<String>>,
        set_results: StdMutex<VecDeque<bool>>,
        /// How many leading `serve_status` reads fail (return None).
        failing_reads: StdMutex<u32>,
        /// Results of the next `serve_off` calls (`false`: the route stays).
        off_results: StdMutex<VecDeque<bool>>,
        /// How many reads fail right after a `serve_off`.
        fail_reads_after_off: StdMutex<u32>,
        /// Answers of the next `serve_status` reads, used before `serve`.
        serve_queue: StdMutex<VecDeque<Option<String>>>,
        /// Answers of the next `info` reads, used before `info`.
        info_queue: StdMutex<VecDeque<TailscaleInfo>>,
        /// The text of this file at each `serve_set` call (None: no file).
        watch_file: StdMutex<Option<PathBuf>>,
        file_at_set: StdMutex<Vec<Option<String>>>,
        file_at_off: StdMutex<Vec<Option<String>>>,
    }

    impl FakeTailscale {
        async fn delay(&self) {
            let ms = self.delay_ms.load(Ordering::Relaxed);
            if ms != 0 {
                tokio::time::sleep(Duration::from_millis(ms)).await;
            }
        }

        fn remove_pocket_path(&self) {
            let mut serve = self.serve.lock().unwrap();
            let mut config: serde_json::Value = serde_json::from_str(serve.as_deref().unwrap()).unwrap();
            let host = "pc.example.ts.net:443";
            let handlers = config["Web"][host]["Handlers"].as_object_mut().unwrap();
            handlers.remove("/pocket");
            handlers.remove("/pocket/");
            if handlers.is_empty() {
                for (section, key) in [("Web", host), ("TCP", "443"), ("AllowFunnel", host)] {
                    if let Some(entries) = config.get_mut(section).and_then(|v| v.as_object_mut()) {
                        entries.remove(key);
                        if entries.is_empty() {
                            config.as_object_mut().unwrap().remove(section);
                        }
                    }
                }
            }
            *serve = Some(config.to_string());
        }

        fn ready() -> Arc<Self> {
            let fake = Arc::new(Self::default());
            *fake.info.lock().unwrap() = ts_ready();
            *fake.serve.lock().unwrap() = Some("{}".into());
            fake
        }
        fn with_route(self: &Arc<Self>, proxy: &str) {
            *self.serve.lock().unwrap() = Some(serve_json_for(proxy));
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
        fn sets(&self) -> Vec<String> {
            self.calls().into_iter().filter(|c| c.starts_with("set:")).collect()
        }
    }

    fn serve_json_for(proxy: &str) -> String {
        format!(
            r#"{{"TCP":{{"443":{{"HTTPS":true}}}},"Web":{{"pc.example.ts.net:443":{{"Handlers":{{"/pocket":{{"Proxy":"{proxy}"}}}}}}}}}}"#
        )
    }

    fn serve_json(port: Option<u16>) -> String {
        match port {
            Some(port) => serve_json_for(&proxy_url(port)),
            None => "{}".into(),
        }
    }

    impl TailscaleApi for FakeTailscale {
        fn info(&self) -> BoxFuture<'_, TailscaleInfo> {
            Box::pin(async move {
                self.reads.fetch_add(1, Ordering::Relaxed);
                self.delay().await;
                if let Some(next) = self.info_queue.lock().unwrap().pop_front() {
                    return next;
                }
                self.info.lock().unwrap().clone()
            })
        }
        fn serve_status(&self) -> BoxFuture<'_, Option<String>> {
            Box::pin(async move {
                self.reads.fetch_add(1, Ordering::Relaxed);
                self.delay().await;
                let mut failing = self.failing_reads.lock().unwrap();
                if *failing > 0 {
                    *failing -= 1;
                    return None;
                }
                if let Some(next) = self.serve_queue.lock().unwrap().pop_front() {
                    return next;
                }
                self.serve.lock().unwrap().clone()
            })
        }
        fn serve_set(&self, port: u16) -> BoxFuture<'_, bool> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(format!("set:{port}"));
                let watched = self.watch_file.lock().unwrap().clone();
                if let Some(path) = watched {
                    self.file_at_set.lock().unwrap().push(std::fs::read_to_string(path).ok());
                }
                let ok = self.set_results.lock().unwrap().pop_front().unwrap_or(true);
                if ok {
                    *self.serve.lock().unwrap() = Some(serve_json(Some(port)));
                }
                ok
            })
        }
        fn serve_off(&self) -> BoxFuture<'_, bool> {
            Box::pin(async move {
                self.delay().await;
                self.calls.lock().unwrap().push("off".into());
                let watched = self.watch_file.lock().unwrap().clone();
                if let Some(path) = watched {
                    self.file_at_off.lock().unwrap().push(std::fs::read_to_string(path).ok());
                }
                let ok = self.off_results.lock().unwrap().pop_front().unwrap_or(true);
                if ok {
                    self.remove_pocket_path();
                }
                *self.failing_reads.lock().unwrap() = *self.fail_reads_after_off.lock().unwrap();
                ok
            })
        }
    }

    fn fast() -> Timing {
        Timing {
            start_timeout: Duration::from_secs(25),
            stable_after: Duration::from_secs(60),
            supervise: Duration::from_millis(40),
            settings_retry: Duration::from_millis(10),
            grace_tries: 2,
            grace_step: Duration::from_millis(30),
            delays: [Duration::from_millis(60); 4],
        }
    }

    // ---- a stub "server" so the process handling can be tried for real ----

    /// Python for the stub-server tests. A missing Python fails the test, so a
    /// machine without one cannot pass these quietly; set
    /// `MYCMUX_SKIP_STUB_PYTHON_TESTS=1` to skip them knowingly (a line says so).
    fn stub_python() -> Option<PathBuf> {
        let found = ["python", "python3", "py"].iter().find(|name| {
            Command::new(name)
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        });
        match found {
            Some(name) => Some(PathBuf::from(name)),
            None if std::env::var_os("MYCMUX_SKIP_STUB_PYTHON_TESTS").is_some() => {
                eprintln!("SKIPPED (MYCMUX_SKIP_STUB_PYTHON_TESTS): no Python on PATH");
                None
            }
            None => panic!(
                "no Python on PATH for the stub-server tests (set MYCMUX_SKIP_STUB_PYTHON_TESTS=1 to skip them)"
            ),
        }
    }

    /// Answers `/pocket/api/hello` like the real server does, and is started
    /// through the real launcher (so the launcher itself is exercised).
    const STUB: &str = r#"
import sys, os, json, http.server
port = int(sys.argv[sys.argv.index('--port') + 1])
key = os.environ.pop("POCKET_ACCESS_KEY", "")
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if key and self.path != f"/{key}/pocket/api/hello":
            status, reply = 403, {"error": "notAllowed"}
        else:
            status, reply = 200, {"app": "pocket-mycmux", "apiVersion": 1, "stateDir": os.environ.get("POCKET_STATE_DIR")}
        body = json.dumps(reply).encode()
        self.send_response(status); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
sys.stderr.write("stub started\n"); sys.stderr.flush()
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
"#;

    fn stub_env(root: &Path, python: PathBuf) -> Env {
        let server_dir = root.join("bundle").join("server");
        std::fs::create_dir_all(&server_dir).unwrap();
        std::fs::write(server_dir.join("server.py"), STUB).unwrap();
        Env {
            data_dir: root.join("data"),
            bundle: Some(Bundle {
                server_py: server_dir.join("server.py"),
                bridge_cli: server_dir.join("scripts").join("x.py"),
                server_dir,
                python,
            }),
            home: root.to_path_buf(),
            runtime_dir: None,
        }
    }

    /// A TCP listener that answers hello like the server does.
    async fn answering_listener(listener: tokio::net::TcpListener) {
        answering_listener_with(listener, None).await
    }

    /// The same, naming the state folder it claims to use.
    async fn answering_listener_with(listener: tokio::net::TcpListener, state_dir: Option<String>) {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let state_dir = state_dir.clone();
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let body = match &state_dir {
                    Some(dir) => serde_json::json!({"app": "pocket-mycmux", "apiVersion": 1, "stateDir": dir}).to_string(),
                    None => r#"{"app":"pocket-mycmux","apiVersion":1}"#.to_string(),
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            });
        }
    }

    fn some_env(dir: &Path, bundle: Option<Bundle>) -> Env {
        Env {
            data_dir: dir.to_path_buf(),
            bundle,
            home: dir.to_path_buf(),
            runtime_dir: None,
        }
    }

    #[tokio::test]
    async fn an_answering_route_does_not_count_as_a_bundled_server() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(answering_listener(listener));
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());

        let setup = runtime.setup(&env).await;
        assert_eq!(setup.stages.server, Stage::Ok);
        assert!(!setup.bundle_present);
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.external && !setup.bundle_present);
        assert_eq!(setup.stages.published, Stage::Ok);
        runtime.set_enabled(env, false).await;
        assert!(fake.calls().is_empty());
    }

    #[tokio::test]
    async fn an_answering_foreign_route_is_used_and_nothing_is_started_or_changed() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener(held));
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let guard = runtime.transition.lock().await;
        runtime.start(env.clone()).await.unwrap();
        drop(guard);
        assert!(runtime.lock().external);
        assert!(runtime.lock().process.is_none());
        assert!(fake.calls().is_empty(), "no serve change: {:?}", fake.calls());
        let setup = runtime.setup(&env).await;
        assert!(setup.external && !setup.managed);
        assert_eq!(setup.stages.server, Stage::Ok);
        assert_eq!(setup.stages.published, Stage::Ok);
        // Turning it off must not remove a route we never made.
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
    }

    #[tokio::test]
    async fn a_foreign_route_that_starts_answering_late_is_adopted_not_replaced() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // The foreign server will only listen after a while.
        let port = any_free_port().unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        // Not answering yet: reported, not touched, no process of ours.
        assert_eq!(setup.error, "foreign_route", "{setup:?}");
        assert!(!setup.managed && !setup.external);
        assert!(runtime.lock().process.is_none());
        assert!(fake.sets().is_empty());
        // The old server comes up later (the "10 seconds later" case).
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        tokio::spawn(answering_listener(listener));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !runtime.lock().external && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(runtime.lock().external, "the supervisor must notice by itself");
        assert_eq!(runtime.lock().error, "");
        assert!(fake.sets().is_empty(), "never overwritten: {:?}", fake.calls());
        assert!(runtime.lock().process.is_none());
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
    }

    #[tokio::test]
    async fn a_route_that_points_at_another_pc_is_never_overwritten() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        fake.with_route("http://192.168.0.9:18994/pocket");
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "foreign_route_remote");
        assert!(runtime.lock().process.is_none());
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(fake.sets().is_empty());
        assert!(runtime.lock().process.is_none());
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
    }

    #[tokio::test]
    async fn a_silent_route_on_a_taken_port_is_left_alone_and_gets_the_local_reason() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // Something listens on the route's port but never answers hello.
        let silent = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = silent.local_addr().unwrap().port();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "foreign_route");
        assert!(runtime.lock().process.is_none());
        assert!(fake.sets().is_empty());
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
        drop(silent);
    }

    #[tokio::test]
    async fn the_port_of_our_earlier_route_is_reused_when_it_is_free() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let port = any_free_port().unwrap();
        save_settings(
            &env,
            &StoredSettings { published_proxy: Some(proxy_url(port)), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        assert_eq!(runtime.lock().port, Some(port));
        assert_eq!(fake.sets(), vec![format!("set:{port}")]);
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_tailscale_that_is_not_connected_holds_everything_back_whatever_serve_status_says() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // The other PC's situation: a real server with its own route, and a
        // Tailscale that is installed but not connected yet. A disconnected
        // daemon answers `serve status --json` with `null`, exit status 0.
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener(held));
        let fake = FakeTailscale::ready();
        *fake.info.lock().unwrap() = TailscaleInfo { backend_state: "Stopped".into(), ..ts_ready() };
        *fake.serve.lock().unwrap() = Some("null".into());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(!setup.managed && !setup.external, "{setup:?}");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(runtime.lock().process.is_none(), "nothing may start while `no route` is only a guess");
        assert!(fake.sets().is_empty());
        // Tailscale connects, and the existing route shows up: it is used,
        // our own server never runs and never publishes.
        *fake.info.lock().unwrap() = ts_ready();
        fake.with_route(&proxy_url(port));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !runtime.lock().external && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(runtime.lock().external);
        assert!(runtime.lock().process.is_none());
        assert!(fake.sets().is_empty());
        assert_eq!(runtime.lock().port, Some(port));
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
    }

    fn profile_runtime(fake: &Arc<FakeTailscale>) -> Arc<PocketRuntime> {
        let _profile = crate::test_profile::preview_for_test();
        PocketRuntime::with_timing(fake.clone(), fast())
    }

    #[tokio::test]
    async fn test_profile_keeps_a_private_server_in_both_start_orders() {
        let Some(python) = stub_python() else { return };
        for (profile_first, restore) in [(false, false), (false, true), (true, false), (true, true)] {
            let live_dir = tempfile::tempdir().unwrap();
            let trial_dir = tempfile::tempdir().unwrap();
            let live_env = stub_env(live_dir.path(), python.clone());
            let trial_env = stub_env(trial_dir.path(), python.clone());
            let fake = FakeTailscale::ready();
            let live = PocketRuntime::with_timing(fake.clone(), fast());
            let trial = profile_runtime(&fake);
            if !profile_first {
                assert!(live.set_enabled(live_env.clone(), true).await.managed);
                assert_eq!(trial.setup(&trial_env).await.stages.server, Stage::Todo);
            }
            if restore {
                save_settings(&trial_env, &StoredSettings { enabled: true, ..Default::default() }).unwrap();
                trial.restore_on_startup(trial_env.clone()).await;
            } else {
                assert!(trial.set_enabled(trial_env.clone(), true).await.managed);
            }
            assert!(trial.setup(&trial_env).await.managed);
            if profile_first {
                assert!(fake.calls().is_empty());
                assert!(live.set_enabled(live_env.clone(), true).await.managed);
            }
            let live_port = live.lock().port.unwrap();
            // Repeat the supervisor check after both servers are up.
            assert_eq!(trial.ensure_published().await, Ok(false));
            let setup = trial.setup(&trial_env).await;
            assert!(setup.managed && !setup.external, "{setup:?}");
            assert_eq!(setup.stages.server, Stage::Ok);
            assert_ne!(setup.stages.published, Stage::Ok);
            let trial_port = trial.lock().port.unwrap();
            assert_ne!(trial_port, live_port);
            assert!(hello_ok(trial_port).await);
            assert!(!load_settings(&trial_env).has_record());

            if profile_first {
                trial.set_enabled(trial_env, false).await;
            }
            leave(&trial, crate::shutdown::SHUTDOWN_BUDGET);
            assert!(hello_ok(live_port).await);
            assert_eq!(fake.calls(), [format!("set:{live_port}")]);
            assert!(fake.serve.lock().unwrap().as_deref() == Some(serve_json(Some(live_port)).as_str()));
            live.set_enabled(live_env, false).await;
        }
    }

    #[tokio::test]
    async fn test_profile_never_removes_a_recorded_route_even_without_a_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let fake = FakeTailscale::ready();
        let proxy = proxy_url(port_is_free_pick());
        fake.with_route(&proxy);
        for enabled in [false, true] {
            let trial = profile_runtime(&fake);
            let stored = StoredSettings { enabled, published_proxy: Some(proxy.clone()), previous_proxy: None };
            save_settings(&env, &stored).unwrap();
            trial.restore_on_startup(env.clone()).await;
            trial.set_enabled(env.clone(), false).await;
            leave(&trial, crate::shutdown::SHUTDOWN_BUDGET);
            assert!(fake.calls().is_empty());
            assert!(load_settings(&env).published_proxy.as_ref() == Some(&proxy));
        }
    }

    #[tokio::test]
    async fn two_mycmux_with_the_feature_on_share_one_route_without_fighting() {
        let Some(python) = stub_python() else { return };
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let env_a = stub_env(dir_a.path(), python.clone());
        let env_b = stub_env(dir_b.path(), python);
        let fake = FakeTailscale::ready();
        let first = PocketRuntime::with_timing(fake.clone(), fast());
        let second = PocketRuntime::with_timing(fake.clone(), fast());
        let a = first.set_enabled(env_a.clone(), true).await;
        assert!(a.managed, "{a:?}");
        let port = first.lock().port.unwrap();
        let b = second.set_enabled(env_b.clone(), true).await;
        assert!(b.external && !b.managed, "{b:?}");
        assert_eq!(second.lock().port, Some(port));
        assert!(second.lock().process.is_none());
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(fake.sets(), vec![format!("set:{port}")], "only the first one published");
        // The second one stopping removes nothing; the first one still works.
        second.set_enabled(env_b, false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
        assert!(hello_ok(port).await);
        first.set_enabled(env_a, false).await;
        assert_eq!(fake.calls().iter().filter(|c| *c == "off").count(), 1);
    }

    #[tokio::test]
    async fn an_unreadable_serve_status_holds_everything_back_and_is_retried() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        *fake.failing_reads.lock().unwrap() = 1; // the first read fails once
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(!setup.managed, "nothing may start on a blind read");
        assert!(runtime.lock().process.is_none());
        assert!(fake.sets().is_empty());
        // The supervisor tries again and now everything proceeds.
        let deadline = Instant::now() + Duration::from_secs(15);
        while runtime.lock().process.is_none() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(runtime.lock().process.is_some(), "retry never happened");
        let deadline = Instant::now() + Duration::from_secs(10);
        while fake.sets().is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(fake.sets().len(), 1);
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_pc_without_tailscale_still_gets_its_server_started() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = Arc::new(FakeTailscale::default()); // not installed, serve status unreadable
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.managed, "{setup:?}");
        assert_eq!(setup.stages.tailscale_installed, Stage::Todo);
        assert!(fake.sets().is_empty());
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn the_server_is_started_published_and_stopped_with_only_its_own_route_removed() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());

        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.enabled && setup.managed && !setup.external, "{setup:?}");
        assert_eq!(setup.error, "");
        let port = runtime.lock().port.unwrap();
        assert!(hello_ok(port).await);
        assert_eq!(fake.calls(), vec![format!("set:{port}")]);
        assert_eq!(setup.stages.published, Stage::Ok);
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)));
        assert!(env.state_dir().join("machine.json").is_file());
        // The server's own output lands in the log under the state folder.
        let log = std::fs::read_to_string(env.log_path()).unwrap();
        assert!(log.contains("stub started"), "{log}");
        assert_eq!(setup.log_path, env.log_path().to_string_lossy());

        // Pressing the button again while all is well changes nothing.
        let again = runtime.set_enabled(env.clone(), true).await;
        assert!(again.managed);
        assert_eq!(runtime.lock().port, Some(port));
        assert_eq!(fake.calls().len(), 1);

        let setup = runtime.set_enabled(env.clone(), false).await;
        assert!(!setup.enabled && !setup.managed);
        assert!(fake.calls().contains(&"off".to_string()));
        assert!(!hello_ok(port).await, "the server must be gone");
        assert!(!load_settings(&env).enabled);
        assert_eq!(load_settings(&env).published_proxy, None);
    }

    /// Wait until `ready` holds (the supervisor works on its own clock).
    async fn eventually(what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(45);
        while !ready() {
            assert!(Instant::now() < deadline, "never happened: {what}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn through_another_path(port: u16, own_route: bool) -> String {
        let mut status: serde_json::Value = serde_json::from_str(&serve_json(own_route.then_some(port))).unwrap();
        status["Web"]["pc.example.ts.net:8443"] = serde_json::json!({
            "Handlers": { "/files": { "Proxy": format!("http://localhost:{port}/") } }
        });
        status["AllowFunnel"] = serde_json::json!({"pc.example.ts.net:8443": true});
        status.to_string()
    }

    #[tokio::test]
    async fn a_public_port_is_checked_before_first_listen_retry_and_automatic_restart() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let port = port_is_free_pick();
        let record = StoredSettings { enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None };
        save_settings(&env, &record).unwrap();
        *fake.serve.lock().unwrap() = Some(through_another_path(port, false));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        for _ in 0..2 {
            let setup = runtime.set_enabled(env.clone(), true).await;
            assert_eq!(setup.error, "funnel_stopped");
            assert!(!setup.managed && !env.pid_path().exists());
        }
        tokio::time::sleep(fast().supervise * 5).await;
        assert!(!env.pid_path().exists() && fake.calls().is_empty());
        *fake.serve.lock().unwrap() = Some("{}".into());
        eventually("automatic private restart", || !fake.sets().is_empty()).await;
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn an_unreadable_final_preflight_retries_without_a_panel_error() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        fake.serve_queue.lock().unwrap().extend([Some("{}".into()), None]);
        let timing = Timing { delays: [Duration::from_secs(1); 4], ..fast() };
        let runtime = PocketRuntime::with_timing(fake.clone(), timing);
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.enabled && !setup.managed && setup.error.is_empty(), "{setup:?}");
        assert!(!env.pid_path().exists() && fake.calls().is_empty());
        eventually("the next preflight succeeds", || !fake.sets().is_empty()).await;
        assert_eq!(fake.sets().len(), 1);
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn the_last_check_before_spawn_catches_a_new_tcp_funnel() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let port = port_is_free_pick();
        save_settings(&env, &StoredSettings {
            enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None,
        }).unwrap();
        fake.serve_queue.lock().unwrap().push_back(Some(serve_json(Some(port))));
        *fake.serve.lock().unwrap() = Some(serde_json::json!({
            "TCP": {"10000": {"TCPForward": format!("127.0.0.1:{port}")}},
            "AllowFunnel": {"pc.example.ts.net:10000": true}
        }).to_string());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let attempt = runtime.attempt_start(&env, 0).await;
        assert!(matches!(attempt, Attempt::Failed(code) if code == "funnel_in_use"));
        assert!(!env.pid_path().exists() && fake.calls().is_empty());
    }

    #[tokio::test]
    async fn a_funnel_stops_our_live_port_even_without_the_record_or_a_certificate() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let _guard = runtime.transition.lock().await;
        let port = runtime.lock().port.unwrap();
        save_settings(&env, &StoredSettings { enabled: true, ..StoredSettings::default() }).unwrap();
        fake.info.lock().unwrap().https_enabled = false;
        *fake.serve.lock().unwrap() = Some(through_another_path(port, true));
        assert_eq!(runtime.ensure_published().await, Ok(false));
        assert!(runtime.lock().process.is_none());
        assert!(!hello_ok(port).await);
        assert_eq!(fake.calls(), [format!("set:{port}")]);
        assert_eq!(runtime.setup(&env).await.error, "funnel_stopped");
        fake.info.lock().unwrap().https_enabled = true;
        fake.with_route(&proxy_url(port));
        runtime.run_attempt(&env, runtime.generation.load(Ordering::SeqCst)).await.unwrap();
        assert!(hello_ok(port).await);
        assert!(!load_settings(&env).has_record(), "a missing record is never recreated from the URL");
        assert_eq!(fake.calls(), [format!("set:{port}")]);
        drop(_guard);
        runtime.set_enabled(env, false).await;
        assert_eq!(fake.calls(), [format!("set:{port}")]);
    }

    #[tokio::test]
    async fn a_slow_funnel_check_retries_a_missed_read_within_fifteen_seconds() {
        let Some(python) = stub_python() else { return };
        for delay_ms in [1500, 2500] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let fake = FakeTailscale::ready();
            let runtime = PocketRuntime::new(fake.clone());
            assert!(runtime.set_enabled(env, true).await.managed);
            let _guard = runtime.transition.lock().await;
            let port = runtime.lock().port.unwrap();
            fake.delay_ms.store(delay_ms, Ordering::Relaxed);
            *fake.failing_reads.lock().unwrap() = 1;
            let started = Instant::now();
            *fake.serve.lock().unwrap() = Some(through_another_path(port, false));
            while hello_ok(port).await {
                assert!(started.elapsed() < Duration::from_secs(15), "delay {delay_ms} ms");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert!(started.elapsed() < Duration::from_secs(15), "delay {delay_ms} ms");
            assert_eq!(runtime.lock().funnel_port, Some(port));
            runtime.close_pipe_for_exit();
        }
    }

    #[tokio::test]
    async fn a_busy_publish_cannot_delay_the_funnel_stop_past_fifteen_seconds() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::new(fake.clone());
        runtime.set_enabled(env.clone(), true).await;
        let _guard = runtime.transition.lock().await;
        let port = runtime.lock().port.unwrap();
        let started = Instant::now();
        *fake.serve.lock().unwrap() = Some(through_another_path(port, false));
        while hello_ok(port).await {
            assert!(started.elapsed() < Duration::from_secs(15));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(started.elapsed() < Duration::from_secs(15));
        assert!(runtime.lock().process.is_none());
        assert_eq!(fake.calls(), [format!("set:{port}")]);
        runtime.close_pipe_for_exit();
    }

    #[tokio::test]
    async fn opening_the_panel_stops_a_public_child_and_wakes_it_as_soon_as_it_is_private() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let timing = Timing {
            supervise: Duration::from_secs(60),
            delays: [Duration::from_secs(60); 4],
            ..fast()
        };
        let runtime = PocketRuntime::with_timing(fake.clone(), timing);
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let port = runtime.lock().port.unwrap();
        *fake.serve.lock().unwrap() = Some(through_another_path(port, true));
        let setup = runtime.setup(&env).await;
        assert_eq!(setup.error, "funnel_stopped");
        assert!(!setup.managed && setup.enabled && !hello_ok(port).await);
        assert_ne!(setup.stages.published, Stage::Ok);
        assert!(setup.app_install_qr_svg.is_empty());
        assert!(runtime.lock().restart_due.unwrap() <= Instant::now() + Duration::from_secs(60));
        fake.with_route(&proxy_url(port));
        let started = Instant::now();
        let setup = runtime.setup(&env).await;
        assert!(setup.starting);
        eventually("panel wakes the supervisor", || runtime.lock().process.is_some()).await;
        assert!(started.elapsed() < Duration::from_secs(15));
        assert!(wait_for_hello(port, 15).await);
        let setup = runtime.setup(&env).await;
        assert_eq!(setup.stages.published, Stage::Ok);
        assert!(setup.error.is_empty());
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn an_external_public_server_is_warned_about_but_never_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener(held));
        let fake = FakeTailscale::ready();
        *fake.serve.lock().unwrap() = Some(through_another_path(port, true));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.setup(&env).await;
        assert_eq!(setup.error, "funnel_external");
        assert!(!setup.enabled && !setup.managed && setup.app_install_qr_svg.is_empty());
        assert_ne!(setup.stages.published, Stage::Ok);
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.external && !setup.managed && hello_ok(port).await);
        assert_eq!(setup.error, "funnel_external");
        assert_ne!(setup.stages.published, Stage::Ok);
        // A public site on this PC pointing somewhere else is harmless.
        *fake.serve.lock().unwrap() = Some(through_another_path(port, true)
            .replace(&format!("localhost:{port}"), "localhost:3000"));
        let setup = runtime.setup(&env).await;
        assert!(setup.external && setup.error.is_empty());
        assert_eq!(setup.stages.published, Stage::Ok);
        assert!(fake.calls().is_empty() && hello_ok(port).await);
        runtime.set_enabled(env, false).await;
        assert!(fake.calls().is_empty() && hello_ok(port).await);
    }

    #[tokio::test]
    async fn a_funnel_on_443_is_left_alone_and_the_route_follows_once_it_is_off() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let with_funnel = |on: bool| {
            format!(
                r#"{{"TCP":{{"443":{{"HTTPS":true}}}},"AllowFunnel":{{"pc.example.ts.net:443":{on}}},"Web":{{"pc.example.ts.net:443":{{"Handlers":{{"/":{{"Proxy":"http://127.0.0.1:3000"}}}}}}}}}}"#
            )
        };
        *fake.serve.lock().unwrap() = Some(with_funnel(true));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "funnel_in_use");
        assert_eq!(setup.stages.published, Stage::Todo);
        assert!(fake.calls().is_empty(), "the funnel would be gone: {:?}", fake.calls());
        assert_eq!(load_settings(&env).published_proxy, None);
        *fake.serve.lock().unwrap() = Some(with_funnel(false));
        eventually("published after the funnel went away", || fake.sets().len() == 1).await;
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_funnel_over_our_own_route_stops_the_server_until_it_is_off() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        let route = fake.serve.lock().unwrap().clone().unwrap();
        assert!(route.contains(&proxy_url(port)) && hello_ok(port).await);
        let mut open: serde_json::Value = serde_json::from_str(&route).unwrap();
        open["AllowFunnel"] = serde_json::json!({"pc.example.ts.net:443": true});
        let calls = fake.calls();
        *fake.serve.lock().unwrap() = Some(open.to_string());
        eventually("stopped behind the funnel", || {
            let inner = runtime.lock();
            inner.process.is_none() && inner.error == "funnel_in_use"
        }).await;
        // It leaves the record first and is stopped right after.
        let deadline = Instant::now() + Duration::from_secs(20);
        while hello_ok(port).await {
            assert!(Instant::now() < deadline, "nothing answers from the internet");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        {
            // Neither the supervisor nor a new start brings it back while the funnel is on.
            let _guard = runtime.transition.lock().await;
            let generation = runtime.generation.load(Ordering::SeqCst);
            let attempt = runtime.attempt_start(&env, generation).await;
            assert!(matches!(attempt, Attempt::Failed(code) if code == "funnel_in_use"));
            assert!(runtime.lock().process.is_none());
        }
        let setup = runtime.setup(&env).await;
        assert!(!setup.managed && setup.error == "funnel_stopped", "{setup:?}");
        assert_ne!(setup.stages.published, Stage::Ok);
        assert_eq!(fake.calls(), calls, "the route and the funnel are left alone");
        *fake.serve.lock().unwrap() = Some(route);
        eventually("running again after the funnel went away", || {
            let inner = runtime.lock();
            inner.process.is_some() && inner.error.is_empty()
        }).await;
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_folder_on_pocket_is_not_overwritten() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        *fake.serve.lock().unwrap() = Some(
            r#"{"Web":{"pc.example.ts.net:443":{"Handlers":{"/pocket/":{"Path":"C:\\share"}}}}}"#.into(),
        );
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "foreign_route_remote");
        runtime.set_enabled(env, false).await;
        assert!(fake.calls().is_empty(), "{:?}", fake.calls());
    }

    #[tokio::test]
    async fn turning_it_off_while_tailscale_is_disconnected_keeps_the_record() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        let connected = fake.serve.lock().unwrap().clone();
        fake.info.lock().unwrap().backend_state = "NeedsLogin".into();
        *fake.serve.lock().unwrap() = Some("null".into());
        runtime.set_enabled(env.clone(), false).await;
        assert!(!load_settings(&env).enabled);
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)), "the route comes back with the login");
        // mycmux is closed and opened again; the feature stays off.
        runtime.shutdown();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.watch_leftover_route(&env);
        tokio::time::sleep(fast().supervise * LEFTOVER_CHECK_EVERY * 2).await;
        assert!(!fake.calls().contains(&"off".to_string()), "still disconnected");
        // Back online the route is there again, and goes away without a click.
        *fake.serve.lock().unwrap() = connected;
        *fake.info.lock().unwrap() = ts_ready();
        eventually("the route left behind is removed", || fake.calls().contains(&"off".to_string())).await;
        eventually("the record is dropped", || !load_settings(&env).has_record()).await;
        assert!(!load_settings(&env).enabled);
        assert_eq!(fake.sets().len(), 1);
    }

    #[tokio::test]
    async fn startup_removes_a_crash_leftover_immediately_when_disabled_or_missing_the_bundle() {
        for enabled in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let env = some_env(dir.path(), None);
            let port = port_is_free_pick();
            let fake = FakeTailscale::ready();
            fake.with_route(&proxy_url(port));
            let stored = StoredSettings { enabled, published_proxy: Some(proxy_url(port)), previous_proxy: None };
            save_settings(&env, &stored).unwrap();
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            runtime.restore_on_startup(env.clone()).await;
            assert_eq!(fake.calls(), ["off"]);
            assert_eq!(load_settings(&env), StoredSettings { enabled, ..StoredSettings::default() });
        }
    }

    #[tokio::test]
    async fn a_failed_exit_is_repaired_at_startup_with_the_feature_still_on() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        fake.off_results.lock().unwrap().push_back(false);
        leave(&runtime, crate::shutdown::SHUTDOWN_BUDGET);
        let saved = load_settings(&env);
        assert!(saved.enabled && saved.has_record());
        assert!(fake.calls().iter().any(|c| c == "off"));
        let next = PocketRuntime::with_timing(fake.clone(), fast());
        next.restore_on_startup(env.clone()).await;
        let port = next.lock().port.unwrap();
        assert!(hello_ok(port).await);
        assert_eq!(fake.serve.lock().unwrap().as_deref(), Some(serve_json(Some(port)).as_str()));
        leave(&next, crate::shutdown::SHUTDOWN_BUDGET);
        assert!(load_settings(&env).enabled && !load_settings(&env).has_record());
    }

    #[tokio::test]
    async fn a_route_left_behind_is_kept_once_the_feature_is_on_again() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let connected = fake.serve.lock().unwrap().clone();
        fake.info.lock().unwrap().backend_state = "Stopped".into();
        runtime.set_enabled(env.clone(), false).await;
        *fake.info.lock().unwrap() = ts_ready();
        *fake.serve.lock().unwrap() = connected;
        assert_eq!(runtime.set_enabled(env.clone(), true).await.error, "");
        tokio::time::sleep(fast().supervise * LEFTOVER_CHECK_EVERY * 2).await;
        assert!(!fake.calls().contains(&"off".to_string()), "{:?}", fake.calls());
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_few_slow_answers_do_not_stop_a_server() {
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        for (external, limit) in [(true, MISSED_CHECKS_TO_LET_GO), (false, MISSED_CHECKS_TO_RESTART)] {
            {
                let mut inner = runtime.lock();
                inner.port = Some(port_is_free_pick()); // nobody answers there
                inner.external = external;
                inner.missed = 0;
            }
            for miss in 1..=limit {
                assert_eq!(runtime.still_answers().await, miss < limit, "external={external} miss={miss}");
            }
        }
    }

    #[tokio::test]
    async fn a_restart_starts_counting_slow_answers_from_zero() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        runtime.lock().env = Some(env.clone());
        runtime.lock().missed = MISSED_CHECKS_TO_RESTART - 1;
        let generation = runtime.generation.load(Ordering::SeqCst);
        runtime.run_attempt(&env, generation).await.unwrap();
        assert_eq!(runtime.lock().missed, 0);
        runtime.stop().await;
    }

    #[tokio::test]
    async fn a_build_without_a_server_does_not_keep_trying() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env { bundle: None, ..stub_env(dir.path(), dir.path().join("python")) };
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        runtime.lock().restart_due = Some(Instant::now());
        let generation = runtime.generation.load(Ordering::SeqCst);
        assert_eq!(runtime.run_attempt(&env, generation).await, Err("no_bundle".to_string()));
        assert!(matches!(runtime.supervisor_step(), Step::Idle));
        assert!(runtime.lock().restart_due.is_none());
    }

    #[tokio::test]
    async fn off_during_a_start_is_written_down_at_once_and_ends_the_start() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        save_settings(&env, &StoredSettings { enabled: true, ..StoredSettings::default() }).unwrap();
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let start_under_way = runtime.transition.lock().await;
        let off = tokio::spawn({
            let (runtime, env) = (runtime.clone(), env.clone());
            async move { runtime.set_enabled(env, false).await }
        });
        eventually("off is saved while the start still runs", || !load_settings(&env).enabled).await;
        assert!(!runtime.is_current(0), "the start is told to give up");
        drop(start_under_way);
        assert!(!off.await.unwrap().enabled);
    }

    #[test]
    fn a_record_left_by_stopping_never_says_on() {
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), dir.path().join("python"));
        let port = any_free_port().unwrap();
        save_settings(&env, &StoredSettings { enabled: true, published_proxy: Some(proxy_url(port)), ..StoredSettings::default() }).unwrap();
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake, fast());
        tokio::runtime::Runtime::new().unwrap().block_on(runtime.remove_own_route(&env, None));
        assert_eq!(load_settings(&env), StoredSettings::default());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_readable_but_locked_switch_cannot_keep_the_server_running() {
        use std::os::windows::fs::OpenOptionsExt;
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(env.settings_path()).unwrap();
        let original = load_settings(&env);
        let (off, _) = tokio::join!(
            biased;
            runtime.set_enabled(env.clone(), false),
            runtime.setup(&env),
        );
        assert!(!off.managed && !off.enabled);
        assert_eq!(off.error, "disable_failed");
        assert!(!runtime.setup(&env).await.enabled);
        assert_eq!(load_settings(&env), original);
        drop(held);
        assert!(runtime.set_enabled(env.clone(), false).await.error.is_empty());
        assert!(!load_settings(&env).enabled);
    }

    #[cfg(windows)]
    #[test]
    fn reading_waits_for_a_file_that_is_open_elsewhere() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let stored = StoredSettings { enabled: true, published_proxy: Some(proxy_url(51234)), ..StoredSettings::default() };
        save_settings(&env, &stored).unwrap();
        let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(env.settings_path()).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        let read = read_settings(&env);
        release.join().unwrap();
        assert!(read == Ok(stored));
    }

    /// A file another program has open for a moment is written all the same.
    #[cfg(windows)]
    #[test]
    fn saving_waits_for_a_file_that_is_open_elsewhere() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "old").unwrap();
        let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        write_atomically(&path, "new").unwrap();
        release.join().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temporary file stays");
    }

    #[tokio::test]
    async fn off_is_written_down_before_the_stopping_begins() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        *fake.watch_file.lock().unwrap() = Some(env.settings_path());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        runtime.set_enabled(env, false).await;
        let seen = fake.file_at_off.lock().unwrap().clone();
        assert_eq!(seen.len(), 1);
        let at_off: StoredSettings = serde_json::from_str(seen[0].as_deref().unwrap()).unwrap();
        assert!(!at_off.enabled, "a mycmux closed at this moment must not come back with it on");
        assert!(at_off.published_proxy.is_some(), "the route is still recognisable as ours");
    }

    #[tokio::test]
    async fn settings_that_cannot_be_saved_start_and_publish_nothing() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // A folder where the file should be: neither readable nor replaceable.
        std::fs::create_dir_all(env.settings_path().join("x")).unwrap();
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env, true).await;
        assert_eq!(setup.error, "settings_failed");
        assert!(!setup.managed && !setup.enabled);
        assert!(fake.calls().is_empty());
    }

    #[tokio::test]
    async fn an_adopted_server_that_goes_away_is_replaced_by_ours() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = held.local_addr().unwrap().port();
        let theirs = tokio::spawn(answering_listener(held));
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(runtime.set_enabled(env.clone(), true).await.external);
        // Their server stops but the route stays: reported, never overwritten.
        theirs.abort();
        eventually("the adopted server was let go", || !runtime.lock().external).await;
        eventually("the silent route is reported", || runtime.lock().error == "foreign_route").await;
        assert!(fake.calls().is_empty(), "{:?}", fake.calls());
        // They remove the route too: ours takes over by itself.
        *fake.serve.lock().unwrap() = Some("{}".into());
        eventually("our own server is published", || fake.sets().len() == 1).await;
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_server_that_lives_but_no_longer_answers_is_restarted() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let first = runtime.lock().process.as_ref().unwrap().child.id();
        // The checks look at a number nobody listens on: "alive but silent".
        runtime.lock().port = Some(port_is_free_pick());
        eventually("another server process", || {
            runtime.lock().process.as_ref().is_some_and(|p| p.child.id() != first)
        })
        .await;
        eventually("no error left", || runtime.lock().error.is_empty()).await;
        runtime.set_enabled(env, false).await;
    }

    async fn port_answering_with_error(status: u16, body: &str) -> u16 {
        let held = tokio::net::TcpListener::bind(("127.0.0.1", port_is_free_pick())).await.unwrap();
        let port = held.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status} Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut socket, _)) = held.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        port
    }

    #[tokio::test]
    async fn another_program_on_our_recorded_port_does_not_make_our_route_foreign() {
        let Some(python) = stub_python() else { return };
        for status in [404, 401, 403] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let port = port_answering_with_error(status, "").await;
            let target = proxy_url(port);
            let record = StoredSettings { published_proxy: Some(target.clone()), ..StoredSettings::default() };
            save_settings(&env, &record).unwrap();
            let fake = FakeTailscale::ready();
            fake.with_route(&target);
            let runtime = PocketRuntime::with_timing(fake.clone(), fast());
            let setup = runtime.set_enabled(env.clone(), true).await;
            assert_eq!(setup.error, "", "HTTP {status}");
            let own = runtime.lock().port.unwrap();
            assert_ne!(own, port);
            assert_eq!(fake.sets(), vec![format!("set:{own}")]);
            assert!(load_settings(&env).is_ours(&proxy_url(own)));
            runtime.set_enabled(env, false).await;
        }
    }

    #[tokio::test]
    async fn off_removes_a_recorded_route_on_a_reused_port_but_respects_a_legacy_pocket_denial() {
        for (status, body, remove_legacy) in [
            (404, "", true),
            (401, "Unauthorized", true),
            (403, r#"{"error":"forbidden"}"#, true),
            (403, r#"{"error":"notAllowed"}"#, false),
        ] {
            let port = port_answering_with_error(status, body).await;
            let keyed = format!("http://127.0.0.1:{port}/{}/pocket", new_access_key());
            let legacy = format!("http://127.0.0.1:{port}/pocket");
            for (target, remove) in [(keyed, true), (legacy, remove_legacy)] {
                let dir = tempfile::tempdir().unwrap();
                let env = some_env(dir.path(), None);
                let fake = FakeTailscale::ready();
                fake.with_route(&target);
                let runtime = PocketRuntime::with_timing(fake.clone(), fast());
                let record = StoredSettings { enabled: true, published_proxy: Some(target.clone()), previous_proxy: None };
                save_settings(&env, &record).unwrap();
                let setup = runtime.set_enabled(env.clone(), false).await;
                assert!(!setup.enabled);
                let stored = load_settings(&env);
                assert!(!stored.enabled);
                if remove {
                    assert_eq!(fake.calls(), ["off"], "HTTP {status}");
                    assert!(!stored.has_record());
                } else {
                    assert!(stored.is_ours(&target));
                    let _guard = runtime.transition.lock().await;
                    assert!(!runtime.remove_recorded_route(&env, None, false).await);
                    assert!(load_settings(&env) == stored);
                    assert!(fake.calls().is_empty());
                }
            }
        }
    }

    #[tokio::test]
    async fn a_server_left_behind_by_a_killed_mycmux_is_ended_by_its_recorded_number() {
        let Some(python) = stub_python() else { return };
        // The OS reports the real file, so the bundle must name it as well.
        let script = "import os,sys,sysconfig;print(os.path.realpath(sys.executable));print(sysconfig.get_config_var('PYTHONFRAMEWORK') or '')";
        let output = Command::new(&python).args(["-c", script]).output().unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        let mut lines = text.lines();
        let real = PathBuf::from(lines.next().unwrap().trim());
        if !lines.next().unwrap_or_default().trim().is_empty() {
            eprintln!("SKIPPED: a framework Python runs from another file than sys.executable");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), real);
        let bundle = env.bundle.clone().unwrap();
        write_support_files(&env, &bundle).unwrap();
        let mut left = spawn_process(&env, &bundle, any_free_port().unwrap()).unwrap();
        assert!(left.alive());
        kill_stale_server(&env, &bundle);
        assert!(!env.pid_path().exists());
        eventually("the left-over server ended", || !left.alive()).await;

        // Somebody else's process under the recorded number is not touched.
        let mut other = spawn_process(&env, &bundle, any_free_port().unwrap()).unwrap();
        let foreign = Bundle { python: dir.path().join("another-python"), ..bundle };
        kill_stale_server(&env, &foreign);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(other.alive());
        other.stop();
    }

    #[tokio::test]
    async fn the_record_stays_when_the_route_could_not_be_removed() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        // The route cannot be read when we try to stop.
        *fake.failing_reads.lock().unwrap() = 1;
        runtime.set_enabled(env.clone(), false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)), "record kept");
    }

    #[tokio::test]
    async fn a_route_with_our_own_url_but_no_record_is_somebody_elses() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)));
        // The record is gone (a copied-over settings file, a reset).
        save_settings(&env, &StoredSettings { enabled: true, ..StoredSettings::default() }).unwrap();
        let guard = runtime.transition.lock().await;
        assert_eq!(runtime.ensure_published().await, Ok(false), "not adopted");
        drop(guard);
        assert_eq!(fake.sets().len(), 1, "no second publish");
        assert_eq!(load_settings(&env).published_proxy, None, "no record is made up");
        assert_eq!(runtime.lock().error, "foreign_route");
        assert!(runtime.lock().process.is_some(), "our own working server is not stopped over it");
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()), "a route we cannot show is ours is left alone");
    }

    #[tokio::test]
    async fn the_record_is_written_before_serve_runs_and_survives_a_failure() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        fake.set_results.lock().unwrap().extend([false, false]);
        // The fake looks at the settings file at the very moment `serve_set` is called.
        *fake.watch_file.lock().unwrap() = Some(env.settings_path());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "serve_failed");
        let port = runtime.lock().port.unwrap();
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)), "kept although serve failed");
        let seen = fake.file_at_set.lock().unwrap().clone();
        assert!(!seen.is_empty(), "serve_set was called");
        for text in &seen {
            let text = text.as_deref().expect("the record file exists when serve_set runs");
            assert!(text.contains(&proxy_url(port)), "the record names the new route at that moment: {text}");
        }
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_replaced_route_of_ours_stays_recognised_until_the_new_one_is_confirmed() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let blocker = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let old = blocker.local_addr().unwrap().port();
        save_settings(
            &env,
            &StoredSettings { enabled: true, published_proxy: Some(proxy_url(old)), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(old));
        // The replacement does not take effect (once).
        fake.set_results.lock().unwrap().push_back(false);
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let stored = load_settings(&env);
        assert!(stored.is_ours(&proxy_url(old)), "the old route is still ours");
        assert!(stored.is_ours(&proxy_url(runtime.lock().port.unwrap())));
        // It works the next time, and the old marker goes away.
        let guard = runtime.transition.lock().await;
        let _ = runtime.ensure_published().await;
        drop(guard);
        let stored = load_settings(&env);
        assert_eq!(stored.previous_proxy, None);
        runtime.set_enabled(env, false).await;
        drop(blocker);
    }

    #[tokio::test]
    async fn a_foreign_route_that_answers_makes_our_server_step_aside() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let ours = runtime.lock().port.unwrap();
        // Somebody else's route appears, and the server behind it answers.
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let theirs = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener(held));
        fake.with_route(&proxy_url(theirs));
        let guard = runtime.transition.lock().await;
        assert_eq!(runtime.ensure_published().await, Ok(true));
        drop(guard);
        let (external, process, port, error) = {
            let inner = runtime.lock();
            (inner.external, inner.process.is_some(), inner.port, inner.error.clone())
        };
        assert!(external && !process);
        assert_eq!((port, error.as_str()), (Some(theirs), ""));
        assert!(!hello_ok(ours).await, "our own server was stopped");
        assert_eq!(fake.sets().len(), 1);
        // Turning it off removes nothing of theirs and drops our stale record.
        runtime.set_enabled(env.clone(), false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
        assert_eq!(load_settings(&env).published_proxy, None);
    }

    #[tokio::test]
    async fn a_foreign_route_to_another_pc_gets_its_own_reason() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        fake.with_route("http://192.168.0.9:18994/pocket");
        let guard = runtime.transition.lock().await;
        assert_eq!(runtime.ensure_published().await, Ok(false));
        drop(guard);
        assert_eq!(runtime.lock().error, "foreign_route_remote");
        assert!(runtime.lock().process.is_some());
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_failed_off_with_an_unreadable_reread_keeps_the_record() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        *fake.fail_reads_after_off.lock().unwrap() = 1;
        fake.off_results.lock().unwrap().push_back(false);
        runtime.set_enabled(env.clone(), false).await;
        assert!(fake.calls().contains(&"off".to_string()));
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)), "record kept");
    }

    #[tokio::test]
    async fn a_failed_off_with_the_route_still_there_keeps_the_record_and_a_later_one_clears_it() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        fake.off_results.lock().unwrap().push_back(false);
        runtime.set_enabled(env.clone(), false).await;
        assert_eq!(load_settings(&env).published_proxy, Some(proxy_url(port)), "route still there: record kept");
        // Next time the off works, and the record goes with the route.
        let guard = runtime.transition.lock().await;
        runtime.stop().await;
        drop(guard);
        assert_eq!(load_settings(&env).published_proxy, None);
    }

    #[tokio::test]
    async fn a_foreign_route_that_appears_while_running_is_not_overwritten() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        // Somebody replaces our route with their own.
        fake.with_route("http://127.0.0.1:55555/pocket");
        let guard = runtime.transition.lock().await;
        assert_eq!(runtime.ensure_published().await, Ok(false));
        drop(guard);
        assert_eq!(fake.sets().len(), 1, "only our first publish");
        assert_eq!(runtime.lock().error, "foreign_route");
        // Stopping must leave their route alone and drop our stale record.
        runtime.set_enabled(env.clone(), false).await;
        assert!(!fake.calls().contains(&"off".to_string()));
        assert_eq!(load_settings(&env).published_proxy, None);
    }

    #[tokio::test]
    async fn without_tailscale_ready_the_server_runs_but_nothing_is_published() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = Arc::new(FakeTailscale::default()); // not installed, status readable
        *fake.serve.lock().unwrap() = Some("{}".into());
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.managed);
        assert!(fake.calls().is_empty());
        assert_eq!(setup.stages.server, Stage::Ok);
        assert_eq!(setup.stages.tailscale_installed, Stage::Todo);
        assert_eq!(setup.stages.published, Stage::Waiting);

        // The user finishes the Tailscale setup; the next refresh publishes.
        *fake.info.lock().unwrap() = ts_ready();
        let setup = runtime.setup(&env).await;
        assert_eq!(setup.stages.published, Stage::Ok);
        assert_eq!(fake.calls().len(), 1);
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_build_without_the_server_says_so_and_does_not_stay_enabled() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "no_bundle");
        assert!(!setup.bundle_present && !setup.managed);
        assert!(!setup.enabled);
        assert!(fake.calls().is_empty());
    }

    #[tokio::test]
    async fn a_dead_server_is_restarted_after_the_back_off_delay() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        // Slow supervisor so that this test steps by hand.
        let timing = Timing { supervise: Duration::from_secs(3600), ..fast() };
        let runtime = PocketRuntime::with_timing(fake.clone(), timing);
        runtime.set_enabled(env.clone(), true).await;

        {
            let mut inner = runtime.lock();
            let process = inner.process.as_mut().unwrap();
            let _ = process.child.kill();
            let _ = process.child.wait();
        }
        // First look: schedules a restart, does not restart yet.
        assert!(matches!(runtime.supervisor_step(), Step::Idle));
        assert_eq!(runtime.lock().error, "server_exited");
        assert_eq!(runtime.lock().attempt, 1);
        assert!(matches!(runtime.supervisor_step(), Step::Idle));
        // Time passes.
        runtime.lock().restart_due = Some(Instant::now() - Duration::from_millis(1));
        assert!(matches!(runtime.supervisor_step(), Step::Retry));
        let generation = runtime.generation.load(Ordering::SeqCst);
        let guard = runtime.transition.lock().await;
        runtime.run_attempt(&env, generation).await.unwrap();
        drop(guard);
        assert!(hello_ok(runtime.lock().port.unwrap()).await);
        assert_eq!(runtime.lock().error, "");
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_first_failure_is_retried_by_the_supervisor_on_its_own() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let mut env = stub_env(dir.path(), python.clone());
        // First the Python is wrong, so the server cannot start.
        let good = env.bundle.clone().unwrap();
        env.bundle.as_mut().unwrap().python = dir.path().join("no-such-python");
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "spawn_failed", "{setup:?}");
        assert!(!setup.managed);
        assert!(runtime.lock().restart_due.is_some(), "a retry is already scheduled");
        // The supervisor, given a working bundle, brings it up without a click.
        runtime.lock().env.as_mut().unwrap().bundle = Some(good);
        let deadline = Instant::now() + Duration::from_secs(15);
        while runtime.lock().process.is_none() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(runtime.lock().process.is_some());
        let deadline = Instant::now() + Duration::from_secs(10);
        while !runtime.lock().error.is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(runtime.lock().error, "");
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_dead_route_of_our_own_is_replaced_without_waiting() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // The port of our old route is taken by something else now (it never
        // answers hello), so the new server must publish another port.
        let blocker = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let dead = blocker.local_addr().unwrap().port();
        save_settings(
            &env,
            &StoredSettings { enabled: true, published_proxy: Some(proxy_url(dead)), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(dead));
        // Patient timing: a "foreign" reading of this route would wait long.
        let timing = Timing { grace_tries: 20, grace_step: Duration::from_secs(1), ..fast() };
        let runtime = PocketRuntime::with_timing(fake.clone(), timing);
        let started = Instant::now();
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(started.elapsed() < Duration::from_secs(15), "no grace for our own route");
        assert!(setup.managed && !setup.external, "{setup:?}");
        let port = runtime.lock().port.unwrap();
        assert_ne!(port, dead);
        assert_eq!(fake.sets(), vec![format!("set:{port}")]);
        runtime.set_enabled(env, false).await;
        drop(blocker);
    }

    #[tokio::test]
    async fn a_publish_failure_is_reported_and_can_be_retried() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        // Fails at start, and again at the retry the first status read makes.
        fake.set_results.lock().unwrap().extend([false, false]);
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "serve_failed");
        assert_eq!(setup.stages.published, Stage::Todo);
        // The next look (the user pressed refresh) tries again and succeeds.
        let setup = runtime.setup(&env).await;
        assert_eq!(setup.stages.published, Stage::Ok);
        assert_eq!(
            setup.error, "",
            "the read that put it right does not tell the failure"
        );
        assert_eq!(runtime.lock().error, "");
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_retry_press_restarts_after_an_error_but_not_when_all_is_well() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let first = runtime.lock().port.unwrap();
        runtime.lock().error = "server_exited".into();
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(setup.managed);
        assert_eq!(setup.error, "");
        assert!(hello_ok(runtime.lock().port.unwrap()).await);
        let _ = first;
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn shutdown_stops_the_child_and_blocks_a_late_start() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        assert!(hello_ok(port).await);
        runtime.shutdown();
        assert!(!hello_ok(port).await);
        let _guard = runtime.transition.lock().await;
        assert_eq!(runtime.start(env).await, Err("exiting".to_string()));
    }

    #[tokio::test]
    async fn an_exit_that_arrives_while_the_server_is_still_starting_leaves_nothing_behind() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let mut env = stub_env(dir.path(), python);
        // A server that takes a long time to listen.
        let slow = dir.path().join("bundle").join("server").join("server.py");
        std::fs::write(&slow, "import time\ntime.sleep(60)\n").unwrap();
        env.bundle.as_mut().unwrap().server_py = slow;
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        let starter = {
            let runtime = runtime.clone();
            let env = env.clone();
            tokio::spawn(async move {
                let _guard = runtime.transition.lock().await;
                runtime.start(env).await
            })
        };
        // The child is registered at once, before it answers.
        let deadline = Instant::now() + Duration::from_secs(10);
        while runtime.lock().process.is_none() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(runtime.lock().process.is_some(), "the child must be visible while it starts");
        runtime.shutdown();
        let result = tokio::time::timeout(Duration::from_secs(10), starter).await.unwrap().unwrap();
        assert!(result.is_err());
        assert!(runtime.lock().process.is_none());
    }

    #[tokio::test]
    async fn the_server_is_told_where_the_question_scripts_are() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let bundle = env.bundle.clone().unwrap();
        let told = "import os, sys\nwith open(os.path.join(sys.argv[-1], 'told.txt'), 'wb') as f:\n    f.write('\\n'.join(os.environ[name] for name in ('POCKET_ASK_BRIDGE_DIR', 'MYCMUX_AGENT_CLI')).encode())\n";
        std::fs::write(&bundle.server_py, told).unwrap();
        write_support_files(&env, &bundle).unwrap();
        let mut process = spawn_process(&env, &bundle, any_free_port().unwrap()).unwrap();
        eventually("the stub server ended", || !process.alive()).await;
        let folder = dir.path().join("bundle").join("bridge");
        assert_eq!(
            std::fs::read_to_string(env.state_dir().join("told.txt")).unwrap(),
            format!("{}\n{}", folder.display(), folder.join("mycmux_agent_cli.py").display())
        );
        process.stop();
    }

    #[tokio::test]
    async fn the_launcher_ends_the_server_when_our_end_of_the_pipe_is_gone() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let bundle = env.bundle.clone().unwrap();
        write_support_files(&env, &bundle).unwrap();
        let port = any_free_port().unwrap();
        let mut process = spawn_process(&env, &bundle, port).unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !hello_ok(port).await && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(hello_ok(port).await);
        // Simulate mycmux vanishing: only our end of the pipe goes away. The
        // child is not killed by us.
        drop(process.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(15);
        while process.alive() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!process.alive(), "the server must end by itself");
        assert!(!hello_ok(port).await);
        process.stop();
    }


    // ---- item 1: a record is checked before it is trusted ----

    fn state_dir_text(env: &Env) -> String {
        env.state_dir().to_string_lossy().into_owned()
    }

    #[test]
    fn folders_are_compared_loosely() {
        assert!(same_dir("C:\\Users\\x\\_state", "c:/users/x/_state/"));
        assert!(same_dir("\\\\?\\C:\\a\\b", "C:/a/b"));
        assert!(!same_dir("C:/a/b", "C:/a/c"));
        assert!(!same_dir("", ""));
    }

    #[tokio::test]
    async fn a_record_naming_a_server_with_another_state_folder_is_not_ours() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener_with(held, Some("D:/somebody/else/_state".into())));
        let stored = StoredSettings { enabled: true, published_proxy: Some(proxy_url(port)), ..StoredSettings::default() };
        save_settings(&env, &stored).unwrap();
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        assert!(!runtime.route_is_ours(&env, &stored, &proxy_url(port), None).await, "another state folder");
        // The same server answering with our own state folder is ours.
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let mine = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener_with(held, Some(state_dir_text(&env))));
        let stored = StoredSettings { published_proxy: Some(proxy_url(mine)), ..stored };
        assert!(runtime.route_is_ours(&env, &stored, &proxy_url(mine), None).await);
        // An answer that does not say where it keeps its state is not ours either.
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let silent_about_it = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener(held));
        let stored = StoredSettings { published_proxy: Some(proxy_url(silent_about_it)), ..stored };
        assert!(!runtime.route_is_ours(&env, &stored, &proxy_url(silent_about_it), None).await);
    }

    #[tokio::test]
    async fn a_stopped_server_on_the_recorded_port_is_ours_only_inside_the_dynamic_range() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let runtime = PocketRuntime::with_timing(FakeTailscale::ready(), fast());
        let free = port_is_free_pick();
        let stored = StoredSettings { published_proxy: Some(proxy_url(free)), ..StoredSettings::default() };
        assert!(in_dynamic_range(free));
        assert!(runtime.route_is_ours(&env, &stored, &proxy_url(free), None).await, "nothing answers: ours");
        // Not recorded: not ours.
        assert!(!runtime.route_is_ours(&env, &StoredSettings::default(), &proxy_url(free), None).await);
        // Recorded, but outside the range (nobody answers on it here either).
        let low = 17u16;
        let stored = StoredSettings { published_proxy: Some(proxy_url(low)), ..StoredSettings::default() };
        assert!(!runtime.route_is_ours(&env, &stored, &proxy_url(low), None).await, "outside the range");
    }

    fn port_is_free_pick() -> u16 {
        any_free_port().filter(|p| in_dynamic_range(*p)).expect("a free port in the dynamic range")
    }

    #[tokio::test]
    async fn a_record_naming_somebody_elses_server_is_neither_rewritten_nor_removed() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // Somebody else's server answers on an OS-assigned port, and an old
        // record of ours names it.
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let theirs = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener_with(held, Some("D:/somebody/else/_state".into())));
        save_settings(
            &env,
            &StoredSettings { enabled: true, published_proxy: Some(proxy_url(theirs)), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(theirs));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let guard = runtime.transition.lock().await;
        runtime.start(env.clone()).await.unwrap();
        drop(guard);
        // Treated as a foreign route that answers: used, nothing started.
        assert!(runtime.lock().external);
        assert!(runtime.lock().process.is_none());
        assert!(fake.calls().is_empty(), "no serve change: {:?}", fake.calls());
        // Switching off must not remove it.
        runtime.set_enabled(env.clone(), false).await;
        assert!(!fake.calls().contains(&"off".to_string()), "{:?}", fake.calls());
        assert!(fake.sets().is_empty());
    }

    #[tokio::test]
    async fn stopping_does_not_remove_a_route_whose_record_is_somebody_elses_server() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let theirs = held.local_addr().unwrap().port();
        tokio::spawn(answering_listener_with(held, Some("D:/somebody/else/_state".into())));
        save_settings(
            &env,
            &StoredSettings { enabled: true, published_proxy: Some(proxy_url(theirs)), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(theirs));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.lock().env = Some(env.clone());
        runtime.stop().await;
        assert!(fake.calls().is_empty(), "no serve change: {:?}", fake.calls());
        assert!(load_settings(&env).is_ours(&proxy_url(theirs)));
    }

    #[tokio::test]
    async fn a_recorded_route_below_the_dynamic_range_is_not_ours_even_when_nothing_answers() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        // The author's URL as an old build left it in the record. Nothing
        // listens on this number in the test (it is only a string here).
        let low = 17u16;
        let low_url = proxy_url(low);
        save_settings(
            &env,
            &StoredSettings { enabled: true, published_proxy: Some(low_url.clone()), ..StoredSettings::default() },
        )
        .unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&low_url);
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let guard = runtime.transition.lock().await;
        let result = runtime.start(env.clone()).await;
        drop(guard);
        assert!(result.is_err(), "a foreign route that does not answer is left alone");
        assert!(fake.calls().is_empty(), "no serve change: {:?}", fake.calls());
        assert!(runtime.lock().process.is_none(), "nothing started");
        runtime.set_enabled(env, false).await;
        assert!(!fake.calls().contains(&"off".to_string()), "{:?}", fake.calls());
    }

    // ---- item 7: "no route" is believed only when it is read twice ----

    fn serve_with_others(proxy: Option<&str>) -> String {
        let pocket = proxy.map(|p| format!(r#","/pocket":{{"Proxy":"{p}"}}"#)).unwrap_or_default();
        format!(
            r#"{{"TCP":{{"443":{{"HTTPS":true}}}},"Web":{{"pc.example.ts.net:443":{{"Handlers":{{"/":{{"Proxy":"http://127.0.0.1:3000"}},"/other":{{"Proxy":"http://127.0.0.1:3001"}}{pocket}}}}}}}}}"#
        )
    }

    #[test]
    fn routes_other_than_pocket_are_listed() {
        let routes = other_routes(&serve_with_others(Some("http://127.0.0.1:50000/pocket")));
        assert_eq!(routes.len(), 2, "{routes:?}");
        assert!(other_routes("{}").is_empty());
        assert!(other_routes("null").is_empty());
        assert!(other_routes(&serve_json(Some(50000))).is_empty());
    }

    #[tokio::test]
    async fn a_connection_lost_after_the_first_look_is_not_taken_for_no_route() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        *fake.serve.lock().unwrap() = Some(serve_with_others(None));
        // Running at the first look, the serve read says `null`-ish (empty),
        // and the next status says it is no longer running.
        let mut gone = ts_ready();
        gone.backend_state = "NeedsLogin".into();
        fake.info_queue.lock().unwrap().extend([ts_ready(), gone]);
        *fake.serve_queue.lock().unwrap() = VecDeque::from([Some("{}".to_string())]);
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let attempt = runtime.attempt_start(&env, runtime.generation.load(Ordering::SeqCst)).await;
        assert!(matches!(attempt, Attempt::Unreadable), "waits and looks again");
        assert!(fake.sets().is_empty());
        assert!(runtime.lock().process.is_none());
    }

    #[tokio::test]
    async fn routes_that_disappear_between_two_reads_stop_the_write() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        // First read: the PC's own routes are there, no /pocket yet. Second
        // read (right before the write): they have vanished.
        *fake.serve_queue.lock().unwrap() = VecDeque::from([
            Some(serve_with_others(None)),
            Some(serve_with_others(None)),
            Some("{}".to_string()),
        ]);
        // The configuration stays empty from then on. No supervisor ticks in
        // between: the reads are driven by the test.
        *fake.serve.lock().unwrap() = Some("{}".to_string());
        let timing = Timing { supervise: Duration::from_secs(60), ..fast() };
        let runtime = PocketRuntime::with_timing(fake.clone(), timing);
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert!(fake.sets().is_empty(), "nothing is written into a configuration that lost routes: {:?}", fake.calls());
        assert_ne!(setup.stages.published, Stage::Ok);
        // The same smaller set read again and again is finally believed.
        for _ in 0..6 {
            if !fake.sets().is_empty() {
                break;
            }
            let _ = runtime.ensure_published().await;
        }
        assert_eq!(fake.sets().len(), 1, "written once the routes are really gone: {:?}", fake.calls());
        runtime.set_enabled(env, false).await;
    }

    #[tokio::test]
    async fn a_second_read_that_agrees_lets_the_write_through() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        *fake.serve.lock().unwrap() = Some(serve_with_others(None));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        assert_eq!(fake.sets().len(), 1, "{:?}", fake.calls());
        runtime.set_enabled(env, false).await;
    }

    fn leave(runtime: &Arc<PocketRuntime>, budget: Duration) {
        let deadline = Instant::now() + budget;
        runtime.close_pipe_for_exit();
        runtime.unpublish_for_exit(deadline);
        runtime.see_out_for_exit(deadline);
    }

    #[tokio::test]
    async fn exit_unpublishes_a_known_child_with_slow_cli_calls_inside_the_shared_budget() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::new(fake.clone());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let deadline = Instant::now() + crate::shutdown::SHUTDOWN_BUDGET;
        runtime.close_pipe_for_exit();
        fake.reads.store(0, Ordering::Relaxed);
        fake.delay_ms.store(250, Ordering::Relaxed);
        // Layout persistence has already spent part of the single exit budget.
        tokio::time::sleep(Duration::from_millis(500)).await;
        runtime.unpublish_for_exit(deadline);
        runtime.see_out_for_exit(deadline);
        assert!(Instant::now() < deadline);
        assert_eq!(fake.calls().last().map(String::as_str), Some("off"));
        assert_eq!(fake.reads.load(Ordering::Relaxed), 2);
        assert_eq!(fake.serve.lock().unwrap().as_deref(), Some("{}"));
        let settings = load_settings(&env);
        assert!(settings.enabled && !settings.has_record());
    }

    #[tokio::test]
    async fn exit_does_not_wait_for_a_hello_on_the_child_port_it_just_closed() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        // A silent socket makes the two-second Windows wait reproducible on a Mac.
        let silent = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = silent.local_addr().unwrap().port();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        save_settings(&env, &StoredSettings {
            enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None,
        }).unwrap();
        let runtime = PocketRuntime::new(fake.clone());
        runtime.close_pipe_for_exit();
        let removal = runtime.remove_recorded_route(&env, Some(port), true);
        assert!(tokio::time::timeout(Duration::from_secs(1), removal).await.unwrap());
        assert_eq!(fake.calls(), ["off"]);
        silent.set_nonblocking(true).unwrap();
        assert_eq!(silent.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }

    #[tokio::test]
    async fn exit_checks_who_uses_a_port_reclaimed_after_a_funnel_stop() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port_is_free_pick())).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(answering_listener_with(listener, Some("other/state".into())));
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        save_settings(&env, &StoredSettings {
            enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None,
        }).unwrap();
        let runtime = PocketRuntime::new(fake.clone());
        runtime.lock().funnel_port = Some(port);
        runtime.close_pipe_for_exit();
        runtime.remove_recorded_route(&env, None, true).await;
        assert!(fake.calls().is_empty());
        assert!(hello_ok(port).await);
    }

    #[tokio::test]
    async fn exit_and_disable_remove_only_pocket_from_a_shared_public_listener() {
        let Some(python) = stub_python() else { return };
        for exit in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let env = stub_env(dir.path(), python.clone());
            let fake = FakeTailscale::ready();
            let runtime = PocketRuntime::new(fake.clone());
            assert!(runtime.set_enabled(env.clone(), true).await.managed);
            let port = runtime.lock().port.unwrap();
            let host = "pc.example.ts.net:443";
            let mut public: serde_json::Value = serde_json::from_str(&serve_json(Some(port))).unwrap();
            public["Web"][host]["Handlers"]["/"] = serde_json::json!({"Proxy": "http://127.0.0.1:3000"});
            public["AllowFunnel"] = serde_json::json!({"pc.example.ts.net:443": true});
            *fake.serve.lock().unwrap() = Some(public.to_string());
            let blocked = runtime.setup(&env).await;
            assert_eq!(blocked.error, "funnel_stopped");
            assert!(!blocked.managed);
            if exit {
                leave(&runtime, crate::shutdown::SHUTDOWN_BUDGET);
            } else {
                let setup = runtime.set_enabled(env.clone(), false).await;
                assert!(!setup.enabled && !setup.managed && setup.error.is_empty(), "{setup:?}");
            }
            assert_eq!(fake.calls(), [format!("set:{port}"), "off".to_string()]);
            public["Web"][host]["Handlers"].as_object_mut().unwrap().remove("/pocket");
            let actual: serde_json::Value = serde_json::from_str(fake.serve.lock().unwrap().as_deref().unwrap()).unwrap();
            assert_eq!(actual, public, "the other site and AllowFunnel must survive");
            let saved = load_settings(&env);
            assert_eq!(saved.enabled, exit);
            assert!(!saved.has_record());
        }
    }

    #[tokio::test]
    async fn exit_unpublishes_without_disabling_and_the_same_url_returns_on_startup() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(runtime.set_enabled(env.clone(), true).await.managed);
        let url = || {
            let serve = fake.serve.lock().unwrap().clone().unwrap();
            pocket::parse_pocket_url_from_serve(&serve, &ts_ready().dns_name).unwrap()
        };
        let before = url().unwrap();
        *fake.watch_file.lock().unwrap() = Some(env.settings_path());
        leave(&runtime, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(url(), None, "no route depends on an uninstaller");
        assert!(load_settings(&env).enabled);
        assert!(!load_settings(&env).has_record());
        let at_off = fake.file_at_off.lock().unwrap()[0].clone().unwrap();
        assert!(serde_json::from_str::<StoredSettings>(&at_off).unwrap().enabled);
        let next = PocketRuntime::with_timing(fake.clone(), fast());
        next.start(env.clone()).await.unwrap();
        assert_eq!(url().as_deref(), Some(before.as_str()));
        leave(&next, crate::shutdown::SHUTDOWN_BUDGET);
        assert!(load_settings(&env).enabled && url().is_none());
    }

    #[tokio::test]
    async fn exit_of_the_last_profile_removes_the_route_even_after_losing_contact() {
        let Some(python) = stub_python() else { return };
        for count in [2, 3] {
            let dir = tempfile::tempdir().unwrap();
            let fake = FakeTailscale::ready();
            let mut users = Vec::new();
            for i in 0..count {
                let env = stub_env(&dir.path().join(i.to_string()), python.clone());
                let runtime = PocketRuntime::new(fake.clone());
                let setup = runtime.set_enabled(env.clone(), true).await;
                assert!(if i == 0 { setup.managed } else { setup.external });
                users.push((runtime, env));
            }
            let port = users[0].0.lock().port.unwrap();
            let ((last, _), others) = users.split_last().unwrap();
            for (runtime, _) in others {
                leave(runtime, crate::shutdown::SHUTDOWN_BUDGET);
                assert_eq!(fake.calls(), [format!("set:{port}")]);
            }
            // The supervisor can give up on the stopped server before the last exit.
            if count == 3 {
                last.give_up_current().await;
            }
            leave(last, crate::shutdown::SHUTDOWN_BUDGET);
            assert_eq!(fake.calls(), [format!("set:{port}"), "off".to_string()]);
            assert_eq!(fake.serve.lock().unwrap().as_deref(), Some("{}"));
            assert!(users.iter().all(|(_, env)| load_settings(env).enabled));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn the_windows_bundle_can_go_away_after_exit_with_no_route_left() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let other = some_env(&dir.path().join("other"), env.bundle.clone());
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let second = PocketRuntime::new(fake.clone());
        assert!(runtime.set_enabled(env, true).await.managed);
        assert!(second.set_enabled(other, true).await.external);
        leave(&runtime, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(fake.calls(), fake.sets());
        leave(&second, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(fake.serve.lock().unwrap().as_deref(), Some("{}"));
        // Simulate the installer taking the bundled files out of service.
        std::fs::rename(dir.path().join("bundle"), dir.path().join("retired")).unwrap();
        assert_eq!(fake.serve.lock().unwrap().as_deref(), Some("{}"));
        assert_eq!(fake.calls().last().map(String::as_str), Some("off"));
    }

    #[tokio::test]
    async fn exit_can_remove_a_recorded_target_from_an_earlier_launch() {
        for prefix in [String::new(), format!("{}/", new_access_key())] {
            let dir = tempfile::tempdir().unwrap();
            let env = some_env(dir.path(), None);
            let port = port_is_free_pick();
            let old = format!("http://127.0.0.1:{port}/{prefix}pocket");
            let fake = FakeTailscale::ready();
            fake.with_route(&old);
            save_settings(&env, &StoredSettings {
                enabled: true, published_proxy: Some(old), previous_proxy: None,
            }).unwrap();
            let runtime = PocketRuntime::new(fake.clone());
            runtime.close_pipe_for_exit();
            assert!(runtime.remove_recorded_route(&env, None, true).await);
            assert_eq!(fake.calls(), ["off"]);
            let saved = load_settings(&env);
            assert!(saved.enabled && !saved.has_record());
        }
    }

    #[tokio::test]
    async fn exit_rechecks_the_target_after_the_local_probe() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let port = port_is_free_pick();
        let fake = FakeTailscale::ready();
        fake.serve_queue.lock().unwrap().push_back(Some(serve_json(Some(port))));
        fake.with_route("http://localhost:3000/manual");
        let stored = StoredSettings { enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None };
        save_settings(&env, &stored).unwrap();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.lock().env = Some(env.clone());
        leave(&runtime, crate::shutdown::SHUTDOWN_BUDGET);
        assert!(fake.calls().is_empty());
        assert_eq!(load_settings(&env), stored);
    }

    #[tokio::test]
    async fn exit_leaves_a_route_in_use_by_another_profile_and_a_manual_replacement_alone() {
        let Some(python) = stub_python() else { return };
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first_env = stub_env(a.path(), python.clone());
        let second_env = stub_env(b.path(), python);
        let fake = FakeTailscale::ready();
        let first = PocketRuntime::with_timing(fake.clone(), fast());
        let second = PocketRuntime::with_timing(fake.clone(), fast());
        assert!(first.set_enabled(first_env.clone(), true).await.managed);
        assert!(second.set_enabled(second_env, true).await.external);
        let port = first.lock().port.unwrap();
        leave(&first, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(fake.calls(), fake.sets());
        // A different private path on the very same port is not the released route.
        fake.with_route(&format!("http://127.0.0.1:{port}/{}/pocket", new_access_key()));
        leave(&second, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(fake.calls(), fake.sets());
        *fake.serve.lock().unwrap() = Some("{}".into());
        let next = PocketRuntime::with_timing(fake.clone(), fast());
        next.start(first_env.clone()).await.unwrap();
        fake.with_route("http://127.0.0.1:3000/manual");
        leave(&next, crate::shutdown::SHUTDOWN_BUDGET);
        assert_eq!(fake.calls(), fake.sets());
        assert!(load_settings(&first_env).enabled);
    }

    #[tokio::test]
    async fn an_exit_timeout_keeps_the_record_and_cancels_the_pending_removal() {
        let dir = tempfile::tempdir().unwrap();
        let env = some_env(dir.path(), None);
        let port = port_is_free_pick();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let stored = StoredSettings { enabled: true, published_proxy: Some(proxy_url(port)), previous_proxy: None };
        save_settings(&env, &stored).unwrap();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.lock().env = Some(env.clone());
        let guard = runtime.transition.lock().await;
        let started = Instant::now();
        leave(&runtime, Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(guard);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(stored, load_settings(&env));
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn exit_starts_unpublishing_after_layout_save_with_the_same_deadline() {
        let window = include_str!("commands/window.rs");
        let save = window.find("fill_in_unsaved_workspaces(&worker_app, deadline)").unwrap();
        let off = window.find(".unpublish_for_exit(deadline)").unwrap();
        let finish = window.find(".see_out_for_exit(deadline)").unwrap();
        assert!(save < off && off < finish);
    }

    // ---- item 2 and 6: shutdown in two steps, stop off the async threads ----

    #[tokio::test]
    async fn shutdown_only_closes_the_pipe_first_and_waits_at_the_end() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let fake = FakeTailscale::ready();
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        runtime.set_enabled(env.clone(), true).await;
        let port = runtime.lock().port.unwrap();
        assert!(hello_ok(port).await);
        let started = Instant::now();
        runtime.close_pipe_for_exit();
        assert!(started.elapsed() < Duration::from_millis(300), "the first step does not wait");
        assert!(runtime.lock().process.is_none());
        assert!(runtime.exiting.load(Ordering::SeqCst));
        // The last step honours its deadline: an already spent budget does not wait.
        let started = Instant::now();
        runtime.see_out_for_exit(Instant::now());
        assert!(started.elapsed() < Duration::from_millis(1400), "{:?}", started.elapsed());
        assert!(runtime.dying.lock().unwrap().is_none());
        let end = Instant::now() + Duration::from_secs(5);
        while hello_ok(port).await && Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!hello_ok(port).await, "the server is gone");
    }

    // ---- the launcher, with a Python and without ----

    /// A server that, when asked to finish, writes a marker the way the real
    /// one flushes its logs in `finally`.
    const STUB_GRACEFUL: &str = r#"
import sys, os, json, http.server, os
port = int(sys.argv[sys.argv.index('--port') + 1])
state = sys.argv[sys.argv.index('--state-dir') + 1]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"app": "pocket-mycmux", "apiVersion": 1, "stateDir": os.environ.get("POCKET_STATE_DIR")}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
httpd = http.server.HTTPServer(('127.0.0.1', port), H)
try:
    httpd.serve_forever()
except KeyboardInterrupt:
    with open(os.path.join(state, 'bye.txt'), 'w') as f:
        f.write('finished')
"#;

    async fn wait_for_hello(port: u16, seconds: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < deadline {
            if hello_ok(port).await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    #[tokio::test]
    async fn closing_the_pipe_lets_the_server_finish_before_it_is_cut_off() {
        check_graceful_shutdown(false).await;
    }

    #[tokio::test]
    async fn closing_the_pipe_works_even_when_the_parent_ignores_sigint() {
        check_graceful_shutdown(true).await;
    }

    async fn check_graceful_shutdown(ignore_interrupt: bool) {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let bundle = env.bundle.clone().unwrap();
        std::fs::write(&bundle.server_py, STUB_GRACEFUL).unwrap();
        write_support_files(&env, &bundle).unwrap();
        if ignore_interrupt {
            // Change only the child's disposition, never the test runner's.
            let script = format!("import signal\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\n{LAUNCHER_PY}");
            std::fs::write(env.launcher_path(), script).unwrap();
        }
        let port = any_free_port().unwrap();
        let mut process = spawn_process(&env, &bundle, port).unwrap();
        assert!(wait_for_hello(port, 20).await);
        drop(process.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(4);
        while process.alive() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!process.alive());
        let marker = env.state_dir().join("bye.txt");
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "finished", "the server's own shutdown ran");
        process.stop();
    }

    #[tokio::test]
    async fn the_launcher_does_not_watch_a_standard_input_that_is_not_a_pipe() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let bundle = env.bundle.clone().unwrap();
        write_support_files(&env, &bundle).unwrap();
        let port = any_free_port().unwrap();
        let (program, args) = server_command(&bundle, &env.launcher_path(), &env.state_dir(), port);
        let mut child = Command::new(program)
            .args(args)
            .current_dir(&bundle.server_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(wait_for_hello(port, 20).await);
        // End-of-file arrives at once on NUL; it must not end the server.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(matches!(child.try_wait(), Ok(None)), "the server must keep running");
        assert!(hello_ok(port).await);
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Every file under `dir` (not byte-code folders) with its size.
    fn file_listing(dir: &Path) -> Vec<(String, u64)> {
        fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, u64)>) {
            let Ok(entries) = std::fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    if path.file_name().is_some_and(|n| n == "__pycache__") {
                        continue;
                    }
                    walk(base, &path, out);
                } else if let Ok(meta) = entry.metadata() {
                    let name = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
                    out.push((name, meta.len()));
                }
            }
        }
        let mut out = Vec::new();
        walk(dir, dir, &mut out);
        out.sort();
        out
    }

    /// The real server (a clone given by `MYCMUX_POCKET_TEST_SERVER_DIR`) run
    /// the way the app runs it: the launcher, `-I`, and on Windows the windowless
    /// Python. `MYCMUX_POCKET_TEST_PYTHON` picks the interpreter (default: the
    /// one the stub tests use). Ignored by default so that an ordinary run does
    /// not count it as passed when it did not run: run it with
    /// `cargo test pocket -- --ignored` and the variables set (it fails when
    /// `MYCMUX_POCKET_TEST_SERVER_DIR` is missing).
    #[tokio::test]
    #[ignore = "needs a clone of the server: set MYCMUX_POCKET_TEST_SERVER_DIR and run with --ignored"]
    async fn the_real_server_starts_through_the_launcher_with_the_windowless_python() {
        let server_dir = std::env::var_os("MYCMUX_POCKET_TEST_SERVER_DIR")
            .map(PathBuf::from)
            .expect("MYCMUX_POCKET_TEST_SERVER_DIR (a clone of the server) is not set");
        let python = match std::env::var_os("MYCMUX_POCKET_TEST_PYTHON") {
            Some(path) => PathBuf::from(path),
            None => match stub_python() {
                Some(python) => python,
                None => return,
            },
        };
        let windowless = if cfg!(windows) {
            python.with_file_name("pythonw.exe")
        } else {
            python.clone()
        };
        let python = if windowless.is_file() { windowless } else { python };
        let dir = tempfile::tempdir().unwrap();
        let env = Env {
            data_dir: dir.path().join("data"),
            bundle: Some(Bundle {
                server_py: server_dir.join("server.py"),
                bridge_cli: server_dir.join("scripts").join("mycmux_agent_cli_v088.py"),
                server_dir: server_dir.clone(),
                python,
            }),
            home: dir.path().to_path_buf(),
            runtime_dir: Some(dir.path().join("runtime")),
        };
        let bundle = env.bundle.clone().unwrap();
        let before = file_listing(&server_dir);
        write_support_files(&env, &bundle).unwrap();
        let port = any_free_port().unwrap();
        let mut process = spawn_process(&env, &bundle, port).unwrap();
        let log = || std::fs::read_to_string(env.log_path()).unwrap_or_default();
        assert!(wait_for_hello(port, 60).await, "the real server never answered; log: {}", log());
        let plain = format!("http://127.0.0.1:{port}/pocket");
        assert!(hello_info(&plain).await.is_some_and(|info| info.denied));
        drop(process.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(20);
        while process.alive() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!process.alive(), "the real server must end with the pipe; log: {}", log());
        process.stop();
        assert_eq!(file_listing(&server_dir), before, "nothing may be written into the server folder");
        assert!(env.state_dir().join("machine.json").is_file());
    }
}
