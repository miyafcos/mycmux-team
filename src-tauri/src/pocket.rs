//! Finding the phone app ("ポケットmycmux") for the settings QR panel.
//!
//! mycmux used to ship its own mobile web UI behind a token URL (the old
//! `remote/` module, removed 2026-09-19). The phone app is a separate
//! service that talks to this PC over the socket API, so nothing here
//! serves or proxies it — the only job left is helping the phone *find*
//! it: look for a `tailscale serve` handler whose path is `/pocket` and
//! turn it into a QR code.
//!
//! The QR carries `pocketios://pair?u=<https URL>&m=<PC name>`, which the
//! iOS app registers as a URL scheme: scanning it with the camera opens the
//! app and pairs it. The plain https URL stays visible (and copyable) for a
//! phone that does not have the app yet. Starting the server and publishing
//! it with `tailscale serve` lives in `pocket_server.rs`.

use qrcode::QrCode;
use serde::Serialize;
use std::time::Duration;
use tokio::process::Command as TokioCommand;
use tokio::time::timeout;

/// Per-call bound on the Tailscale CLI and on the reachability probe. The
/// panel can spend a few multiples of this in the worst case — each CLI
/// candidate path gets its own attempt, then the probe — so this caps a
/// single wedged call, not the whole refresh. Opening the settings tab
/// triggers it, and the panel shows a loading line while it runs.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Path prefix the phone app is served under (`tailscale serve --set-path=/pocket`).
const POCKET_PATH: &str = "/pocket";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PocketEntry {
    /// URL the phone should open. Empty when no `/pocket` handler exists.
    pub url: String,
    /// What the QR encodes: `pocketios://pair?u=<url>&m=<PC name>`. Empty
    /// when `url` is empty.
    pub pair_url: String,
    /// QR code for `pair_url`. Empty when `url` is empty.
    pub qr_svg: String,
    /// Whether `url` answered with a usable status just now. False with a
    /// non-empty `url` means the route is published but nothing behind it
    /// answered — typically the app is not running.
    pub reachable: bool,
}

/// Resolve the phone entry, probing it so the panel can distinguish
/// lookup failures, "not published", and "published but not answering".
pub async fn resolve_entry() -> Result<PocketEntry, String> {
    if crate::test_profile::is_active() {
        return Ok(PocketEntry::default());
    }
    let serve = tailscale_serve_status_json().await;
    // This PC's names only matter once a route exists; skip the second CLI
    // call when the first one already says there is nothing to show.
    let published = serve
        .as_deref()
        .is_some_and(|json| parse_pocket_url_from_serve(json, "").is_ok_and(|url| url.is_some()));
    let info = if published { tailscale_info().await } else { TailscaleInfo::default() };
    resolve_entry_from_serve_json(serve, &info.host_name, &info.dns_name).await
}

async fn resolve_entry_from_serve_json(
    status_json: Option<String>,
    host_name: &str,
    dns_name: &str,
) -> Result<PocketEntry, String> {
    let json = status_json.ok_or_else(|| "failed to query tailscale serve status".to_string())?;
    let Some(url) = parse_pocket_url_from_serve(&json, dns_name)?
        .filter(|_| !pocket_is_public(&json, dns_name)) else {
        return Ok(PocketEntry::default());
    };

    // The protected server rejects a trip through Serve from this PC.
    let reachable = match pocket_proxy_from_serve(&json, dns_name) {
        Some(proxy) if crate::pocket_server::is_keyed_proxy(&proxy) => {
            crate::pocket_server::proxy_answers(&proxy).await
        }
        _ => probe_reachable(&url).await,
    };
    let pair = pair_url(&url, host_name);
    Ok(PocketEntry {
        qr_svg: svg_qr(&pair),
        pair_url: pair,
        url,
        reachable,
    })
}

/// URL scheme the iOS app registers for pairing (`Sources/Pairing.swift`).
const PAIR_SCHEME_URL: &str = "pocketios://pair";

/// The text the QR encodes. The app takes exactly two query items, `u` (the
/// https base of the server, ending in `/pocket/`) and `m` (a display name
/// for the PC, optional). `m` falls back to the first label of the host when
/// Tailscale gave no host name.
pub fn pair_url(pocket_url: &str, host_name: &str) -> String {
    // Written by hand: the `url` crate's form encoding turns a space into `+`,
    // which iOS `URLComponents.queryItems` keeps as a plus sign. `%20` is read
    // as a space by both (and by the server's own `quote(..., safe="")`).
    let name = machine_name(pocket_url, host_name);
    let mut out = format!("{PAIR_SCHEME_URL}?u={}", crate::pocket_server::percent_encode(pocket_url));
    if !name.is_empty() {
        out.push_str("&m=");
        out.push_str(&crate::pocket_server::percent_encode(&name));
    }
    out
}

