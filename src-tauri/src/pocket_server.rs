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
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;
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
    /// Publish `/pocket` on this PC, proxying to `127.0.0.1:<port>`.
    fn serve_set(&self, port: u16) -> BoxFuture<'_, bool>;
    /// Remove only the `/pocket` route.
    fn serve_off(&self) -> BoxFuture<'_, bool>;
}

pub struct RealTailscale;

impl TailscaleApi for RealTailscale {
    fn info(&self) -> BoxFuture<'_, TailscaleInfo> {
        Box::pin(pocket::tailscale_info())
    }
    fn serve_status(&self) -> BoxFuture<'_, Option<String>> {
        Box::pin(async {
            let text = pocket::run_tailscale(&["serve", "status", "--json"]).await?;
            // Text that is not a configuration counts as "could not be read",
            // never as "there is no route".
            let value: serde_json::Value = serde_json::from_str(&text).ok()?;
            (value.is_object() || value.is_null()).then_some(text)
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

/// `tailscale serve --bg --set-path=/pocket http://127.0.0.1:<port>/pocket`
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

/// The whole proxy URL this module publishes for a local port.
pub fn proxy_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/pocket")
}

/// The local port of a `Proxy` target, when it points at this PC.
pub fn local_port_of_proxy(proxy: &str) -> Option<u16> {
    let url = reqwest::Url::parse(proxy).ok()?;
    match url.host_str()? {
        "127.0.0.1" | "localhost" | "[::1]" | "::1" => url.port_or_known_default(),
        _ => None,
    }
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
pub const LAUNCHER_PY: &str = r#"import os, runpy, stat, sys, threading, time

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
            import signal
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
fn load_settings(env: &Env) -> StoredSettings {
    let path = env.settings_path();
    // A file that exists but cannot be read right now (a virus scanner holding
    // it) is tried again: "no settings" would lose the record of our route.
    let mut read = std::fs::read(&path);
    for _ in 0..FILE_BUSY_TRIES {
        match &read {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                std::thread::sleep(FILE_BUSY_WAIT);
                read = std::fs::read(&path);
            }
            _ => break,
        }
    }
    let Ok(bytes) = read else {
        return StoredSettings::default();
    };
    let text = String::from_utf8_lossy(&bytes).to_string();
    if let Ok(settings) = serde_json::from_str::<StoredSettings>(&text) {
        return settings;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let aside = path.with_file_name(format!("settings.json.broken-{stamp}"));
    let moved = std::fs::rename(&path, &aside).is_ok();
    let salvaged = StoredSettings {
        enabled: false,
        published_proxy: scrape_string_value(&text, "publishedProxy"),
        previous_proxy: scrape_string_value(&text, "previousProxy"),
    };
    if moved && salvaged.has_record() {
        let _ = save_settings(env, &salvaged);
    }
    salvaged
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
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(&bundle.server_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err))
        .env("POCKET_STATE_DIR", &state_dir)
        .env("POCKET_MACHINE_CONFIG", state_dir.join("machine.json"))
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

/// What answered on a port's `/pocket/api/hello`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HelloInfo {
    /// It is this app's server.
    pocket: bool,
    /// The state folder the server says it uses (`stateDir`).
    state_dir: Option<String>,
}

/// `None`: nothing answered (refused, timed out). Otherwise what did.
async fn hello_info(port: u16) -> Option<HelloInfo> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let url = format!("http://127.0.0.1:{port}/pocket/api/hello");
    let response = client.get(url).send().await.ok()?;
    let success = response.status().is_success();
    let body = response.text().await.unwrap_or_default();
    let state_dir = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("stateDir").and_then(|d| d.as_str()).map(str::to_string));
    Some(HelloInfo {
        pocket: success && is_pocket_hello(&body),
        state_dir,
    })
}