fn machine_name(pocket_url: &str, host_name: &str) -> String {
    let host_name = host_name.trim();
    if !host_name.is_empty() {
        return host_name.to_string();
    }
    reqwest::Url::parse(pocket_url)
        .ok()
        .and_then(|url| {
            url.host_str()
                .and_then(|host| host.split('.').next())
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// What `tailscale status --json` says about this PC, reduced to what the
/// setup panel and the publishing step need.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TailscaleInfo {
    /// The CLI could be found or ran.
    pub installed: bool,
    /// `Running` when the PC is logged in and connected.
    pub backend_state: String,
    /// `<host>.<tailnet>.ts.net` without the trailing dot.
    pub dns_name: String,
    pub host_name: String,
    /// The tailnet has HTTPS certificates enabled for this PC (`CertDomains`
    /// lists its DNS name). Without it `tailscale serve` cannot publish https.
    pub https_enabled: bool,
}

impl TailscaleInfo {
    /// Logged in and connected, with a name other devices can reach.
    pub fn running(&self) -> bool {
        self.backend_state == "Running" && !self.dns_name.is_empty()
    }
}

/// Parse `tailscale status --json`. Unparsable output keeps `installed` and
/// leaves everything else empty, which the panel reads as "not logged in".
pub fn parse_tailscale_status(installed: bool, json: &str) -> TailscaleInfo {
    let mut info = TailscaleInfo {
        installed,
        ..TailscaleInfo::default()
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return info;
    };
    info.backend_state = value
        .get("BackendState")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let own = value.get("Self");
    info.dns_name = own
        .and_then(|s| s.get("DNSName"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_string();
    info.host_name = own
        .and_then(|s| s.get("HostName"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    info.https_enabled = !info.dns_name.is_empty()
        && value
            .get("CertDomains")
            .and_then(|v| v.as_array())
            .is_some_and(|names| {
                names.iter().filter_map(|n| n.as_str()).any(|name| {
                    name.trim_end_matches('.')
                        .eq_ignore_ascii_case(&info.dns_name)
                })
            });
    info
}

pub async fn tailscale_info() -> TailscaleInfo {
    let probe = run_tailscale_probe(&["status", "--json"], PROBE_TIMEOUT).await;
    parse_tailscale_status(probe.installed, probe.stdout.as_deref().unwrap_or(""))
}

/// Stands for a `/pocket` handler that is not a proxy (a folder, a text, a
/// redirect). It is a route all the same, and never one of ours.
pub const NOT_A_PROXY: &str = "not-a-proxy";

/// The entries of a `serve status` `Web` section this PC answers for, port 443
/// first. `dns_name` is this PC's current name: entries under another host (the
/// name before a rename) stay in the configuration but nothing reaches them.
/// An empty `dns_name` (unknown) keeps them all.
fn own_listens<'a>(
    web: &'a serde_json::Map<String, serde_json::Value>,
    dns_name: &str,
) -> Vec<(&'a String, &'a serde_json::Value)> {
    let mut entries: Vec<_> = web
        .iter()
        .filter(|(listen, _)| {
            dns_name.is_empty()
                || split_listen(listen).is_none_or(|(host, _)| host.eq_ignore_ascii_case(dns_name))
        })
        .collect();
    entries.sort_by_key(|(listen, _)| !listen.ends_with(":443"));
    entries
}

/// The proxy target of this PC's `/pocket` handler, e.g.
/// `http://127.0.0.1:8994/pocket`, or [`NOT_A_PROXY`]. `None`: no such route.
pub fn pocket_proxy_from_serve(json: &str, dns_name: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let web = value.get("Web")?.as_object()?;
    own_listens(web, dns_name).into_iter().find_map(|(_, spec)| {
        let handlers = spec.get("Handlers")?.as_object()?;
        let (_, handler) = handlers.iter().find(|(path, _)| is_pocket_path(path))?;
        let proxy = handler.get("Proxy").and_then(|p| p.as_str());
        Some(proxy.unwrap_or(NOT_A_PROXY).to_string())
    })
}

/// Only this handler is addressed by the scoped HTTPS off command.
pub(crate) fn published_proxy_on_443(json: &str, dns_name: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    if dns_name.is_empty() || scheme_for_port(&value, 443) != "https" {
        return None;
    }
    let (_, spec) = value.get("Web")?.as_object()?.iter().find(|(listen, _)| {
        split_listen(listen).is_some_and(|(host, port)| port == 443 && host.eq_ignore_ascii_case(dns_name))
    })?;
    let handlers = spec.get("Handlers")?.as_object()?;
    let route = match (handlers.get(POCKET_PATH), handlers.get("/pocket/")) {
        (Some(route), None) | (None, Some(route)) => route,
        _ => return None,
    };
    Some(route.get("Proxy")?.as_str()?.to_string())
}

// A foreground Funnel can share a listener with a background Serve route.
fn serve_configs(config: &serde_json::Value) -> Vec<&serde_json::Value> {
    let mut configs = vec![config];
    if let Some(foreground) = config.get("Foreground").and_then(|v| v.as_object()) {
        configs.extend(foreground.values());
    }
    configs
}

fn public_listeners(configs: &[&serde_json::Value], dns_name: &str) -> Vec<(String, u16)> {
    configs.iter()
        .filter_map(|config| config.get("AllowFunnel")?.as_object())
        .flatten()
        .filter(|(_, on)| on.as_bool() == Some(true))
        .filter_map(|(key, _)| split_listen(key))
        .filter(|(host, _)| dns_name.is_empty() || host.eq_ignore_ascii_case(dns_name))
        .collect()
}

/// Every handler on a public listener matters, even when the pairing URL
/// itself is on a different, private listener.
pub(crate) fn funnel_reaches_port(json: &str, dns_name: &str, port: u16) -> bool {
    let Ok(config) = serde_json::from_str::<serde_json::Value>(json) else { return false };
    let configs = serve_configs(&config);
    let local = |target: &str| crate::pocket_server::local_port_of_proxy(target) == Some(port);
    for (host, number) in public_listeners(&configs, dns_name) {
        for config in &configs {
            let tcp = config.get("TCP")
                .and_then(|v| v.get(number.to_string()))
                .and_then(|v| v.get("TCPForward"))
                .and_then(|v| v.as_str());
            if tcp.is_some_and(|addr| local(addr) || local(&format!("http://{addr}"))) {
                return true;
            }
            let Some(web) = config.get("Web").and_then(|v| v.as_object()) else { continue };
            for (key, spec) in web {
                let Some((name, listen)) = split_listen(key) else { continue };
                if listen != number || !host.eq_ignore_ascii_case(&name) {
                    continue;
                }
                let Some(handlers) = spec.get("Handlers").and_then(|v| v.as_object()) else { continue };
                if handlers.values().any(|h| h.get("Proxy").and_then(|v| v.as_str()).is_some_and(local)) {
                    return true;
                }
            }
        }
    }
    false
}

/// Screen and pairing requests can finish in either order. Apply the
/// same check before producing any URL or QR, including for external servers.
pub(crate) fn pocket_is_public(json: &str, dns_name: &str) -> bool {
    let Some(proxy) = pocket_proxy_from_serve(json, dns_name) else { return false };
    if let Some(port) = crate::pocket_server::local_port_of_proxy(&proxy) {
        return funnel_reaches_port(json, dns_name, port);
    }
    let Ok(Some(url)) = parse_pocket_url_from_serve(json, dns_name) else { return false };
    let Ok(url) = reqwest::Url::parse(&url) else { return false };
    url.port_or_known_default().is_some_and(|port| funnel_on(json, url.host_str().unwrap_or(dns_name), port))
}

/// Port 443 of this PC is open to the internet (`tailscale funnel`). A
/// `tailscale serve` on the same port switches that off.
pub fn funnel_on_443(json: &str, dns_name: &str) -> bool {
    funnel_on(json, dns_name, 443)
}

fn funnel_on(json: &str, dns_name: &str, number: u16) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return false;
    };
    public_listeners(&serve_configs(&value), dns_name).iter().any(|(_, port)| *port == number)
}

/// Parse `tailscale serve status --json` and build the URL of the `/pocket`
/// handler. Distinguishes invalid/unparsable JSON (`Err`) from a valid serve
/// configuration that has no `/pocket` route on this PC (`Ok(None)`).
pub fn parse_pocket_url_from_serve(json: &str, dns_name: &str) -> Result<Option<String>, String> {
    let value: serde_json::Value = serde_json::from_str(json)
        .map_err(|_| "tailscale serve status returned invalid JSON".to_string())?;
    let root = value
        .as_object()
        .ok_or_else(|| "tailscale serve status root must be a JSON object".to_string())?;
    let Some(web_value) = root.get("Web") else {
        return Ok(None);
    };
    if web_value.is_null() {
        return Ok(None);
    }
    let web = web_value
        .as_object()
        .ok_or_else(|| "tailscale serve status Web section must be a JSON object".to_string())?;

    for (listen, spec) in own_listens(web, dns_name) {
        let Some(handlers) = spec.get("Handlers").and_then(|h| h.as_object()) else {
            continue;
        };
        if !handlers.keys().any(|path| is_pocket_path(path)) {
            continue;
        }
        // A listen key we cannot parse is no reason to stop looking: another
        // entry may still carry the route. (`?` here would end the search.)
        let Some((host, port)) = split_listen(listen) else {
            continue;
        };
        let scheme = scheme_for_port(&value, port);
        return Ok(Some(build_url(scheme, &host, port)));
    }
    Ok(None)
}

/// `/pocket` itself, or anything nested under it. `/pocketbook` is a
/// different route and must not match.
pub(crate) fn is_pocket_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    trimmed == POCKET_PATH || path.starts_with("/pocket/")
}

fn split_listen(listen: &str) -> Option<(String, u16)> {
    let trimmed = listen
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let (host, port_str) = trimmed.rsplit_once(':')?;
    if host.is_empty() {
        return None;
    }
    Some((host.to_string(), port_str.parse().ok()?))
}

/// `tailscale serve status --json` records the scheme per TCP port; fall
/// back to the port convention when that section is missing.
fn scheme_for_port(value: &serde_json::Value, port: u16) -> &'static str {
    let declared = value
        .get("TCP")
        .and_then(|tcp| tcp.get(port.to_string()))
        .and_then(|entry| {
            if entry.get("HTTPS").and_then(serde_json::Value::as_bool) == Some(true) {
                Some("https")
            } else if entry.get("HTTP").and_then(serde_json::Value::as_bool) == Some(true) {
                Some("http")
            } else {
                None
            }
        });
    declared.unwrap_or(if port == 443 { "https" } else { "http" })
}

/// Always the app's root, even when only a nested route is published:
/// `/pocket/api` is not something to hand a phone. The default port stays
/// implicit to keep the QR short, and the trailing `/` lets the PWA resolve
/// its own assets.
fn build_url(scheme: &str, host: &str, port: u16) -> String {
    let authority = match (scheme, port) {
        ("https", 443) | ("http", 80) => host.to_string(),
        _ => format!("{host}:{port}"),
    };
    format!("{scheme}://{authority}{POCKET_PATH}/")
}

async fn probe_reachable(url: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(2))
        .build()
    else {
        return false;
    };
    match client.get(url).send().await {
        Ok(response) => answered_for_real(response.status()),
        Err(_) => false,
    }
}