async fn hello_ok(port: u16) -> bool {
    hello_info(port).await.is_some_and(|info| info.pocket)
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Inner {
    env: Option<Env>,
    process: Option<ServerProcess>,
    port: Option<u16>,
    /// An already published server is being used; nothing of ours runs.
    external: bool,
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
    tailscale: Arc<dyn TailscaleApi>,
    timing: Timing,
    transition: AsyncMutex<()>,
    inner: Mutex<Inner>,
    exiting: AtomicBool,
    /// Bumped on every start/stop so that an older supervisor ends itself.
    generation: AtomicU64,
    /// A server whose pipe was closed by `close_pipe_for_exit`, waiting for
    /// `see_out_for_exit` to see it out.
    dying: Mutex<Option<ServerProcess>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PocketSetup {
    /// The user turned the feature on.
    pub enabled: bool,
    /// This build carries the server (or an existing one is in use).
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
    /// `funnel_in_use`, `settings_failed`, or empty.
    pub error: String,
    /// The server's own log, for a failure the screen cannot explain.
    pub log_path: String,
    pub app_install_url: String,
    pub app_install_qr_svg: String,
}

/// How one start attempt ended.
enum Attempt {
    Running(u16),
    External(u16),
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
            tailscale,
            timing,
            transition: AsyncMutex::new(()),
            inner: Mutex::new(Inner::default()),
            exiting: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            dying: Mutex::new(None),
        })
    }

    pub fn real() -> Arc<Self> {
        Self::new(Arc::new(RealTailscale))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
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
        let process = self.lock().process.take();
        if let Some(mut process) = process {
            process.close_pipe();
            *self.dying.lock().unwrap_or_else(|p| p.into_inner()) = Some(process);
        }
    }

    /// Last step of leaving: see the server out, waiting no longer than
    /// `deadline` (the end of the exit budget), then cut it off. On Windows the
    /// job object ends the server even if this is never reached.
    pub fn see_out_for_exit(&self, deadline: Instant) {
        let process = self.dying.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(process) = process {
            process.finish(deadline);
        }
    }

    /// Both steps at once (tests, and callers with no budget of their own).
    pub fn shutdown(&self) {
        self.close_pipe_for_exit();
        self.see_out_for_exit(Instant::now() + GRACEFUL_STOP);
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
    async fn run_attempt(&self, env: &Env, generation: u64) -> Result<(), String> {
        let attempt = self.attempt_start(env, generation).await;
        let mut ensure = false;
        let result = {
            let mut inner = self.lock();
            match attempt {
                Attempt::Running(_) => {
                    inner.error.clear();
                    inner.restart_due = None;
                    inner.missed = 0;
                    ensure = true;
                    Ok(())
                }
                Attempt::External(port) => {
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
                    inner.restart_due = Some(Instant::now() + self.delay(inner.attempt));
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

    /// Decide from the serve configuration what to do, and do it.
    async fn attempt_start(&self, env: &Env, generation: u64) -> Attempt {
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
        let current = pocket::pocket_proxy_from_serve(&serve, &ts.dns_name);
        let stored = load_settings(env);
        let current_ours = match current.as_deref() {
            Some(proxy) if self.route_is_ours(env, &stored, proxy, None).await => Some(proxy),
            _ => None,
        };
        // Our own route leads in from the internet while a Funnel is on: nothing is started behind it.
        if current_ours.is_some() && env.bundle.is_some() && pocket::funnel_on_443(&serve, &ts.dns_name) {
            return Attempt::Failed("funnel_in_use".into());
        }
        let mut foreign_answers = false;
        if let (Some(proxy), None) = (current.as_deref(), current_ours) {
            if let Some(port) = local_port_of_proxy(proxy) {
                // A route someone else made may point at a server that is just
                // starting (this PC booting, a scheduled task not yet up).
                for attempt in 0..self.timing.grace_tries.max(1) {
                    if !self.is_current(generation) {
                        return Attempt::Failed("exiting".into());
                    }
                    if hello_ok(port).await {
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
                    return Attempt::External(port);
                }
            }
        }
        let route = classify_route(current.as_deref(), current_ours, foreign_answers);
        match plan(true, env.bundle.is_some(), route) {
            Plan::Disabled => Attempt::Failed("disabled".into()),
            Plan::UseExisting => Attempt::Failed("unreachable".into()),
            Plan::Foreign => Attempt::Foreign {
                remote: current.as_deref().and_then(local_port_of_proxy).is_none(),
            },
            Plan::NoBundle => Attempt::NoBundle,
            Plan::StartBundled => {
                // The port of our own earlier route when it is still free.
                let preferred = stored.published_proxy.as_deref().and_then(local_port_of_proxy);
                match self.spawn_server(env, preferred, generation).await {
                    Ok(port) => Attempt::Running(port),
                    Err(code) => Attempt::Failed(code.split(':').next().unwrap_or("spawn_failed").to_string()),
                }
            }
        }
    }

    /// Start the child, keep it in `inner` from the first moment, and wait
    /// until it answers.
    async fn spawn_server(&self, env: &Env, preferred: Option<u16>, generation: u64) -> Result<u16, String> {
        let bundle = env.bundle.clone().ok_or("no_bundle")?;
        write_support_files(env, &bundle)?;
        let port = choose_port(preferred, port_is_free, any_free_port)
            .ok_or("spawn_failed: no free port")?;
        {
            // Spawn and store under one lock, so that an exit that arrives
            // now either stops this child or is seen by the check below.
            let mut inner = self.lock();
            if !self.is_current(generation) {
                return Err("exiting".into());
            }
            let process = spawn_process(env, &bundle, port)?;
            inner.process = Some(process);
            inner.port = Some(port);
            inner.started_at = Some(Instant::now());
        }
        let deadline = Instant::now() + self.timing.start_timeout;
        loop {
            if hello_ok(port).await {
                break;
            }
            {
                let mut inner = self.lock();
                let alive = inner.process.as_mut().map(ServerProcess::alive);
                match alive {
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
        let (port, env) = {
            let inner = self.lock();
            (inner.port, inner.env.clone())
        };
        let (Some(port), Some(env)) = (port, env) else {
            return Ok(false);
        };
        if self.lock().external {
            return Ok(false);
        }
        let ts = self.tailscale.info().await;
        if !(ts.installed && ts.running() && ts.https_enabled) {
            return Ok(false);
        }
        let Some(serve) = self.tailscale.serve_status().await else {
            return Ok(false);
        };
        let current = pocket::pocket_proxy_from_serve(&serve, &ts.dns_name);
        let desired = proxy_url(port);
        let mut stored = load_settings(&env);
        let first_routes = other_routes(&serve);
        let mut replaced = None;
        if let Some(current) = &current {
            if !self.route_is_ours(&env, &stored, current, Some(port)).await {
                // Not ours: not recorded (our own URL without a record
                // included), on a number outside the dynamic range, or answered
                // by a server with another state folder. Never adopted, never
                // overwritten.
                return Ok(self.meet_foreign_route(current, port).await);
            }
            if same_proxy(current, &desired) {
                if pocket::funnel_on_443(&serve, &ts.dns_name) {
                    self.stop_behind_funnel().await;
                    return Ok(false);
                }
                if stored.previous_proxy.take().is_some() {
                    let _ = save_settings(&env, &stored);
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
        stored.previous_proxy = replaced;
        stored.published_proxy = Some(desired);
        if save_settings(&env, &stored).is_err() {
            // Without the record our own route would look like somebody else's.
            self.lock().error = "settings_failed".into();
            return Err("settings_failed".into());
        }
        if !self.tailscale.serve_set(port).await {
            self.lock().error = "serve_failed".into();
            return Err("serve_failed".into());
        }
        stored.previous_proxy = None;
        let _ = save_settings(&env, &stored);
        self.clear_publish_errors();
        Ok(true)
    }

    /// Whether a `/pocket` route is one this installation published, as far as
    /// that can be checked. The record alone is not enough: it may be old or
    /// hand-written and name somebody else's server.
    /// * Not in the record, not on this PC, or outside the dynamic port range
    ///   (except the port we are running on right now): not ours.
    /// * A server answers there: ours only when it is this app's and its
    ///   `stateDir` is this installation's state folder.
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
        if Some(port) != own_port && !in_dynamic_range(port) {
            return false;
        }
        match hello_info(port).await {
            Some(info) if info.pocket => info
                .state_dir
                .as_deref()
                .is_some_and(|dir| is_own_state_dir(env, dir)),
            _ => true,
        }
    }

    fn clear_publish_errors(&self) {
        let mut inner = self.lock();
        if matches!(inner.error.as_str(), "serve_failed" | "foreign_route" | "foreign_route_remote" | "funnel_in_use" | "settings_failed") {
            inner.error.clear();
        }
    }

    /// A `/pocket` route that is not ours showed up while our server runs.
    /// When its server answers, ours steps aside and that one is used; when it
    /// does not (or it points at another machine) nothing is touched and the
    /// panel says why. Returns whether `/pocket` ends up usable.
    async fn meet_foreign_route(&self, proxy: &str, own_port: u16) -> bool {
        match local_port_of_proxy(proxy) {
            // Our own port without our record: do not trust it, do not stop
            // the one server that demonstrably works.
            Some(port) if port == own_port => {
                self.lock().error = "foreign_route".into();
                false
            }
            Some(port) => {
                if hello_ok(port).await {
                    let process = self.lock().process.take();
                    if let Some(process) = process {
                        stop_process(process).await;
                    }
                    let mut inner = self.lock();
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
            tokio::time::sleep(self.timing.supervise).await;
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
        let mut fine = hello_ok(port).await;
        if fine && external {
            let ts = self.tailscale.info().await;
            if let (true, Some(serve)) = (ts.running(), self.tailscale.serve_status().await) {
                let proxy = pocket::pocket_proxy_from_serve(&serve, &ts.dns_name);
                fine = proxy.as_deref().and_then(local_port_of_proxy) == Some(port);
            }
        }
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

    /// A Funnel was switched on over our route: the server is stopped, the route and the Funnel are left as
    /// they are, and a later attempt starts it again once the Funnel is off.
    async fn stop_behind_funnel(&self) {
        let wait = self.delay(self.lock().attempt);
        self.stop_current("funnel_in_use", wait).await;
    }

    async fn stop_current(&self, error: &str, wait: Duration) {
        let process = {
            let mut inner = self.lock();
            inner.missed = 0;
            inner.port = None;
            inner.external = false;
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
            inner.port = None;
            inner.external = false;
            inner.error.clear();
            inner.restart_due = None;
            inner.attempt = 0;
            (process, env, own_port)
        };
        if let Some(process) = process {
            stop_process(process).await;
        }
        if let Some(env) = env {
            self.remove_own_route(&env, own_port).await;
        }
    }

    /// Remove the `/pocket` route we published, for a feature that is off, and
    /// drop the record once the route is confirmed gone. The caller holds
    /// `transition`.
    async fn remove_own_route(&self, env: &Env, own_port: Option<u16>) {
        let mut stored = load_settings(env);
        if !stored.has_record() {
            return;
        }
        // Only a route that still has a target we published is ours to remove;
        // the record is dropped once the route is confirmed gone.
        let Some((serve, dns_name)) = self.trusted_serve_status().await else {
            return; // cannot tell: keep the record
        };
        let current = pocket::pocket_proxy_from_serve(&serve, &dns_name);
        // The record may name somebody else's server (an old build, a copied
        // file): then nothing is removed, and the stale record is dropped.
        let removable = match current.as_deref() {
            Some(c) => self.route_is_ours(env, &stored, c, own_port).await,
            None => false,
        };
        if removable {
            if !self.tailscale.serve_off().await {
                crate::diag_warn!("pocket", "`tailscale serve ... off` reported a failure; checking the route");
            }
            let Some((after, dns_name)) = self.trusted_serve_status().await else {
                return; // cannot read it back: keep the record
            };
            let still_ours = pocket::pocket_proxy_from_serve(&after, &dns_name)
                .is_some_and(|c| stored.is_ours(&c));
            if still_ours {
                return; // still there: keep the record
            }
        }
        // Gone (or replaced by someone else's): nothing of ours is left.
        stored.enabled = false;
        stored.published_proxy = None;
        stored.previous_proxy = None;
        let _ = save_settings(env, &stored);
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
            let stored = load_settings(&env);
            if stored.enabled || !stored.has_record() {
                return;
            }
            self.remove_own_route(&env, None).await;
        }
    }

    /// Start `clear_leftover_route` when the feature is off and a record is left.
    fn watch_leftover_route(self: &Arc<Self>, env: &Env) {
        let stored = load_settings(env);
        if !stored.enabled && stored.has_record() {
            let generation = self.generation.load(Ordering::SeqCst);
            tauri::async_runtime::spawn(self.clone().clear_leftover_route(env.clone(), generation));
        }
    }

    /// Read-only snapshot for the settings panel (plus one publish attempt
    /// when everything else is ready).
    pub async fn setup(&self, env: &Env) -> PocketSetup {
        let stored = load_settings(env);
        let starting = self.transition.try_lock().is_err();
        let (serve, ts) = tokio::join!(self.tailscale.serve_status(), self.tailscale.info());
        let proxy_in = |json: &str| pocket::pocket_proxy_from_serve(json, &ts.dns_name);
        let mut proxy = serve.as_deref().and_then(proxy_in);

        let (managed, external, managed_port, mut error) = {
            let mut inner = self.lock();
            let managed = inner.process.as_mut().is_some_and(|p| p.alive());
            (managed, inner.external, inner.port, inner.error.clone())
        };

        if stored.enabled
            && managed
            && proxy.is_none()
            && serve.is_some()
            && ts.installed
            && ts.running()
            && ts.https_enabled
        {
            if let Ok(_guard) = self.transition.try_lock() {
                if self.ensure_published().await == Ok(true) {
                    proxy = self
                        .tailscale
                        .serve_status()
                        .await
                        .as_deref()
                        .and_then(proxy_in);
                }
                // A failure this attempt has just put right is not told any more.
                error = self.lock().error.clone();
            }
        }

        let proxy_port = proxy.as_deref().and_then(local_port_of_proxy);
        let probe_port = managed_port.or(proxy_port);
        let server_ok = match probe_port {
            Some(port) => hello_ok(port).await,
            None => false,
        };
        let settled = server_ok && !managed && !external && error != "settings_failed";
        let error = if settled { String::new() } else { error };
        let (install_url, install_qr) = app_install();
        PocketSetup {
            enabled: stored.enabled,
            bundle_present: env.bundle.is_some() || external || server_ok,
            managed,
            external,
            starting,
            // Published means: the route leads to the server that answered.
            stages: compute_stages(&ts, server_ok, server_ok && proxy_port == probe_port),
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
        if !enabled {
            // Before waiting for a start that is under way: it gives up sooner,
            // and a mycmux closed meanwhile does not come back with it on.
            self.generation.fetch_add(1, Ordering::SeqCst);
            let mut stored = load_settings(&env);
            stored.enabled = false;
            let _ = save_settings(&env, &stored);
        }
        {
            let _guard = self.transition.lock().await;
            if enabled {
                let mut stored = load_settings(&env);
                stored.enabled = true;
                if save_settings(&env, &stored).is_err() {
                    // Running without a record could not be undone later.
                    self.lock().error = "settings_failed".into();
                } else if self.is_running_fine() {
                    // A second press while all is well changes nothing.
                } else if self.start(env.clone()).await == Err("no_bundle".to_string()) {
                    // Nothing to run: do not come back at every launch.
                    stored.enabled = false;
                    let _ = save_settings(&env, &stored);
                }
            } else {
                // Once more: a publish that was under way may have written back
                // what it had read before.
                let mut stored = load_settings(&env);
                stored.enabled = false;
                let saved = save_settings(&env, &stored);
                // `stop` also clears the published record in the same file.
                self.stop().await;
                if saved.is_err() && load_settings(&env).enabled {
                    self.lock().error = "settings_failed".into();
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
    if !load_settings(&env).enabled {
        runtime.watch_leftover_route(&env);
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = runtime.transition.lock().await;
        // The user may have switched it off while this waited for the lock.
        if !load_settings(&env).enabled {
            return;
        }
        if let Err(error) = runtime.start(env).await {
            crate::diag_warn!("pocket", "the phone server is not up yet: {error}");
        }
    });
}

#[tauri::command]
pub async fn get_pocket_setup(
    app: tauri::AppHandle,
    runtime: tauri::State<'_, Arc<PocketRuntime>>,
) -> Result<PocketSetup, String> {
    let env = env_from_app(&app)?;
    Ok(runtime.setup(&env).await)
}

#[tauri::command]
pub async fn set_pocket_enabled(
    app: tauri::AppHandle,
    runtime: tauri::State<'_, Arc<PocketRuntime>>,
    enabled: bool,
) -> Result<PocketSetup, String> {
    let env = env_from_app(&app)?;
    let runtime = runtime.inner().clone();
    Ok(runtime.set_enabled(env, enabled).await)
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
        assert_eq!(
            serve_set_args(18994),
            ["serve", "--bg", "--set-path=/pocket", "http://127.0.0.1:18994/pocket"]
        );
        assert_eq!(serve_set_args(51000).last().unwrap(), "http://127.0.0.1:51000/pocket");
        let off = serve_off_args();
        assert!(off.contains(&"--set-path=/pocket".to_string()));
        assert_eq!(off.last().unwrap(), "off");
        // Never the whole-config reset.
        assert!(!off.iter().chain(serve_set_args(1).iter()).any(|a| a == "reset"));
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
                if let Some(next) = self.info_queue.lock().unwrap().pop_front() {
                    return next;
                }
                self.info.lock().unwrap().clone()
            })
        }
        fn serve_status(&self) -> BoxFuture<'_, Option<String>> {
            Box::pin(async move {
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
                self.calls.lock().unwrap().push("off".into());
                let watched = self.watch_file.lock().unwrap().clone();
                if let Some(path) = watched {
                    self.file_at_off.lock().unwrap().push(std::fs::read_to_string(path).ok());
                }
                let ok = self.off_results.lock().unwrap().pop_front().unwrap_or(true);
                if ok {
                    *self.serve.lock().unwrap() = Some(serve_json(None));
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
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"app": "pocket-mycmux", "apiVersion": 1, "stateDir": os.environ.get("POCKET_STATE_DIR")}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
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
        assert!(!setup.managed && setup.error == "funnel_in_use", "{setup:?}");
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

    #[tokio::test]
    async fn another_program_on_our_recorded_port_does_not_make_our_route_foreign() {
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let held = tokio::net::TcpListener::bind(("127.0.0.1", any_free_port().unwrap())).await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut socket, _)) = held.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            }
        });
        let record = StoredSettings { published_proxy: Some(proxy_url(port)), ..StoredSettings::default() };
        save_settings(&env, &record).unwrap();
        let fake = FakeTailscale::ready();
        fake.with_route(&proxy_url(port));
        let runtime = PocketRuntime::with_timing(fake.clone(), fast());
        let setup = runtime.set_enabled(env.clone(), true).await;
        assert_eq!(setup.error, "");
        let own = runtime.lock().port.unwrap();
        assert_ne!(own, port);
        assert_eq!(fake.sets(), vec![format!("set:{own}")]);
        runtime.set_enabled(env, false).await;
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
        let Some(python) = stub_python() else { return };
        let dir = tempfile::tempdir().unwrap();
        let env = stub_env(dir.path(), python);
        let bundle = env.bundle.clone().unwrap();
        std::fs::write(&bundle.server_py, STUB_GRACEFUL).unwrap();
        write_support_files(&env, &bundle).unwrap();
        let port = any_free_port().unwrap();
        let mut process = spawn_process(&env, &bundle, port).unwrap();
        assert!(wait_for_hello(port, 20).await);
        drop(process.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(15);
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