/// `send()` resolves for *any* HTTP reply, so only the status separates "the
/// app answered" from the case this panel exists to report: `tailscale serve`
/// still publishes the route, but proxying to a dead backend returns 502.
fn answered_for_real(status: reqwest::StatusCode) -> bool {
    status.is_success() || status.is_redirection()
}

/// Render a QR code as a minimal SVG string.
pub fn svg_qr(url: &str) -> String {
    let code = match QrCode::new(url.as_bytes()) {
        Ok(c) => c,
        Err(_) => return String::from("<svg/>"),
    };

    let width = code.width();
    let data = code.to_colors();
    let margin = 4;
    let total = width + margin * 2;

    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\" width=\"300\" height=\"300\">",
        total, total
    );
    svg.push_str(&format!(
        "<rect width=\"{}\" height=\"{}\" fill=\"#fff\"/>",
        total, total
    ));

    for row in 0..width {
        for col in 0..width {
            if data[row * width + col] == qrcode::Color::Dark {
                let x = col + margin;
                let y = row + margin;
                svg.push_str(&format!(
                    "<rect x=\"{}\" y=\"{}\" width=\"1\" height=\"1\" fill=\"#000\"/>",
                    x, y
                ));
            }
        }
    }

    svg.push_str("</svg>");
    svg
}

async fn tailscale_serve_status_json() -> Option<String> {
    run_tailscale(&["serve", "status", "--json"]).await
}

/// Read-only calls (status, serve status). Two seconds each.
pub(crate) async fn run_tailscale(args: &[&str]) -> Option<String> {
    let probe = run_tailscale_probe(args, PROBE_TIMEOUT).await;
    probe.success.then_some(probe.stdout).flatten()
}

/// The one call that changes Tailscale's serve configuration is slower than a
/// status read (it talks to the daemon and may wait on it). It runs once, with
/// the first Tailscale program that can be started, and is never repeated
/// with another candidate (a second `serve --bg` could undo or double it).
pub(crate) const SERVE_CHANGE_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) async fn run_tailscale_change(args: &[&str]) -> bool {
    let candidates = existing_tailscale_paths(std::path::Path::exists);
    for program in candidates.iter().copied().chain(std::iter::once("tailscale")) {
        match run_tailscale_cmd(program, args, SERVE_CHANGE_TIMEOUT).await {
            CmdOutcome::Done(success, _) => return success,
            // It started and did not finish: it may still have taken effect.
            // Do not run it again anywhere else.
            CmdOutcome::TimedOut => return false,
            CmdOutcome::CouldNotStart => {}
        }
    }
    false
}

pub(crate) struct TailscaleProbe {
    /// A candidate binary exists or the command could be started at all.
    pub installed: bool,
    /// The command exited with status 0.
    pub success: bool,
    /// stdout, also when the exit status was not 0 (`status --json` still
    /// prints the state when Tailscale is stopped or logged out).
    pub stdout: Option<String>,
}

/// A read-only call. The candidates are tried in order; one that exits with
/// status 0 wins, otherwise the first output seen is kept.
pub(crate) async fn run_tailscale_probe(args: &[&str], limit: Duration) -> TailscaleProbe {
    let candidates = existing_tailscale_paths(std::path::Path::exists);
    let installed = !candidates.is_empty();
    let mut ran = false;
    let mut first_stdout: Option<String> = None;
    for program in candidates.iter().copied().chain(std::iter::once("tailscale")) {
        match run_tailscale_cmd(program, args, limit).await {
            CmdOutcome::Done(true, stdout) => {
                return TailscaleProbe {
                    installed: true,
                    success: true,
                    stdout,
                };
            }
            CmdOutcome::Done(false, stdout) => {
                ran = true;
                if first_stdout.is_none() {
                    first_stdout = stdout;
                }
            }
            // A slow CLI is installed. Never treat it as permission to start blind.
            CmdOutcome::TimedOut => ran = true,
            CmdOutcome::CouldNotStart => {}
        }
    }
    TailscaleProbe {
        installed: installed || ran,
        success: false,
        stdout: first_stdout,
    }
}

fn existing_tailscale_paths(exists: impl Fn(&std::path::Path) -> bool) -> Vec<&'static str> {
    tailscale_absolute_candidates()
        .iter()
        .copied()
        .filter(|path| exists(std::path::Path::new(path)))
        .collect()
}

#[cfg(target_os = "windows")]
fn tailscale_absolute_candidates() -> &'static [&'static str] {
    &[
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    ]
}

#[cfg(target_os = "macos")]
fn tailscale_absolute_candidates() -> &'static [&'static str] {
    &[
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
    ]
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn tailscale_absolute_candidates() -> &'static [&'static str] {
    &[]
}

enum CmdOutcome {
    /// Ran to completion: (exited with 0, stdout when not blank).
    Done(bool, Option<String>),
    TimedOut,
    CouldNotStart,
}

async fn run_tailscale_cmd(program: &str, args: &[&str], limit: Duration) -> CmdOutcome {
    let mut cmd = TokioCommand::new(program);
    cmd.args(args);
    // A timed-out `serve` must not linger behind the panel.
    cmd.kill_on_drop(true);
    // Started from the Dock there is no terminal around us. The executable in
    // Tailscale's app then acts as the app: an error text with exit status 0.
    #[cfg(target_os = "macos")]
    cmd.env("TAILSCALE_BE_CLI", "1");
    #[cfg(windows)]
    {
        // Without this the console subsystem flashes a window every time the
        // settings panel is opened.
        cmd.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }

    let output = match timeout(limit, cmd.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(_)) => return CmdOutcome::CouldNotStart,
        Err(_) => return CmdOutcome::TimedOut,
    };
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    CmdOutcome::Done(
        output.status.success(),
        (!stdout.trim().is_empty()).then_some(stdout),
    )
}

#[tauri::command(async)]
pub async fn get_pocket_entry() -> Result<PocketEntry, String> {
    resolve_entry().await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pocket_url_from_serve(json: &str) -> Option<String> {
        parse_pocket_url_from_serve(json, "").ok().flatten()
    }

    const SERVE_WITH_POCKET: &str = r#"{
        "TCP": {
            "443": { "HTTPS": true }
        },
        "Web": {
            "pc.example.ts.net:443": {
                "Handlers": {
                    "/": { "Proxy": "http://127.0.0.1:8993" },
                    "/pocket": { "Proxy": "http://127.0.0.1:8994/pocket" }
                }
            }
        }
    }"#;

    const SERVE_WITHOUT_POCKET: &str = r#"{
        "TCP": { "443": { "HTTPS": true } },
        "Web": {
            "pc.example.ts.net:443": {
                "Handlers": { "/": { "Proxy": "http://127.0.0.1:8993" } }
            }
        }
    }"#;

    #[test]
    fn builds_https_url_without_the_default_port() {
        assert_eq!(
            pocket_url_from_serve(SERVE_WITH_POCKET).as_deref(),
            Some("https://pc.example.ts.net/pocket/")
        );
    }

    #[test]
    fn returns_none_when_no_pocket_handler_is_published() {
        assert_eq!(pocket_url_from_serve(SERVE_WITHOUT_POCKET), None);
    }

    #[test]
    fn returns_none_for_unparsable_status() {
        assert_eq!(pocket_url_from_serve("not json"), None);
        assert_eq!(pocket_url_from_serve("{}"), None);
    }

    #[test]
    fn keeps_a_non_default_port_in_the_url() {
        let json = r#"{
            "TCP": { "8443": { "HTTPS": true } },
            "Web": {
                "host.example.ts.net:8443": {
                    "Handlers": { "/pocket": { "Proxy": "http://127.0.0.1:8994/pocket" } }
                }
            }
        }"#;

        assert_eq!(
            pocket_url_from_serve(json).as_deref(),
            Some("https://host.example.ts.net:8443/pocket/")
        );
    }

    #[test]
    fn uses_the_scheme_declared_for_that_port() {
        let json = r#"{
            "TCP": { "7690": { "HTTP": true } },
            "Web": {
                "host.example.ts.net:7690": {
                    "Handlers": { "/pocket": { "Proxy": "http://127.0.0.1:8994/pocket" } }
                }
            }
        }"#;

        assert_eq!(
            pocket_url_from_serve(json).as_deref(),
            Some("http://host.example.ts.net:7690/pocket/")
        );
    }

    /// Publishing only a sub-route still means the app is there; the QR must
    /// carry its root, not `/pocket/api/`.
    #[test]
    fn a_nested_route_still_yields_the_app_root() {
        let json = r#"{
            "TCP": { "443": { "HTTPS": true } },
            "Web": {
                "host.example.ts.net:443": {
                    "Handlers": { "/pocket/api": { "Proxy": "http://127.0.0.1:8994/pocket/api" } }
                }
            }
        }"#;

        assert_eq!(
            pocket_url_from_serve(json).as_deref(),
            Some("https://host.example.ts.net/pocket/")
        );
    }

    /// A listen key we cannot read must not end the search: the route may be
    /// published on another one.
    #[test]
    fn an_unparsable_listen_key_does_not_hide_a_later_one() {
        let json = r#"{
            "TCP": { "443": { "HTTPS": true } },
            "Web": {
                "aaa-no-port": {
                    "Handlers": { "/pocket": { "Proxy": "http://127.0.0.1:8994/pocket" } }
                },
                "zzz.example.ts.net:443": {
                    "Handlers": { "/pocket": { "Proxy": "http://127.0.0.1:8994/pocket" } }
                }
            }
        }"#;

        assert_eq!(
            pocket_url_from_serve(json).as_deref(),
            Some("https://zzz.example.ts.net/pocket/")
        );
    }

    /// `send()` resolves for any reply, so a proxy with a dead backend (502)
    /// or a route that no longer exists (404) must not read as reachable.
    #[test]
    fn only_a_usable_status_counts_as_reachable() {
        for code in [200u16, 204, 301, 302] {
            let status = reqwest::StatusCode::from_u16(code).unwrap();
            assert!(answered_for_real(status), "{code} should count");
        }
        for code in [404u16, 500, 502, 503] {
            let status = reqwest::StatusCode::from_u16(code).unwrap();
            assert!(!answered_for_real(status), "{code} should not count");
        }
    }

    #[test]
    fn matches_a_nested_pocket_route_but_not_a_lookalike() {
        assert!(is_pocket_path("/pocket"));
        assert!(is_pocket_path("/pocket/"));
        assert!(is_pocket_path("/pocket/talk"));
        assert!(!is_pocket_path("/pocketbook"));
        assert!(!is_pocket_path("/"));
    }

    #[test]
    fn renders_a_qr_svg_for_the_entry_url() {
        let svg = svg_qr("https://pc.example.ts.net/pocket/");

        assert!(svg.starts_with("<svg xmlns="));
        assert!(svg.ends_with("</svg>"));
        assert!(svg.contains("<rect"));
    }

    #[tokio::test]
    async fn returns_err_when_tailscale_command_fails_or_json_is_unparsable() {
        assert!(resolve_entry_from_serve_json(None, "", "").await.is_err());
        assert!(resolve_entry_from_serve_json(Some("not json".to_string()), "", "").await.is_err());
        assert!(resolve_entry_from_serve_json(Some("[]".to_string()), "", "").await.is_err());
        assert!(resolve_entry_from_serve_json(Some(r#"{"Web":"corrupt"}"#.to_string()), "", "").await.is_err());
    }

    #[tokio::test]
    async fn test_profile_has_no_pairing_entry() {
        let _profile = crate::test_profile::preview_for_test();
        let entry = get_pocket_entry().await.unwrap();
        assert!(!entry.reachable && entry.url.is_empty() && entry.pair_url.is_empty() && entry.qr_svg.is_empty());
    }

    #[tokio::test]
    async fn returns_unpublished_entry_only_for_valid_status_without_pocket() {
        let empty = PocketEntry {
            url: String::new(),
            pair_url: String::new(),
            qr_svg: String::new(),
            reachable: false,
        };
        assert_eq!(
            resolve_entry_from_serve_json(Some("{}".to_string()), "", "").await,
            Ok(empty.clone())
        );
        assert_eq!(
            resolve_entry_from_serve_json(Some(SERVE_WITHOUT_POCKET.to_string()), "", "").await,
            Ok(empty)
        );
    }

    /// Reads query items the way iOS `URLComponents.queryItems` does: only
    /// `%XX` is decoded, a `+` stays a plus sign.
    fn ios_query_items(url: &str) -> Vec<(String, String)> {
        fn decode(text: &str) -> String {
            let bytes = text.as_bytes();
            let mut out = Vec::new();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'%' && i + 2 < bytes.len() {
                    let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap();
                    out.push(u8::from_str_radix(hex, 16).unwrap());
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            String::from_utf8(out).unwrap()
        }
        let query = url.split_once('?').map(|(_, q)| q).unwrap_or("");
        query
            .split('&')
            .map(|item| {
                let (k, v) = item.split_once('=').unwrap_or((item, ""));
                (decode(k), decode(v))
            })
            .collect()
    }

    #[test]
    fn the_qr_carries_the_pairing_scheme_with_the_https_url_and_the_pc_name() {
        let pair = pair_url("https://pc.example.ts.net/pocket/", "MY-PC");
        assert_eq!(
            pair,
            "pocketios://pair?u=https%3A%2F%2Fpc.example.ts.net%2Fpocket%2F&m=MY-PC"
        );
        // What the app reads back is exactly the https URL we started from.
        let parsed = reqwest::Url::parse(&pair).unwrap();
        assert_eq!(parsed.scheme(), "pocketios");
        assert_eq!(parsed.host_str(), Some("pair"));
        assert_eq!(
            ios_query_items(&pair),
            vec![
                ("u".to_string(), "https://pc.example.ts.net/pocket/".to_string()),
                ("m".to_string(), "MY-PC".to_string()),
            ]
        );
    }

    #[test]
    fn the_pc_name_is_escaped_so_that_ios_reads_back_the_same_name() {
        for name in ["Taro & Co PC", "a+b c", "100% 日本語 PC", "x=y&z"] {
            let pair = pair_url("https://pc.example.ts.net/pocket/", name);
            assert!(!pair.contains('+'), "no plus signs: {pair}");
            let items = ios_query_items(&pair);
            assert_eq!(items.len(), 2, "{pair}");
            assert_eq!(items[1], ("m".to_string(), name.to_string()), "{pair}");
        }
        let spaced = pair_url("https://pc.example.ts.net/pocket/", "Taro & Co PC");
        assert!(spaced.ends_with("&m=Taro%20%26%20Co%20PC"), "{spaced}");
        let fallback = pair_url("https://mypc.example.ts.net/pocket/", "  ");
        assert!(fallback.ends_with("&m=mypc"), "{fallback}");
    }

    #[tokio::test]
    async fn an_alternate_funnel_to_the_same_server_yields_no_pairing_data() {
        let status = r#"{
            "AllowFunnel":{"pc.example.ts.net:10000":true},
            "Web":{
                "pc.example.ts.net:443":{"Handlers":{"/pocket":{"Proxy":"http://127.0.0.1:50100/pocket"}}},
                "pc.example.ts.net:10000":{"Handlers":{"/":{"Proxy":"http://localhost:50100"}}}
            }
        }"#;
        let dns = "pc.example.ts.net";
        let entry = resolve_entry_from_serve_json(Some(status.into()), "PC", dns).await.unwrap();
        assert!(entry.qr_svg.is_empty() && entry.url.is_empty() && entry.pair_url.is_empty());
        assert!(!entry.reachable);
        assert!(!pocket_is_public(&status.replace("localhost:50100", "localhost:3000"), dns));
        let remote = status.replace("10000\":true", "443\":true").replace("127.0.0.1", "10.1.2.3");
        assert!(pocket_is_public(&remote, dns));
    }

    #[tokio::test]
    async fn a_private_target_is_probed_locally_but_never_appears_in_the_pairing_data() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let proxy = crate::pocket_server::proxy_url(port);
        let status = serde_json::json!({
            "TCP": {"443": {"HTTPS": true}},
            "Web": {"pc.example.ts.net:443": {"Handlers": {"/pocket": {"Proxy": proxy}}}}
        });
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut line = String::new();
            BufReader::new(&mut socket).read_line(&mut line).await.unwrap();
            let expected = format!("GET {}/api/hello ", reqwest::Url::parse(&proxy).unwrap().path());
            assert!(line.starts_with(expected.as_str()));
            socket.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"pocket-mycmux\"}").await.unwrap();
        });
        let entry = resolve_entry_from_serve_json(Some(status.to_string()), "PC", "pc.example.ts.net").await.unwrap();
        assert!(entry.reachable);
        server.await.unwrap();
        assert_eq!(entry.url, "https://pc.example.ts.net/pocket/");
        assert_eq!(entry.pair_url, pair_url(&entry.url, "PC"));
        assert_eq!(entry.qr_svg, svg_qr(&entry.pair_url));
    }

    #[tokio::test]
    async fn a_published_entry_gets_a_pairing_qr_but_keeps_the_plain_url() {
        // Nothing listens on the published address, so reachable is false;
        // the entry still carries both forms.
        let entry = resolve_entry_from_serve_json(Some(SERVE_WITH_POCKET.to_string()), "MY-PC", "")
            .await
            .unwrap();
        assert_eq!(entry.url, "https://pc.example.ts.net/pocket/");
        assert!(entry.pair_url.starts_with("pocketios://pair?u="));
        assert!(entry.pair_url.ends_with("&m=MY-PC"));
        assert_eq!(entry.qr_svg, svg_qr(&entry.pair_url));
        assert_ne!(entry.qr_svg, svg_qr(&entry.url));
    }

    const STATUS_READY: &str = r#"{
        "BackendState": "Running",
        "Self": { "HostName": "MY-PC", "DNSName": "my-pc.example.ts.net.", "UserID": 7 },
        "CertDomains": ["my-pc.example.ts.net"]
    }"#;

    #[test]
    fn only_this_pcs_current_name_counts_and_port_443_comes_first() {
        let json = r#"{"Web":{
            "old-name.example.ts.net:443":{"Handlers":{"/pocket":{"Proxy":"http://127.0.0.1:50001/pocket"}}},
            "pc.example.ts.net:10000":{"Handlers":{"/pocket":{"Proxy":"http://127.0.0.1:50002/pocket"}}},
            "pc.example.ts.net:443":{"Handlers":{"/pocket":{"Proxy":"http://127.0.0.1:50003/pocket"}}}}}"#;
        assert_eq!(
            pocket_proxy_from_serve(json, "pc.example.ts.net").as_deref(),
            Some("http://127.0.0.1:50003/pocket")
        );
        assert_eq!(
            parse_pocket_url_from_serve(json, "PC.example.ts.net").unwrap().as_deref(),
            Some("https://pc.example.ts.net/pocket/")
        );
        // After a rename the old entry stays behind; nothing reaches it.
        assert_eq!(pocket_proxy_from_serve(json, "renamed.example.ts.net"), None);
        assert_eq!(parse_pocket_url_from_serve(json, "renamed.example.ts.net"), Ok(None));
    }

    #[test]
    fn a_funnel_can_reach_the_same_local_port_through_another_path_or_tcp() {
        let status = r#"{
            "AllowFunnel":{"PC.example.ts.net:8443":true,"pc.example.ts.net:10000":true,
                "pc.example.ts.net:443":false,"old.example.ts.net:443":true},
            "Web":{
                "pc.example.ts.net:443":{"Handlers":{"/pocket":{"Proxy":"http://127.0.0.1:50101/pocket"}}},
                "pc.example.ts.net:8443":{"Handlers":{
                    "/":{"Proxy":"http://localhost:3000"},
                    "/other":{"Proxy":"https+insecure://127.0.0.1:50101/different"},
                    "/remote":{"Proxy":"http://10.0.0.5:50103"}}},
                "old.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:50104"}}}},
            "TCP":{"10000":{"TCPForward":"[::1]:50102"},"443":{"TCPForward":"localhost:50105"}}
        }"#;
        let dns = "pc.example.ts.net";
        for port in [3000, 50101, 50102] {
            assert!(funnel_reaches_port(status, dns, port), "{port}");
        }
        for port in [50103, 50104, 50105] {
            assert!(!funnel_reaches_port(status, dns, port), "{port}");
        }
        assert!(!funnel_reaches_port(&status.replace(":8443\":true", ":8443\":false"), dns, 50101));
    }

    #[test]
    fn foreground_and_background_rules_are_checked_together() {
        let json = r#"{
            "Foreground": {"session": {
                "AllowFunnel":{"pc.example.ts.net:443":true, "pc.example.ts.net:10000":true},
                "TCP":{"10000":{"TCPForward":"127.0.0.1:51000"}}
            }},
            "Web":{"pc.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://localhost:52000/"}}}}
        }"#;
        assert!(funnel_on_443(json, "pc.example.ts.net"));
        assert!(funnel_reaches_port(json, "pc.example.ts.net", 51000));
        assert!(funnel_reaches_port(json, "pc.example.ts.net", 52000));
        assert!(!funnel_reaches_port(json, "renamed.example.ts.net", 52000));
    }

    #[test]
    fn off_only_targets_the_exact_https_route_the_app_writes() {
        let dns = "pc.example.ts.net";
        let status = r#"{"Web":{"pc.example.ts.net:443":{"Handlers":{
            "/pocket":{"Proxy":"http://127.0.0.1:51000/pocket"}}}}}"#;
        assert_eq!(published_proxy_on_443(status, dns).as_deref(), Some("http://127.0.0.1:51000/pocket"));
        assert!(published_proxy_on_443(&status.replace(":443", ":8443"), dns).is_none());
        assert!(published_proxy_on_443(&status.replace("/pocket\"", "/pocket/files\""), dns).is_none());
        assert!(published_proxy_on_443(status, "new.example.ts.net").is_none());
        assert!(published_proxy_on_443(status, "").is_none());
    }

    #[test]
    fn a_funnel_is_seen_only_on_this_pcs_port_443() {
        let json = r#"{"AllowFunnel":{"pc.example.ts.net:443":true}}"#;
        assert!(funnel_on_443(json, "pc.example.ts.net"));
        assert!(funnel_on_443(json, ""));
        assert!(!funnel_on_443(json, "other.example.ts.net"));
        assert!(!funnel_on_443(r#"{"AllowFunnel":{"pc.example.ts.net:8443":true}}"#, "pc.example.ts.net"));
        assert!(!funnel_on_443(r#"{"AllowFunnel":{"pc.example.ts.net:443":false}}"#, "pc.example.ts.net"));
        assert!(!funnel_on_443("{}", "pc.example.ts.net"));
    }

    #[test]
    fn a_running_tailscale_with_certificates_is_ready() {
        let info = parse_tailscale_status(true, STATUS_READY);
        assert!(info.installed && info.running() && info.https_enabled);
        assert_eq!(info.dns_name, "my-pc.example.ts.net");
        assert_eq!(info.host_name, "MY-PC");
    }

    #[test]
    fn empty_cert_domains_means_https_is_not_enabled() {
        let json = STATUS_READY.replace(r#""CertDomains": ["my-pc.example.ts.net"]"#, r#""CertDomains": []"#);
        let info = parse_tailscale_status(true, &json);
        assert!(info.running());
        assert!(!info.https_enabled);
        let mut value: serde_json::Value = serde_json::from_str(STATUS_READY).unwrap();
        value.as_object_mut().unwrap().remove("CertDomains");
        assert!(!parse_tailscale_status(true, &value.to_string()).https_enabled);
        let null = STATUS_READY.replace(r#"["my-pc.example.ts.net"]"#, "null");
        assert!(!parse_tailscale_status(true, &null).https_enabled);
    }

    #[test]
    fn a_logged_out_or_stopped_tailscale_is_not_running() {
        for state in ["NeedsLogin", "Stopped", "Starting", "NoState"] {
            let json = STATUS_READY.replace("Running", state);
            let info = parse_tailscale_status(true, &json);
            assert!(!info.running(), "{state}");
        }
        let no_name = r#"{"BackendState":"Running","Self":{"HostName":"x","DNSName":""}}"#;
        assert!(!parse_tailscale_status(true, no_name).running());
    }

    #[test]
    fn unparsable_status_keeps_installed_and_nothing_else() {
        assert_eq!(
            parse_tailscale_status(true, "Tailscale is stopped."),
            TailscaleInfo {
                installed: true,
                ..TailscaleInfo::default()
            }
        );
        assert_eq!(parse_tailscale_status(false, ""), TailscaleInfo::default());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_tailscale_app_is_told_to_act_as_its_cli() {
        let asked = run_tailscale_cmd("/bin/sh", &["-c", "printf %s \"$TAILSCALE_BE_CLI\""], PROBE_TIMEOUT).await;
        assert!(matches!(asked, CmdOutcome::Done(true, Some(value)) if value == "1"));
    }

    #[test]
    fn the_proxy_target_of_the_pocket_route_is_readable() {
        assert_eq!(
            pocket_proxy_from_serve(SERVE_WITH_POCKET, "").as_deref(),
            Some("http://127.0.0.1:8994/pocket")
        );
        assert_eq!(pocket_proxy_from_serve(SERVE_WITHOUT_POCKET, ""), None);
        // A folder, a text or a redirect on /pocket is a route too, not "none".
        for handler in [r#"{"Path":"C:\\share"}"#, r#"{"Text":"hi"}"#, r#"{"Redirect":"https://x.example"}"#] {
            let json = format!(r#"{{"Web":{{"pc.example.ts.net:443":{{"Handlers":{{"/pocket/":{handler}}}}}}}}}"#);
            assert_eq!(pocket_proxy_from_serve(&json, "pc.example.ts.net").as_deref(), Some(NOT_A_PROXY), "{json}");
        }
        assert_eq!(pocket_proxy_from_serve("not json", ""), None);
    }
}
