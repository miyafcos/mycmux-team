use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use std::time::Duration;

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};

use super::artifact::asset::disable_document_scripts;
use super::webpane_native::input_activity;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder,
    WebviewUrl, Window,
};

#[path = "webpane_preview_links.rs"]
mod preview_links;

#[path = "webpane_input_proof.rs"]
mod input_proof;
#[path = "webpane_operator_focus.rs"]
mod operator_focus;
#[path = "webpane_shortcut_proof.rs"]
mod shortcut_proof;

pub(crate) fn listen_for_operator_focus_acceptance(app: &AppHandle) {
    use tauri::Listener;
    operator_focus::listen_for_acceptance(app);

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ReturnFocus {
        owner: String,
        tab_id: String,
    }

    let handle = app.clone();
    app.listen_any("mycmux:web-pane-return-focus", move |event| {
        let Ok(request) = serde_json::from_str::<ReturnFocus>(event.payload()) else { return };
        let Ok(label) = webview_label(&request.tab_id) else { return };
        if let Some(child) = handle.get_webview(&label) {
            if child.window().label() == request.owner {
                return_web_input(&child);
            }
        }
    });
}

#[cfg(any(windows, target_os = "macos", test))]
fn return_owned_input(
    foreground: bool,
    child_owns_input: bool,
    focus_primary: impl FnOnce() -> bool,
    notify_terminal: impl FnOnce(),
) {
    if foreground && child_owns_input && focus_primary() {
        notify_terminal();
    }
}

// Recheck on the UI thread before the child is parked, hidden or destroyed.
// Only the primary webview may take the keys, never raise or restore a window.
fn return_web_input(child: &Webview) {
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = child;
    #[cfg(any(windows, target_os = "macos"))]
    let Some(primary) = child.app_handle().get_webview(child.window().label()) else { return };
    #[cfg(any(windows, target_os = "macos"))]
    let restore = move |foreground, owns| {
        // A shortcut's DOM focus can run before the native handoff completes.
        return_owned_input(foreground, owns, || primary.set_focus().is_ok(), || {
            let target = tauri::EventTarget::Webview { label: primary.label().to_owned() };
            let _ = primary.emit_to(target, "mycmux:web-pane-input-returned", ());
        });
    };
    #[cfg(windows)]
    let _ = child.with_webview(move |platform| {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, GetGUIThreadInfo, IsChild, GA_ROOT, GUITHREADINFO,
        };

        let mut parent = Default::default();
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // Wry gives each controller its own container. The actual keyboard
        // receiver can be a descendant on a different GUI thread.
        unsafe {
            if platform.controller().ParentWindow(&mut parent).is_err()
                || GetGUIThreadInfo(0, &mut info).is_err()
            {
                return;
            }
            let container = HWND(parent.0);
            let root = GetAncestor(container, GA_ROOT);
            restore(
                !root.0.is_null() && root == GetForegroundWindow(),
                info.hwndFocus == container || IsChild(container, info.hwndFocus).as_bool(),
            );
        }
    });
    #[cfg(target_os = "macos")]
    let _ = crate::mac_webview::with_webview(child, move |platform| {
        use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
        use objc2_web_kit::WKWebView;

        // The wrapper keeps the view alive for the duration of this callback.
        unsafe {
            let view = &*platform.inner().cast::<WKWebView>();
            let Some(window) = view.window() else { return };
            let responder: Option<Retained<AnyObject>> = msg_send![&*window, firstResponder];
            let owns = responder.is_some_and(|current| {
                let is_view: bool = msg_send![&*current, isKindOfClass: class!(NSView)];
                is_view && msg_send![&*current, isDescendantOf: view]
            });
            let foreground: bool = msg_send![&*window, isKeyWindow];
            restore(foreground, owns);
        }
    });
}

pub(crate) fn retains_preview_mzopen_href(url: &str) -> bool {
    preview_links::retains_mzopen_href(url)
}

/// How `web.push` reaches a service's message box. `None` on a preset means the
/// service is readable in a pane but has no wired composer -- pushing to it is
/// refused out loud rather than typing into whatever element happens to match.
#[derive(Clone, Copy, Debug)]
pub struct WebPaneComposer {
    /// The element text is inserted into.
    pub selector: &'static str,
    /// Tried before the enclosing form's `button[type=submit]`.
    pub submit_selector: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub struct WebPaneReader {
    pub assistant: &'static str,
    pub user: &'static str,
    pub generating: &'static str,
    pub composer: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPanePreset {
    pub id: &'static str,
    pub label: &'static str,
    pub url: &'static str,
    /// Folder under `web-profiles/`. Presets may share one: everything that
    /// signs in through Google shares `google`, so one login covers them all.
    pub profile_dir: &'static str,
    /// Hosts that stay inside the pane. A popup for anything else is handed to
    /// the OS browser -- the pane is not a general-purpose browser.
    #[serde(skip)]
    pub allowed_hosts: &'static [&'static str],
    /// URL substrings that mean "this service is showing a signed-out screen".
    #[serde(skip)]
    pub signed_out_patterns: &'static [&'static str],
    #[serde(skip)]
    pub composer: Option<WebPaneComposer>,
    #[serde(skip)]
    pub reader: Option<WebPaneReader>,
    /// Whether this preset is something the operator opens. A service the
    /// launcher offers is `true`; a preset the app builds panes from for its
    /// own surfaces -- the document preview -- is `false`. The distinction is a
    /// field rather than a list of ids somewhere else so that a new internal
    /// preset cannot reach a launcher by being forgotten: the registry declares
    /// it once, and `webpane_list_presets` is the only door to the frontend.
    #[serde(skip)]
    pub launchable: bool,
}

/// Sign-in popups are the same handful of identity providers for every service,
/// so they are allowed for all presets rather than repeated in each row.
const WEB_PANE_AUTH_HOSTS: &[&str] = &[
    "accounts.google.com",
    "accounts.youtube.com",
    "appleid.apple.com",
    "login.microsoftonline.com",
    "login.live.com",
    "auth.openai.com",
    "auth0.openai.com",
    "x.com",
    "twitter.com",
];

const BROWSER_LABEL: &str = "ブラウザ";

const WEB_PANE_PRESETS: &[WebPanePreset] = &[
    WebPanePreset {
        id: "browser",
        label: BROWSER_LABEL,
        url: "about:blank",
        profile_dir: "ai",
        allowed_hosts: &[],
        signed_out_patterns: &[],
        composer: None,
        reader: None,
        launchable: true,
    },
    WebPanePreset {
        id: "chatgpt",
        label: "ChatGPT",
        url: "https://chatgpt.com/",
        profile_dir: "google",
        allowed_hosts: &["chatgpt.com", "openai.com", "oaistatic.com", "oaiusercontent.com"],
        signed_out_patterns: &["chatgpt.com/auth/", "auth.openai.com", "auth0.openai.com"],
        composer: Some(WebPaneComposer {
            selector: "#prompt-textarea",
            submit_selector: "[data-testid=\"send-button\"]",
        }),
        // oracmux/scripts/engines.json 2026-09-07
        reader: Some(WebPaneReader {
            assistant: r#"[data-message-author-role="assistant"]"#,
            user: r#"[data-message-author-role="user"]"#,
            generating: r#"[data-testid="stop-button"]"#,
            composer: r#"#prompt-textarea"#,
        }),
        launchable: true,
    },
    // Official "Create your dot" link: https://openai.com/index/introducing-dots/ (2026-10-03).
    WebPanePreset {
        id: "dots",
        label: "ChatGPT dots",
        url: "https://chatgpt.com/dots",
        profile_dir: "google",
        allowed_hosts: &["chatgpt.com", "openai.com", "oaistatic.com", "oaiusercontent.com"],
        signed_out_patterns: &["chatgpt.com/auth/", "auth.openai.com", "auth0.openai.com"],
        // This is the human Web UI. Its DOM/API is not a verified automation adapter.
        composer: None,
        reader: None,
        launchable: true,
    },
    WebPanePreset {
        id: "gemini",
        label: "Gemini",
        url: "https://gemini.google.com/app",
        profile_dir: "google",
        allowed_hosts: &["gemini.google.com", "google.com", "gstatic.com"],
        signed_out_patterns: &["accounts.google.com"],
        composer: Some(WebPaneComposer {
            selector: "rich-textarea .ql-editor",
            // The Gemini UI is served in the account's language: the send
            // button is `プロンプトを送信` for a Japanese account (measured
            // 2026-08-23 / 09-07), `Send message` for English.
            submit_selector: "button[aria-label=\"プロンプトを送信\"], button[aria-label*=\"送信\"], button[aria-label*=\"Send\"], button.send-button",
        }),
        // oracmux/scripts/engines.json 2026-09-07
        reader: Some(WebPaneReader {
            assistant: r#"model-response"#,
            user: r#"user-query"#,
            generating: r#"button[aria-label*="停止"], button[aria-label*="Stop"]"#,
            composer: r#"rich-textarea .ql-editor"#,
        }),
        launchable: true,
    },
    WebPanePreset {
        id: "grok",
        label: "Grok",
        url: "https://grok.com/",
        profile_dir: "grok",
        allowed_hosts: &["grok.com", "x.ai", "x.com", "twitter.com"],
        signed_out_patterns: &["grok.com/sign-in", "x.com/i/flow/login", "accounts.google.com"],
        composer: Some(WebPaneComposer {
            selector: r#"div.tiptap[role="textbox"], [data-testid="chat-input"] [role="textbox"]"#,
            submit_selector: r#"[data-testid="chat-submit"], form button[type="submit"]"#,
        }),
        // oracmux/scripts/engines.json 2026-09-07
        reader: Some(WebPaneReader {
            assistant: r#"[data-testid="assistant-message"]"#,
            user: r#"[data-testid="user-message"]"#,
            generating: r#"button[aria-label="Stop"], button[aria-label*="Stop"]"#,
            composer: r#"div.tiptap[role="textbox"]"#,
        }),
        launchable: true,
    },
    WebPanePreset {
        id: "claude",
        label: "Claude.ai",
        url: "https://claude.ai/",
        profile_dir: "google",
        allowed_hosts: &["claude.ai", "anthropic.com"],
        signed_out_patterns: &["claude.ai/login", "accounts.google.com"],
        composer: Some(WebPaneComposer {
            selector: "div[contenteditable=\"true\"].ProseMirror",
            submit_selector: "button[aria-label*=\"Send\"]",
        }),
        reader: None,
        launchable: true,
    },
    WebPanePreset {
        id: "notebooklm",
        label: "NotebookLM",
        url: "https://notebooklm.google.com/",
        profile_dir: "google",
        allowed_hosts: &["notebooklm.google.com", "google.com", "gstatic.com"],
        signed_out_patterns: &["accounts.google.com"],
        // Notebook-scoped chat has no stable composer selector worth guessing at.
        composer: None,
        reader: None,
        launchable: true,
    },
    // The pane a local document is previewed in. It is not a service and has
    // no launcher row: the app addresses it by id when a tab holds an HTML
    // file, and points it at that file through the asset protocol.
    WebPanePreset {
        id: "preview",
        label: "Preview",
        url: "about:blank",
        // Its own folder, shared with nothing. A report opened here is somebody
        // else's HTML running in a real browser view, so it must not be handed
        // the cookies the operator is signed in with: no profile the services
        // use may be reachable from a document.
        profile_dir: "preview",
        allowed_hosts: &["asset.localhost"],
        signed_out_patterns: &[],
        composer: None,
        reader: None,
        launchable: false,
    },
];

const WEB_PANE_KEYDOWN_EVENT: &str = "mycmux:web-pane-keydown";
const WEB_PANE_SHORTCUT_WAITING_EVENT: &str = "mycmux:web-pane-shortcut-waiting";
const WEB_PANE_URL_EVENT: &str = "mycmux:web-pane-url";
#[cfg(target_os = "windows")]
const WEB_PANE_SIGNIN_EVENT: &str = "mycmux:web-pane-signin";
const WEB_PANE_SHORTCUT_STATE: &str = "__MYCMUX_WEB_PANE_SHORTCUT_STATE__";
const WEB_PANE_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Where a background web tab's webview is parked while its tab is not the
/// active one. Hiding the control (IsVisible=false) makes the page think it is
/// hidden and pauses requestAnimationFrame, which stops Gemini's streamed
/// answer from ever reaching the DOM (2026-09-07). Parking it far outside the
/// window keeps the page visible to itself while nothing of it is painted.
const WEB_PANE_PARKED_POSITION: (f64, f64) = (-20000.0, -20000.0);

fn park_webview(webview: &tauri::Webview) -> Result<(), String> {
    return_web_input(webview);
    webview
        .set_position(LogicalPosition::new(
            WEB_PANE_PARKED_POSITION.0,
            WEB_PANE_PARKED_POSITION.1,
        ))
        .map_err(|error| format!("failed to park web pane: {error}"))?;
    webview
        .show()
        .map_err(|error| format!("failed to show parked web pane: {error}"))
}
const WEB_PANE_MAX_READ_BYTES: usize = 512 * 1024;
const WEB_PANE_PUSH_TIMEOUT: Duration = Duration::from_secs(5);
const WEB_PANE_MAX_TEXT_BYTES: usize = 256 * 1024;
/// How long the browser process gets to release the profile folder after its
/// last webview closes, before the sign-in window is launched anyway.
#[cfg(target_os = "windows")]
const WEB_PANE_PROFILE_RELEASE_TIMEOUT: Duration = Duration::from_secs(15);
/// A sign-in browser that dies inside this window never showed a window: it was
/// handed off to an instance that already owned the profile folder.
#[cfg(target_os = "windows")]
const WEB_PANE_SIGNIN_LIVENESS_DELAY: Duration = Duration::from_secs(2);
static WEB_PANE_PUSH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
// Keep a concurrent create/destroy from granting a live browser the rights of
// another view with the same label. Protocol requests never take this lock.
static WEB_PANE_LIFECYCLE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// The page title lives only as long as the open webview, never in the saved layout.
struct OpenPreset {
    id: &'static str,
    browser_title: Option<String>,
}

impl OpenPreset {
    fn new(id: &'static str) -> Self {
        Self { id, browser_title: None }
    }
}

static WEB_PANE_OPEN_PRESETS: OnceLock<DashMap<String, OpenPreset>> = OnceLock::new();
// Backend-authoritative shortcut registration; page state is untrusted.
static WEB_PANE_FORWARDED_SHORTCUTS: OnceLock<DashMap<String, Vec<String>>> = OnceLock::new();
type ShortcutProofs = DashMap<String, Mutex<shortcut_proof::ShortcutProofGate>>;
static WEB_PANE_SHORTCUT_PROOFS: OnceLock<ShortcutProofs> = OnceLock::new();
/// The original file URL, not the current page URL (which a relative link can change).
#[derive(Clone)]
struct PreviewDocument {
    url: Url,
    scripts_disabled: bool,
}
static WEB_PANE_PREVIEW_URLS: OnceLock<DashMap<String, PreviewDocument>> = OnceLock::new();
static WEB_PANE_PREVIEW_RELOAD_SERIAL: AtomicU64 = AtomicU64::new(0);
static WEB_PANE_PUSH_RESULTS: OnceLock<
    DashMap<
        String,
        (
            String,
            tokio::sync::oneshot::Sender<WebPanePushEventPayload>,
        ),
    >,
> = OnceLock::new();

static WEB_PANE_READ_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
type WebPaneReadReply = Result<WebPaneReadResult, String>;
static WEB_PANE_READ_RESULTS: OnceLock<
    DashMap<String, (String, tokio::sync::oneshot::Sender<WebPaneReadReply>)>,
> = OnceLock::new();

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPaneReadTurn {
    role: String,
    text: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPaneReadResult {
    tab_id: String,
    preset_id: String,
    url: String,
    title: String,
    signed_out: bool,
    composer_present: bool,
    generating: bool,
    turns: Vec<WebPaneReadTurn>,
    last_assistant: String,
    last_assistant_links: Vec<String>,
    /// Unicode code points in retained turn text.
    chars: usize,
    truncated: bool,
}

fn browser_tab_name(url: &Url, title: &str) -> String {
    let Some(host) = url.host_str() else { return BROWSER_LABEL.into() };
    let title = title.trim();
    // Untitled pages can report their full address, including a private query.
    if title.is_empty() || title == "about:blank" || title == url.as_str()
        || url.as_str().split_once("://").is_some_and(|(_, rest)| title == rest)
    {
        return host.into();
    }
    title.chars().take(200).collect()
}

fn remember_browser_title(label: &str, title: &str) {
    if let Some(mut preset) = open_presets().get_mut(label) {
        if preset.id == "browser" {
            preset.browser_title = Some(title.to_owned());
        }
    }
}

// The dashboard polls this projection. A title update must not publish a layout change.
pub(crate) fn browser_display_name(tab: &serde_json::Value) -> Option<String> {
    if tab["type"] != "web" || tab["preset_id"] != "browser"
        || matches!(tab["label_source"].as_str(), Some("user" | "ai"))
        || !matches!(tab["label"].as_str(), None | Some("" | "Browser" | "browser" | BROWSER_LABEL))
        || (tab["display_name"].as_str().is_some_and(|name| !name.is_empty()) && tab["display_name_source"] != "auto")
    {
        return None;
    }
    let label = webview_label(tab["tab_id"].as_str()?).ok()?;
    open_presets().get(&label)?.browser_title.clone()
}

fn emit_browser_title(webview: &Webview, tab_id: &str, url: &Url, title: &str) {
    let title = browser_tab_name(url, title);
    remember_browser_title(webview.label(), &title);
    let target = tauri::EventTarget::Webview { label: webview.window().label().to_owned() };
    let _ = webview.emit_to(target, "web-pane-title", (tab_id, title));
}

fn initial_webpane_url(preset: WebPanePreset, initial_url: Option<&str>) -> Result<Url, String> {
    let value = initial_url.unwrap_or(preset.url);
    // Both of these presets start on an empty page: the browser waits for an
    // address, and a preview is built before the document it will show is
    // known. `about:blank` has no host, so it can never pass the host rules
    // below and has to be named here.
    if matches!(preset.id, "browser" | "preview") && value == "about:blank" {
        return value
            .parse()
            .map_err(|error| format!("invalid web pane URL: {error}"));
    }
    let url: Url = value
        .parse()
        .map_err(|error| format!("invalid web pane URL: {error}"))?;
    if !preset_keeps_url_inside_pane(preset, &url) {
        return Err(format!(
            "web pane url is outside the preset's allowed hosts: {value}"
        ));
    }
    Ok(url)
}

fn read_script(preset: WebPanePreset, request_id: &str) -> Result<String, String> {
    let reader = preset.reader.ok_or_else(|| {
        format!(
            "web pane read is not wired for {}: it has no reader",
            preset.label
        )
    })?;
    let config = serde_json::json!({
        "assistant": reader.assistant, "user": reader.user,
        "generating": reader.generating, "composer": reader.composer,
        "requestId": request_id, "presetId": preset.id,
        "host": composer_host(preset)?, "limit": WEB_PANE_MAX_READ_BYTES,
    });
    Ok(format!(
        r#"(() => {{
  const config = {config};
  const reply = (result, error) => window.__TAURI_INTERNALS__.invoke("webpane_read_result", {{
    requestId: config.requestId, result, error
  }}).catch(() => undefined);
  try {{
    const host = location.hostname.toLowerCase().replace(/\.$/, "");
    if (host !== config.host && !host.endsWith("." + config.host)) throw new Error("web pane read host changed");
    const nodes = [...document.querySelectorAll(config.user + ", " + config.assistant)];
    const turns = nodes.map(node => ({{
      role: node.matches(config.assistant) ? "assistant" : "user", text: node.innerText || ""
    }}));
    const last = nodes.filter(node => node.matches(config.assistant)).pop();
    const result = {{
      tabId: "", presetId: config.presetId, url: location.href, title: document.title,
      signedOut: false, composerPresent: document.querySelector(config.composer) !== null,
      generating: [...document.querySelectorAll(config.generating)].some(node =>
        node.offsetParent !== null || node.getClientRects().length > 0),
      turns, lastAssistant: last?.innerText || "",
      lastAssistantLinks: last ? [...last.querySelectorAll('a[href^="http"]')].map(a => a.href) : [],
      chars: 0, truncated: false
    }};
    // Reserve space for the native tab id (at most 128 ASCII bytes).
    const limit = config.limit - 128;
    const size = () => new TextEncoder().encode(JSON.stringify(result)).length;
    result.chars = turns.reduce((n, turn) => n + [...turn.text].length, 0);
    if (size() > limit) {{
      result.truncated = true;
      // Drop complete oldest turns first, counting UTF-8 JSON bytes, not UTF-16 units.
      while (result.turns.length && size() > limit) {{
        result.chars -= [...result.turns.shift().text].length;
      }}
      while (result.lastAssistantLinks.length && size() > limit) result.lastAssistantLinks.shift();
      // A single answer or metadata field can itself exceed the entire budget.
      // Keep its prefix without splitting a Unicode code point.
      for (const field of ["lastAssistant", "title", "url"]) {{
        if (size() <= limit) break;
        const chars = [...result[field]];
        let low = 0, high = chars.length;
        result[field] = "";
        while (low < high) {{
          const mid = Math.ceil((low + high) / 2);
          result[field] = chars.slice(0, mid).join("");
          if (size() <= limit) low = mid; else high = mid - 1;
        }}
        result[field] = chars.slice(0, low).join("");
      }}
    }}
    void reply(result, null);
  }} catch (error) {{
    void reply(null, String(error?.message || error));
  }}
}})();"#
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebPanePushEventPayload {
    ok: bool,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPanePushResult {
    tab_id: String,
    submitted: bool,
    text_bytes: usize,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPaneBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl WebPaneBounds {
    fn validate(self) -> Result<Self, String> {
        if !self.x.is_finite()
            || !self.y.is_finite()
            || !self.width.is_finite()
            || !self.height.is_finite()
        {
            return Err("web pane bounds must be finite".to_string());
        }
        if self.width <= 0.0 || self.height <= 0.0 {
            return Err("web pane width and height must be positive".to_string());
        }
        Ok(self)
    }
}

fn preset_by_id(id: &str) -> Result<WebPanePreset, String> {
    WEB_PANE_PRESETS
        .iter()
        .copied()
        .find(|preset| preset.id == id)
        .ok_or_else(|| format!("unknown web pane preset: {id}"))
}

fn safe_directory_component(value: &str) -> Result<&str, String> {
    let path = Path::new(value);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(component)), None) if !component.is_empty() => Ok(value),
        _ => Err(format!("invalid web pane profile directory: {value}")),
    }
}

fn profile_directory(base: PathBuf, preset: WebPanePreset) -> Result<PathBuf, String> {
    Ok(base
        .join("web-profiles")
        .join(safe_directory_component(preset.profile_dir)?))
}

/// WKWebView ignores `data_directory`, so macOS 14+ needs a stable custom data
/// store. The namespace prevents an accidental collision with another hash use,
/// while `profile_dir` preserves the sharing declared by the preset registry.
#[cfg(target_os = "macos")]
fn macos_data_store_identifier(profile_dir: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};

    let digest = Sha256::digest(
        [
            b"com.miyazaki.mycmux/web-pane/".as_slice(),
            profile_dir.as_bytes(),
        ]
        .concat(),
    );
    let mut identifier = [0_u8; 16];
    identifier.copy_from_slice(&digest[..16]);
    identifier
}

/// WebView2 keeps its profile in an `EBWebView` folder under the data directory
/// it is handed. A sign-in browser has to be pointed at that folder, not at its
/// parent -- aiming one level too high seeds a profile nothing ever reads.
#[cfg(target_os = "windows")]
fn webview2_user_data_directory(profile_dir: &Path) -> PathBuf {
    profile_dir.join("EBWebView")
}

/// While a Chromium browser process owns a user data folder it keeps a
/// `lockfile` there, and removes it on a clean exit. That is the signal for
/// "the folder is free now".
#[cfg(target_os = "windows")]
fn profile_lock_file(profile_dir: &Path) -> PathBuf {
    webview2_user_data_directory(profile_dir).join("lockfile")
}

/// `std::fs::canonicalize` returns an extended-length (`\\?\`) path on Windows,
/// and Chromium's sandboxed network service will not create its cookie database
/// under one: the profile loads, browsing history and local storage persist,
/// and every cookie silently lives in memory until the app closes. Measured
/// 2026-09-03 by running one Edge build against the same page with the same
/// folder in both spellings -- `Cookies` and `Cookies-journal` were the only
/// difference. `dunce` keeps the short spelling whenever Windows accepts it.
fn normalize_profile_directory(profile_dir: &Path) -> Result<PathBuf, String> {
    dunce::canonicalize(profile_dir)
        .map_err(|error| format!("failed to canonicalize web pane profile directory: {error}"))
}

fn host_matches(host: &str, allowed: &[&str]) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    allowed.iter().any(|candidate| {
        let candidate = candidate.to_ascii_lowercase();
        host == candidate || host.ends_with(&format!(".{candidate}"))
    })
}

fn preset_keeps_url_inside_pane(preset: WebPanePreset, url: &Url) -> bool {
    if preset.id == "browser" {
        return url.scheme() == "https" && url.host_str().is_some()
            || url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    }
    if preset.id == "preview" {
        // One host, matched exactly: the asset protocol's, which is the only
        // way a local file reaches a webview. `host_matches` is deliberately
        // not used -- it also accepts subdomains, and `evil.asset.localhost`
        // has no business being read as the asset host.
        //
        // WEB_PANE_AUTH_HOSTS is deliberately not consulted either. A document
        // has no account to sign in to, so an identity provider opening inside
        // a preview could only be the document's doing -- and a page that can
        // reach accounts.google.com inside a pane the operator trusts can dress
        // itself up as the real sign-in screen and ask for the password.
        // Two spellings, because `convertFileSrc` has two. Windows and Android
        // get `http://asset.localhost/<path>`; everywhere else it is
        // `asset://localhost/<path>` (tauri's core.js branches on the OS).
        // Both are accepted on every platform rather than under cfg: the
        // spelling this build cannot produce is inert, and a rule that reads
        // the same everywhere is a rule a test can hold on one machine.
        return url.scheme() == "http" && url.host_str() == Some("asset.localhost")
            || url.scheme() == "asset" && url.host_str() == Some("localhost");
    }
    let host = url.host_str().unwrap_or_default();
    matches!(url.scheme(), "http" | "https")
        && (host_matches(host, preset.allowed_hosts) || host_matches(host, WEB_PANE_AUTH_HOSTS))
}

#[cfg(target_os = "macos")]
fn page_load_reports_status(event: PageLoadEvent) -> bool {
    matches!(event, PageLoadEvent::Finished)
}

/// Two signals, because either one alone is unreliable. Being parked on
/// somebody else's host means an identity provider has the page -- that catches
/// every Google service without guessing a path. The explicit patterns catch
/// the login screens a service serves from its own host, where the first rule
/// sees nothing wrong. A missed signal is not cosmetic: the sign-in button
/// lives on this bar, so a service that never reports signed out is a service
/// the operator cannot fix.
fn url_looks_signed_out(preset: WebPanePreset, url: &str) -> bool {
    if preset
        .signed_out_patterns
        .iter()
        .any(|pattern| url.contains(pattern))
    {
        return true;
    }
    let Ok(parsed) = url.parse::<Url>() else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Ok(own_host) = composer_host(preset) else {
        return false;
    };
    !host_matches(parsed.host_str().unwrap_or_default(), &[own_host.as_str()])
}

/// The composer only fires on the service's own site. Derived from the preset
/// URL so a new preset cannot forget to declare it.
fn composer_host(preset: WebPanePreset) -> Result<String, String> {
    let url: Url = preset
        .url
        .parse()
        .map_err(|error| format!("invalid web pane preset URL: {error}"))?;
    url.host_str()
        .map(|host| host.to_ascii_lowercase())
        .ok_or_else(|| format!("web pane preset {} has no host", preset.id))
}

fn open_presets() -> &'static DashMap<String, OpenPreset> {
    WEB_PANE_OPEN_PRESETS.get_or_init(DashMap::new)
}

fn preview_urls() -> &'static DashMap<String, PreviewDocument> {
    WEB_PANE_PREVIEW_URLS.get_or_init(DashMap::new)
}

pub(crate) fn preview_asset_url(label: &str) -> Option<Url> {
    if open_presets().get(label)?.id != "preview" {
        return None;
    }
    preview_urls().get(label).map(|entry| entry.url.clone())
}

async fn preview_document(preset: WebPanePreset, url: &Url) -> Option<PreviewDocument> {
    if preset.id != "preview" {
        return None;
    }
    Some(PreviewDocument { url: url.clone(), scripts_disabled: disable_document_scripts(url).await })
}

fn create_with_preset<T, E>(
    label: &str,
    preset: WebPanePreset,
    document: Option<PreviewDocument>,
    create: impl FnOnce(bool) -> Result<T, E>,
) -> Result<T, E> {
    let scripts_disabled = document.as_ref().is_some_and(|doc| doc.scripts_disabled);
    // WKWebView can request the first document from inside add_child.
    open_presets().insert(label.to_owned(), OpenPreset::new(preset.id));
    if let Some(document) = document {
        preview_urls().insert(label.to_owned(), document);
    } else {
        preview_urls().remove(label);
    }
    let created = create(scripts_disabled);
    if created.is_err() {
        open_presets().remove(label);
        preview_urls().remove(label);
    }
    created
}

fn preview_reload_url(original: &Url) -> Result<Url, String> {
    let preview = preset_by_id("preview")?;
    if !preset_keeps_url_inside_pane(preview, original) {
        return Err("preview reload requires its original asset URL".to_string());
    }
    let mut url = original.clone();
    let serial = WEB_PANE_PREVIEW_RELOAD_SERIAL.fetch_add(1, Ordering::Relaxed) + 1;
    url.query_pairs_mut()
        .append_pair("mycmux_preview_reload", &serial.to_string());
    Ok(url)
}

fn preset_for_label(label: &str) -> Option<WebPanePreset> {
    let id = open_presets().get(label)?.id;
    preset_by_id(id).ok()
}

#[cfg(target_os = "windows")]
fn tab_id_from_label(label: &str) -> Option<&str> {
    label.strip_prefix("web-pane-")
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebPaneUrlPayload {
    tab_id: String,
    preset_id: String,
    url: String,
    signed_out: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg(target_os = "windows")]
struct WebPaneSigninPayload {
    profile_dir: String,
    tab_ids: Vec<String>,
    state: &'static str,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPaneSigninResult {
    profile_dir: String,
    tab_ids: Vec<String>,
    browser_path: String,
    external_signin_required: bool,
}

#[cfg(target_os = "macos")]
fn direct_signin_result(preset: WebPanePreset) -> WebPaneSigninResult {
    WebPaneSigninResult {
        profile_dir: preset.profile_dir.to_string(),
        tab_ids: Vec::new(),
        browser_path: String::new(),
        external_signin_required: false,
    }
}

pub(crate) fn webview_label(tab_id: &str) -> Result<String, String> {
    if tab_id.is_empty()
        || tab_id.len() > 128
        || !tab_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("web pane tab id contains unsupported characters".to_string());
    }
    Ok(format!("web-pane-{tab_id}"))
}

fn validate_forwarded_shortcuts(mut shortcuts: Vec<String>) -> Result<Vec<String>, String> {
    if shortcuts.len() > 32 {
        return Err("too many forwarded web pane shortcuts".to_string());
    }
    for shortcut in &shortcuts {
        if shortcut.is_empty()
            || shortcut.len() > 64
            || !shortcut.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'+' || byte == b'-'
            })
        {
            return Err(format!("invalid forwarded web pane shortcut: {shortcut}"));
        }
    }
    shortcuts.sort();
    shortcuts.dedup();
    Ok(shortcuts)
}

pub(super) fn mark_automation_input(label: &str) {
    operator_focus::automation_touches().mark(label);
}

pub(super) fn shortcut_registry() -> &'static DashMap<String, Vec<String>> {
    WEB_PANE_FORWARDED_SHORTCUTS.get_or_init(DashMap::new)
}

fn shortcut_proofs() -> &'static ShortcutProofs {
    WEB_PANE_SHORTCUT_PROOFS.get_or_init(DashMap::new)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebPaneForwardedKey {
    tab_id: String,
    key: String,
    code: String,
    location: u8,
    ctrl_key: bool,
    alt_key: bool,
    shift_key: bool,
    meta_key: bool,
    repeat: bool,
    is_composing: bool,
    #[serde(default, skip_serializing)]
    proof: Option<shortcut_proof::ShortcutProof>,
}

pub(super) fn physical_alphanumeric_code(code: &str) -> Result<Option<char>, ()> {
    let (suffix, valid): (&str, fn(&u8) -> bool) = if let Some(letter) = code.strip_prefix("Key") {
        (letter, u8::is_ascii_uppercase)
    } else if let Some(digit) = code.strip_prefix("Digit") {
        (digit, u8::is_ascii_digit)
    } else if let Some(keypad) = code.strip_prefix("Numpad") {
        if matches!(
            keypad,
            "Add" | "Backspace" | "Clear" | "ClearEntry" | "Comma" | "Decimal" | "Divide"
                | "Enter" | "Equal" | "Hash" | "MemoryAdd" | "MemoryClear" | "MemoryRecall"
                | "MemoryStore" | "MemorySubtract" | "Multiply" | "ParenLeft" | "ParenRight"
                | "Star" | "Subtract"
        ) {
            return Ok(None);
        }
        (keypad, u8::is_ascii_digit)
    } else {
        return Ok(None);
    };
    match suffix.as_bytes() {
        [byte] if valid(byte) => Ok(Some(char::from(byte.to_ascii_lowercase()))),
        _ => Err(()),
    }
}

fn physical_shortcut_key(code: &str) -> Option<String> {
    let named = match code {
        "ArrowLeft" => "arrowleft", "ArrowRight" => "arrowright",
        "ArrowUp" => "arrowup", "ArrowDown" => "arrowdown",
        "Backspace" => "backspace", "Delete" => "delete", "End" => "end",
        "Enter" | "NumpadEnter" => "enter", "Escape" => "escape",
        "Home" => "home", "Insert" => "insert", "Minus" => "-",
        "PageDown" => "pagedown", "PageUp" => "pageup", "Space" => "space", "Tab" => "tab",
        _ => "",
    };
    if !named.is_empty() { return Some(named.to_string()); }
    if let Ok(Some(key)) = physical_alphanumeric_code(code) {
        return Some(key.to_string());
    }
    if let Some(number) = code.strip_prefix('F').and_then(|n| n.parse::<u8>().ok())
        .filter(|n| (1..=24).contains(n)) {
        return Some(format!("f{number}"));
    }
    None
}

fn shortcut_for_key(key: &str, modifiers: [bool; 4]) -> String {
    let key = key.to_lowercase();
    let key = match key.as_str() { " " => "space", "esc" => "escape", _ => &key };
    let mut parts = Vec::new();
    for (name, pressed) in ["ctrl", "alt", "shift", "meta"].into_iter().zip(modifiers) {
        if pressed { parts.push(name); }
    }
    parts.push(key);
    parts.join("+")
}

fn forwarded_shortcut(payload: &WebPaneForwardedKey, is_mac: bool) -> String {
    let physical_key = (is_mac && payload.alt_key)
        .then(|| physical_shortcut_key(&payload.code)).flatten();
    shortcut_for_key(
        physical_key.as_deref().unwrap_or(&payload.key),
        [payload.ctrl_key, payload.alt_key, payload.shift_key, payload.meta_key],
    )
}

#[cfg(any(windows, target_os = "macos", test))]
pub(super) fn reject_registered_native_key(
    registry: &DashMap<String, Vec<String>>,
    label: &str,
    action: &super::webpane_native::WebPaneTrustedInput,
) -> Result<(), String> {
    use super::webpane_native::WebPaneTrustedInput;
    let WebPaneTrustedInput::Key { key, code, modifiers, .. } = action else { return Ok(()) };
    let Some(registered) = registry.get(label) else { return Ok(()) };
    let modifiers = modifiers.as_deref().unwrap_or_default();
    let pressed = |names: &[&str]| modifiers.iter()
        .any(|m| names.iter().any(|name| m.eq_ignore_ascii_case(name)));
    let pressed_modifiers = [pressed(&["ctrl", "control"]), pressed(&["alt"]),
        pressed(&["shift"]), pressed(&["meta"])];
    let matches = |key: &str| registered.contains(&shortcut_for_key(key, pressed_modifiers));
    let is_registered =
        matches(key) || code.as_deref().and_then(physical_shortcut_key).as_deref().is_some_and(matches);
    #[cfg(target_os = "macos")]
    let is_registered = is_registered
        || super::webpane_native::dispatched_physical_key(key, code.as_deref(), modifiers)
            .is_some_and(matches);
    if is_registered {
        return Err("This mycmux shortcut will not be sent to the Web tab".into());
    }
    Ok(())
}

fn validate_forwarded_shortcut(
    caller_label: &str,
    registered: &[String],
    payload: &WebPaneForwardedKey,
    is_mac: bool,
) -> Result<(), String> {
    if webview_label(&payload.tab_id)?.as_str() != caller_label {
        return Err("web pane shortcut came from the wrong webview".to_string());
    }
    if payload.key.is_empty() || payload.key.len() > 32 || payload.code.len() > 64
        || payload.location > 3 || payload.is_composing || payload.key == "Process"
        || payload.key.chars().any(char::is_control) || payload.code.chars().any(char::is_control) {
        return Err("invalid web pane shortcut key".to_string());
    }
    let shortcut = forwarded_shortcut(payload, is_mac);
    if !registered.contains(&shortcut) {
        return Err("web pane shortcut is not registered".to_string());
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum ShortcutForwardingDenial {
    Rejected,
    AwaitingReply,
}

fn authorize_forwarded_shortcut(
    caller_label: &str,
    registered: &[String],
    payload: &WebPaneForwardedKey,
    is_mac: bool,
    gate: &mut shortcut_proof::ShortcutProofGate,
    now: u64,
    intervals: &input_activity::InputIntervals,
) -> Result<(), ShortcutForwardingDenial> {
    validate_forwarded_shortcut(caller_label, registered, payload, is_mac)
        .map_err(|_| ShortcutForwardingDenial::Rejected)?;
    let mut waiting_for_reply = false;
    if !gate.accepts(payload, now, |pressed| {
        let blocked = intervals.blocks(caller_label, pressed, now);
        waiting_for_reply = blocked && intervals.waiting_for_reply(caller_label);
        blocked
    }) {
        return Err(if waiting_for_reply {
            ShortcutForwardingDenial::AwaitingReply
        } else {
            ShortcutForwardingDenial::Rejected
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn webpane_forward_shortcut(
    caller: Webview,
    ipc: crate::ipc_caller::IpcCaller,
    payload: Option<serde_json::Value>,
) -> Result<(), String> {
    let Ok(payload) = serde_json::from_value::<WebPaneForwardedKey>(payload.unwrap_or_default()) else {
        ipc.log_denied();
        return Ok(());
    };
    let target = tauri::EventTarget::Webview { label: caller.window().label().to_owned() };
    let result = (|| {
        if !open_presets().contains_key(caller.label()) {
            return Err(ShortcutForwardingDenial::Rejected);
        }
        {
            let now = input_activity::unix_millis();
            let registered = shortcut_registry().get(caller.label())
                .ok_or(ShortcutForwardingDenial::Rejected)?;
            let proof = shortcut_proofs().get(caller.label())
                .ok_or(ShortcutForwardingDenial::Rejected)?;
            let mut gate = proof.lock().map_err(|_| ShortcutForwardingDenial::Rejected)?;
            authorize_forwarded_shortcut(
                caller.label(), &registered, &payload, cfg!(target_os = "macos"), &mut gate, now,
                &input_activity::activity_at(now),
            )?;
        }
        // The fixed events go only to the primary webview owning this child.
        caller.app_handle().emit_to(target.clone(), WEB_PANE_KEYDOWN_EVENT, &payload)
            .map_err(|_| ShortcutForwardingDenial::Rejected)
    })();
    if let Err(reason) = result {
        ipc.log_denied();
        if reason == ShortcutForwardingDenial::AwaitingReply {
            let _ = caller.app_handle().emit_to(target, WEB_PANE_SHORTCUT_WAITING_EVENT, &payload.tab_id);
        }
    }
    Ok(())
}

fn shortcut_initialization_script(
    tab_id: &str,
    shortcuts: &[String],
    proof_key: &str,
) -> Result<String, String> {
    let tab_id = serde_json::to_string(tab_id)
        .map_err(|error| format!("failed to serialize web pane tab id: {error}"))?;
    let shortcuts = serde_json::to_string(shortcuts)
        .map_err(|error| format!("failed to serialize web pane shortcuts: {error}"))?;
    let state_name = serde_json::to_string(WEB_PANE_SHORTCUT_STATE)
        .map_err(|error| format!("failed to serialize web pane shortcut state: {error}"))?;
    let proof_key = serde_json::to_string(proof_key)
        .map_err(|_| "failed to serialize web pane shortcut proof key".to_string())?;
    let hmac = include_str!("webpane_hmac.js").trim();
    Ok(format!(
        r#"(() => {{
  const stateName = {state_name};
  const state = {{ shortcuts: new Set({shortcuts}) }};
  const tabId = {tab_id};
  const sign = ({hmac})({proof_key});
  const dateNow = Date.now;
  const random = crypto.getRandomValues.bind(crypto);
  const call = (method) => Function.prototype.call.bind(method);
  const get = (prototype, name) => call(Object.getOwnPropertyDescriptor(prototype, name).get);
  const nativeKey = KeyboardEvent.prototype;
  const wasPrevented = get(Event.prototype, "defaultPrevented");
  const key = get(nativeKey, "key");
  const code = get(nativeKey, "code");
  const location = get(nativeKey, "location");
  const ctrl = get(nativeKey, "ctrlKey");
  const alt = get(nativeKey, "altKey");
  const shift = get(nativeKey, "shiftKey");
  const meta = get(nativeKey, "metaKey");
  const repeat = get(nativeKey, "repeat");
  const composing = get(nativeKey, "isComposing");
  const keyCode = get(nativeKey, "keyCode");
  const preventDefault = call(Event.prototype.preventDefault);
  const stopImmediately = call(Event.prototype.stopImmediatePropagation);
  const lowercase = call(String.prototype.toLowerCase);
  const has = call(state.shortcuts.has);
  const ipc = window.__TAURI_INTERNALS__;
  const invoke = ipc.invoke.bind(ipc);
  const then = call(Promise.prototype.then);
  const ignore = () => undefined;
  const bytes = random(new Uint8Array(16));
  const digits = "0123456789abcdef";
  let documentNonce = "";
  for (let i = 0; i < 16; i++) {{
    documentNonce += digits[bytes[i] >>> 4] + digits[bytes[i] & 15];
  }}
  let sequence = 0;

  Object.defineProperty(window, stateName, {{ value: state, configurable: false, enumerable: false }});
  document.addEventListener("keydown", (nativeEvent) => {{
    const event = nativeEvent.isTrusted ? {{
      isTrusted: true,
      defaultPrevented: wasPrevented(nativeEvent),
      isComposing: composing(nativeEvent),
      keyCode: keyCode(nativeEvent),
      key: key(nativeEvent),
      code: code(nativeEvent),
      location: location(nativeEvent),
      ctrlKey: ctrl(nativeEvent),
      altKey: alt(nativeEvent),
      shiftKey: shift(nativeEvent),
      metaKey: meta(nativeEvent),
      repeat: repeat(nativeEvent),
    }} : {{ isTrusted: false }};
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.key === "Process" || event.keyCode === 229) return;
    const pressedAt = dateNow();
    let normalized = lowercase(event.key);
    if (normalized === " ") normalized = "space";
    if (normalized === "esc") normalized = "escape";
    if (normalized === "control" || normalized === "alt" || normalized === "shift" || normalized === "meta") return;
    const shortcut = (event.ctrlKey ? "ctrl+" : "") + (event.altKey ? "alt+" : "")
      + (event.shiftKey ? "shift+" : "") + (event.metaKey ? "meta+" : "") + normalized;
    try {{
      if (!has(state.shortcuts, shortcut)) return;
    }} catch {{
      // A document may have replaced its local copy of the registration.
      return;
    }}
    preventDefault(nativeEvent);
    stopImmediately(nativeEvent);
    sequence += 1;
    const message = documentNonce + "\n" + sequence + "\n" + pressedAt + "\n"
      + tabId + "\n" + event.key + "\n" + event.code + "\n" + event.location + "\n"
      + event.ctrlKey + "\n" + event.altKey + "\n" + event.shiftKey + "\n" + event.metaKey + "\n"
      + event.repeat + "\n" + event.isComposing;
    const proof = {{ document: documentNonce, sequence, pressedAt, mac: sign(message) }};
    void then(invoke("webpane_forward_shortcut", {{
      payload: {{
        tabId,
        key: event.key,
        code: event.code,
        location: event.location,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        repeat: event.repeat,
        isComposing: event.isComposing,
        proof,
      }}
    }}), ignore, ignore);
  }}, true);
}})();"#,
    ))
}

fn shortcut_update_script(shortcuts: &[String]) -> Result<String, String> {
    let shortcuts = serde_json::to_string(shortcuts)
        .map_err(|error| format!("failed to serialize web pane shortcuts: {error}"))?;
    let state_name = serde_json::to_string(WEB_PANE_SHORTCUT_STATE)
        .map_err(|error| format!("failed to serialize web pane shortcut state: {error}"))?;
    Ok(format!(
        r#"(() => {{
  const state = window[{state_name}];
  if (state) state.shortcuts = new Set({shortcuts});
}})();"#,
    ))
}


// Keep backend updates and restore-script queueing in the same map critical
// section, so a page-load snapshot cannot overwrite a later live remap.
fn update_shortcut_registration_with(
    label: &str,
    shortcuts: Vec<String>,
    apply: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let script = shortcut_update_script(&shortcuts)?;
    let mut registered = shortcut_registry().entry(label.to_string()).or_default();
    apply(&script)?;
    *registered = shortcuts;
    Ok(())
}

fn restore_shortcut_registration_with(
    label: &str,
    apply: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let Some(registered) = shortcut_registry().get(label) else { return Ok(()); };
    apply(&shortcut_update_script(&registered)?)
}

fn update_shortcut_registration(webview: &Webview, shortcuts: Vec<String>) -> Result<(), String> {
    update_shortcut_registration_with(webview.label(), shortcuts, |script| {
        webview.eval(script).map_err(|error| format!("failed to update web pane shortcuts: {error}"))
    })
}

fn restore_shortcut_registration(webview: &Webview) -> Result<(), String> {
    restore_shortcut_registration_with(webview.label(), |script| {
        webview.eval(script).map_err(|error| format!("failed to restore web pane shortcuts: {error}"))
    })
}

fn composer_push_script(
    preset: WebPanePreset,
    request_id: &str,
    text: Option<&str>,
    submit: bool,
) -> Result<String, String> {
    let composer = preset.composer.ok_or_else(|| {
        format!(
            "web pane push is not wired for {}: it has no composer selector",
            preset.label
        )
    })?;
    if text.is_none() && !submit {
        return Err("web pane push requires text or submit=true".to_string());
    }
    if let Some(text) = text {
        if text.len() > WEB_PANE_MAX_TEXT_BYTES {
            return Err(format!(
                "web pane text exceeds the {WEB_PANE_MAX_TEXT_BYTES}-byte limit"
            ));
        }
    }

    let request_id = serde_json::to_string(request_id)
        .map_err(|error| format!("failed to serialize web pane push request: {error}"))?;
    let service = serde_json::to_string(preset.label)
        .map_err(|error| format!("failed to serialize web pane service label: {error}"))?;
    let composer_selector = serde_json::to_string(composer.selector)
        .map_err(|error| format!("failed to serialize web pane composer selector: {error}"))?;
    let submit_selector = serde_json::to_string(composer.submit_selector)
        .map_err(|error| format!("failed to serialize web pane submit selector: {error}"))?;
    let insert_script = match text {
        Some(text) => {
            let text = serde_json::to_string(text)
                .map_err(|error| format!("failed to serialize web pane text: {error}"))?;
            format!(
                r#"const text = {text};
    composer.focus();
    if (composer instanceof HTMLTextAreaElement) {{
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setter) throw new Error(service + " composer value setter is unavailable");
      setter.call(composer, text);
      composer.dispatchEvent(new InputEvent("input", {{
        bubbles: true,
        inputType: "insertText",
        data: text
      }}));
    }} else {{
      // A rich-text composer (ChatGPT and Grok are ProseMirror) owns its DOM and
      // rebuilds its document from what it observes. Assigning textContent asks it
      // to adopt a node it did not create, which it can refuse outright: the text
      // is then visible on screen while the editor state stays empty, so no send
      // button ever renders. Measured 2026-09-10 on ChatGPT with a brief whose
      // last line was a Markdown code fence -- push reported success and the send
      // never became possible. Insert the way a keystroke does instead, and keep
      // the assignment only as a fallback for editors that refuse execCommand.
      const range = document.createRange();
      range.selectNodeContents(composer);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      let inserted = false;
      try {{ inserted = document.execCommand("insertText", false, text); }} catch (_) {{}}
      if (!inserted) {{
        composer.textContent = text;
        composer.dispatchEvent(new InputEvent("input", {{
          bubbles: true,
          inputType: "insertText",
          data: text
        }}));
      }}
    }}"#,
            )
        }
        None => "composer.focus();".to_string(),
    };
    let submit_script = if submit {
        // The send button is rendered by the page's framework after the
        // input event (Angular / React change detection), and it only exists
        // once the composer holds text. Poll for it briefly instead of
        // reading the DOM on the next tick (2026-09-07: Gemini's button was not
        // there yet at setTimeout(0)).
        r#"const findSubmit = () => {
      const candidate = document.querySelector(submitSelector)
        ?? composer.closest("form")?.querySelector('button[type="submit"]');
      return candidate instanceof HTMLButtonElement ? candidate : null;
    };
    let attempts = 0;
    const trySubmit = () => {
      try {
        const submitButton = findSubmit();
        if (!submitButton || submitButton.disabled) {
          attempts += 1;
          if (attempts < 30) {
            window.setTimeout(trySubmit, 100);
            return;
          }
          throw new Error(service + (submitButton ? " submit button is disabled" : " submit button was not found"));
        }
        submitButton.click();
        finish({ ok: true });
      } catch (error) {
        fail(error);
      }
    };
    window.setTimeout(trySubmit, 0);"#
    } else {
        "finish({ ok: true });"
    };

    Ok(format!(
        r##"(() => {{
  const requestId = {request_id};
  const service = {service};
  const composerSelector = {composer_selector};
  const submitSelector = {submit_selector};
  const finish = (payload) => {{
    void window.__TAURI_INTERNALS__.invoke("webpane_push_result", {{
      requestId,
      ok: payload.ok,
      error: payload.error ?? null
    }})
      .catch(() => undefined);
  }};
  const fail = (error) => finish({{
    ok: false,
    error: error instanceof Error ? error.message : String(error)
  }});
  try {{
    const composer = document.querySelector(composerSelector);
    if (!(composer instanceof HTMLElement)) {{
      throw new Error(service + " composer " + composerSelector + " was not found");
    }}
    {insert_script}
    {submit_script}
  }} catch (error) {{
    fail(error);
  }}
}})();"##,
    ))
}

fn set_webview_bounds(webview: &tauri::Webview, bounds: WebPaneBounds) -> Result<(), String> {
    let bounds = bounds.validate()?;
    webview
        .set_position(LogicalPosition::new(bounds.x, bounds.y))
        .map_err(|error| format!("failed to position web pane: {error}"))?;
    webview
        .set_size(LogicalSize::new(bounds.width, bounds.height))
        .map_err(|error| format!("failed to size web pane: {error}"))?;
    Ok(())
}

/// What the operator can ask for, which is not the whole registry.
///
/// This is the only route the presets take to the frontend -- the launcher
/// rows, `web.open` and the status bar all read this one list -- so filtering
/// here is what keeps an internal preset out of every surface at once, instead
/// of each surface having to remember to skip it. Panes for an internal preset
/// are still built normally: `webpane_create` resolves it by id.
fn launchable_presets() -> Vec<WebPanePreset> {
    WEB_PANE_PRESETS
        .iter()
        .copied()
        .filter(|preset| preset.launchable)
        .collect()
}

#[tauri::command]
pub async fn webpane_list_presets() -> Vec<WebPanePreset> {
    launchable_presets()
}

#[tauri::command]
pub async fn webpane_create(
    window: Window,
    app: AppHandle,
    tab_id: String,
    preset_id: String,
    bounds: WebPaneBounds,
    forwarded_shortcuts: Vec<String>,
    visible: Option<bool>,
    initial_url: Option<String>,
) -> Result<String, String> {
    crate::perf_timeline::mark("webpane.create.enter", Some(&tab_id));
    let label = webview_label(&tab_id)?;
    let bounds = bounds.validate()?;
    let forwarded_shortcuts = validate_forwarded_shortcuts(forwarded_shortcuts)?;
    let preset = preset_by_id(&preset_id)?;
    let url = initial_webpane_url(preset, initial_url.as_deref())?;
    // A disconnected volume must not hold up creation or teardown of other panes.
    let document = preview_document(preset, &url).await;
    let _lifecycle = WEB_PANE_LIFECYCLE.lock().await;

    if let Some(webview) = app.get_webview(&label) {
        if webview.window().label() != window.label() {
            return Err(format!(
                "web pane {tab_id} is attached to a different window"
            ));
        }
        // Re-assert the mapping: a sign-in run drops it while the webview is
        // being torn down, and push needs to know the service either way.
        if (preset.id == "preview") != preview_asset_url(&label).is_some() {
            return Err("changing the web pane type requires a new webview".into());
        }
        if open_presets().get(&label).is_none_or(|entry| entry.id != preset.id) {
            open_presets().insert(label.clone(), OpenPreset::new(preset.id));
        }
        update_shortcut_registration(&webview, forwarded_shortcuts.clone())?;
        if visible == Some(false) {
            park_webview(&webview)?;
        } else {
            set_webview_bounds(&webview, bounds)?;
            webview
                .show()
                .map_err(|error| format!("failed to show web pane: {error}"))?;
        }
        return Ok(label);
    }

    let local_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("failed to resolve local app data directory: {error}"))?;
    let profile_dir = profile_directory(
        crate::test_profile::app_data_dir_from(local_data_dir),
        preset,
    )?;
    std::fs::create_dir_all(&profile_dir)
        .map_err(|error| format!("failed to create web pane profile directory: {error}"))?;
    let profile_dir = normalize_profile_directory(&profile_dir)?;
    let page_load_app = app.clone();
    let page_load_tab_id = tab_id.clone();
    let new_window_app = app.clone();
    let new_window_label = label.clone();
    let download_tab_id = tab_id.clone();
    let preview_click_gate = Arc::new(Mutex::new(preview_links::ClickGate::new()));
    let preview_click_script = if preset.id == "preview" {
        preview_click_gate.lock().map_err(|_| "preview click gate failed")?.script()
    } else {
        String::new()
    };
    let operator_focus_gate = Mutex::new(operator_focus::OperatorFocusGate::new());
    let operator_focus_script = if preset.id == "browser" {
        operator_focus_gate.lock().map_err(|_| "operator focus gate failed")?.script()
    } else {
        String::new()
    };
    let operator_focus_tab = tab_id.clone();
    let operator_focus_label = label.clone();
    let operator_focus_owner = window.label().to_string();
    let shortcut_key = input_proof::new_key();
    let shortcut_script = shortcut_initialization_script(&tab_id, &forwarded_shortcuts, &shortcut_key)?;
    let navigation_app = app.clone();
    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(url.clone()))
        .focused(false)
        .data_directory(profile_dir)
        .initialization_script(automation_initialization_script(preset.id == "browser")?)
        .initialization_script(preview_click_script)
        .initialization_script(operator_focus_script)
        .on_navigation(move |url| {
            if url.host_str() == Some(operator_focus::REQUEST_HOST) {
                use operator_focus::OperatorFocusDecision;
                let now_ms = input_activity::unix_millis();
                let decision = operator_focus_gate.lock().ok().map(|mut gate| {
                    operator_focus::operator_focus_decision(
                        &mut gate, url, preset.id, &operator_focus_label, now_ms,
                        std::time::Instant::now(), &operator_focus::automation_touches(),
                    )
                });
                let Some(decision @ (OperatorFocusDecision::Focus(_)
                    | OperatorFocusDecision::AutomationRefused)) = decision else { return false };
                let app = navigation_app.clone();
                let owner = operator_focus_owner.clone();
                let tab_id = operator_focus_tab.clone();
                tauri::async_runtime::spawn(async move {
                    operator_focus::emit_request(&app, owner, tab_id, decision);
                });
                return false;
            }
            // A preview must stay on its local document even during sign-in redirects.
            if preset.id == "preview" {
                let click = preview_click_gate.lock().ok().and_then(|mut gate| {
                    gate.consume(url, std::time::Instant::now())
                });
                if let Some(result) = click {
                    match result {
                        Ok(target) => {
                            let app = navigation_app.clone();
                            tauri::async_runtime::spawn(async move {
                                if let Err(error) = preview_links::open(app, target).await {
                                    eprintln!("[preview-link] {error}");
                                }
                            });
                        }
                        Err(error) => eprintln!("[preview-link] {error}"),
                    }
                    return false;
                }
                return url.as_str() == "about:blank"
                    || preset_keeps_url_inside_pane(preset, url);
            }
            url.as_str() == "about:blank" || allow_site_navigation(
                preset,
                url,
                || open_in_os_browser(&navigation_app, url.as_str()),
                || report_blocked_link(&navigation_app, &operator_focus_label, url),
            )
        })
        .on_download(move |_webview, event| handle_download(&download_tab_id, preset, event))
        .initialization_script(shortcut_script);
    let builder = if preset.id == "preview" {
        builder
    } else {
        builder.initialization_script_for_all_frames(BLOCKED_LINK_SCRIPT)
    };
    #[cfg(target_os = "macos")]
    let builder = {
        let identifier = macos_data_store_identifier(preset.profile_dir);
        eprintln!(
            "[web-pane] macOS data store profile={} identifier={}",
            preset.profile_dir,
            hex::encode(identifier)
        );
        // Tauri forwards this to wry's WebViewBuilderExtDarwin. wry selects the
        // custom store on macOS 14+ and its default store on older macOS.
        builder.data_store_identifier(identifier)
    };
    let builder = if preset.id == "browser" {
        let title_tab_id = tab_id.clone();
        builder.on_document_title_changed(move |webview, title| {
            if let Ok(url) = webview.url() {
                emit_browser_title(&webview, &title_tab_id, &url, &title);
            }
        })
    } else {
        builder
    };
    let builder = builder
        .on_page_load(move |webview, payload| {
            if preset.id == "browser" && matches!(payload.event(), PageLoadEvent::Started) {
                emit_browser_title(&webview, &page_load_tab_id, payload.url(), "");
            }
            // Every new document runs creation-time initialization. Reapply the
            // authoritative current set, including blank and preview documents.
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if restore_shortcut_registration(&webview).is_err() {
                    crate::diag::warn("web-pane-shortcuts", &format!(
                        "webview={:?} registration=restore-failed", webview.label()
                    ));
                }
            }
            if payload.url().as_str() != "about:blank" {
                match payload.event() {
                    PageLoadEvent::Started => {
                        crate::perf_timeline::mark("webpane.load.started", Some(&page_load_tab_id))
                    }
                    PageLoadEvent::Finished => {
                        crate::perf_timeline::mark("webpane.load.finished", Some(&page_load_tab_id))
                    }
                }
            }
            // Started fires for redirects too. Only a completed top-level URL
            // is allowed to become the status bar's signed-in/out state.
            #[cfg(target_os = "macos")]
            if !page_load_reports_status(payload.event()) {
                return;
            }
            let url = payload.url().to_string();
            let _ = page_load_app.emit(
                WEB_PANE_URL_EVENT,
                WebPaneUrlPayload {
                    tab_id: page_load_tab_id.clone(),
                    preset_id: preset.id.to_string(),
                    signed_out: url_looks_signed_out(preset, &url),
                    url,
                },
            );
        })
        // Without a handler wry answers every window.open with SetHandled(true),
        // which is why "continue with Google" did nothing at all: the OAuth
        // popup was swallowed before it could be refused or shown.
        .on_new_window(move |url, _features| {
            // Only the private trusted-click transport opens preview links.
            // A script's window.open, including one during a click, is denied.
            if preset.id == "preview" {
                return NewWindowResponse::Deny;
            }
            // Browser popups follow the same link policy as clicks in the current tab.
            if preset.id == "browser" {
                if allow_site_navigation(
                    preset,
                    &url,
                    || open_in_os_browser(&new_window_app, url.as_str()),
                    || report_blocked_link(&new_window_app, &new_window_label, &url),
                ) {
                    if let Some(webview) = new_window_app.get_webview(&new_window_label) {
                        let _ = webview.navigate(url);
                    }
                }
                return NewWindowResponse::Deny;
            }
            if preset_keeps_url_inside_pane(preset, &url) {
                return NewWindowResponse::Allow;
            }
            if !open_in_os_browser(&new_window_app, url.as_str()) {
                report_blocked_link(&new_window_app, &new_window_label, &url);
            }
            NewWindowResponse::Deny
        });
    let creation_start = std::time::Instant::now();
    let created = create_with_preset(&label, preset, document, |scripts_disabled| {
        // Both native backends register the app's document-start scripts separately.
        let builder = if scripts_disabled { builder.disable_javascript() } else { builder };
        window.add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
    });
    crate::watchdog::record_webview_creation(
        window.label(), &label, creation_start.elapsed(), created.is_ok(),
    );
    let webview = created.map_err(|error| format!("failed to create web pane: {error}"))?;
    #[cfg(windows)]
    {
        crate::watchdog::register_process_failed(&webview);
        if preset.id != "preview" {
            watch_frame_navigation(&webview);
        }
    }
    #[cfg(target_os = "macos")]
    crate::watchdog::register_mac_process_failed(&webview);
    crate::perf_timeline::mark("webpane.child.created", Some(&tab_id));
    shortcut_proofs().insert(label.clone(), Mutex::new(shortcut_proof::ShortcutProofGate::with_key(shortcut_key)));
    shortcut_registry().insert(label.clone(), forwarded_shortcuts.clone());
    if visible == Some(false) {
        park_webview(&webview)?;
        crate::perf_timeline::mark("webpane.child.parked", Some(&tab_id));
    } else {
        webview
            .show()
            .map_err(|error| format!("failed to show web pane: {error}"))?;
        crate::perf_timeline::mark("webpane.child.shown", Some(&tab_id));
    }
    Ok(label)
}

fn preview_link_recording_enabled(profile_active: bool, value: Option<&str>) -> bool {
    profile_active && value == Some("1")
}

/// Never enabled by an environment variable alone in a production instance.
/// Recording failures are returned so callers fail closed instead of opening a window.
fn record_preview_link(kind: &str, target: &str) -> Result<bool, String> {
    if !preview_link_recording_enabled(
        crate::test_profile::is_active(),
        std::env::var("MYCMUX_PREVIEW_LINK_RECORD").ok().as_deref(),
    ) {
        return Ok(false);
    }
    use std::io::Write;
    let path = crate::test_profile::runtime_dir()?.join("preview-link-opens.jsonl");
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path)
        .map_err(|error| format!("preview link recorder: {error}"))?;
    let line = serde_json::to_string(&serde_json::json!({ "kind": kind, "target": target }))
        .map_err(|error| error.to_string())?;
    writeln!(file, "{line}").map_err(|error| format!("preview link recorder: {error}"))?;
    Ok(true)
}

// WebView2 can discard file links before either navigation callback runs.
// Frames relay only a fixed refusal signal, never a destination or an open request.
const BLOCKED_LINK_HOST: &str = "mycmux-blocked-link.invalid";
const BLOCKED_LINK_SCRIPT: &str = r#"
(() => {
  const main = window === window.top;
  const notify = kind => window.location.assign("https://mycmux-blocked-link.invalid/" + kind);
  if (main) {
    window.addEventListener("message", event => {
      if (event.data === "mycmux:blocked-file") notify("file");
      if (event.data === "mycmux:blocked-other") notify("other");
    }, true);
  }
  const check = event => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== (event.type === "click" ? 0 : 1)) return;
    const link = event.composedPath().find(node => node.matches?.("a[href], area[href]"));
    const protocol = link?.protocol;
    if (!protocol || /^(https?|mailto|about|blob|data|javascript):$/.test(protocol)) return;
    if (main && protocol !== "file:") return;
    event.preventDefault();
    if (main) notify("file");
    else window.top.postMessage(protocol === "file:" ? "mycmux:blocked-file" : "mycmux:blocked-other", "*");
  };
  window.addEventListener("click", check, true);
  window.addEventListener("auxclick", check, true);
})();
"#;

#[cfg(any(windows, test))]
fn blocked_frame_link(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    (!service_navigation_allowed(&url)).then_some(url)
}

// Wry registers NavigationStarting only for the top-level document. A frame
// can also navigate via its src or a form, without a click inside it.
#[cfg(windows)]
fn watch_frame_navigation(webview: &Webview) {
    let app = webview.app_handle().clone();
    let label = webview.label().to_owned();
    let _ = webview.with_webview(move |platform| {
        let handler = webview2_com::NavigationStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut uri = windows_webview2::core::PWSTR::null();
            unsafe { args.Uri(&mut uri)? };
            if let Some(url) = blocked_frame_link(&webview2_com::take_pwstr(uri)) {
                unsafe { args.SetCancel(true)? };
                report_blocked_link(&app, &label, &url);
            }
            Ok(())
        }));
        let mut token = 0;
        let registered = unsafe {
            platform.controller().CoreWebView2()
                .and_then(|core| core.add_FrameNavigationStarting(&handler, &mut token))
        };
        if registered.is_err() {
            crate::diag::warn("web-pane-link", "frame listener unavailable");
        }
    });
}

fn allowed_external_scheme(scheme: &str) -> bool {
    matches!(scheme, "http" | "https" | "mailto")
}

fn service_navigation_allowed(url: &Url) -> bool {
    // Service redirects can cross hosts. In-document URLs stay in the webview.
    allowed_external_scheme(url.scheme())
        || matches!(url.scheme(), "blob" | "data")
        || (url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc"))
}

fn allow_site_navigation(
    preset: WebPanePreset,
    url: &Url,
    open_mail: impl FnOnce() -> bool,
    report_blocked: impl FnOnce(),
) -> bool {
    if url.host_str() == Some(BLOCKED_LINK_HOST) {
        report_blocked();
        return false;
    }
    // Webviews differ in how they handle mail links. Hand them off exactly once.
    if url.scheme() == "mailto" {
        if !open_mail() {
            report_blocked();
        }
        return false;
    }
    let allowed = if preset.id == "browser" {
        preset_keeps_url_inside_pane(preset, url)
    } else {
        service_navigation_allowed(url)
    };
    if !allowed && !allowed_external_scheme(url.scheme()) {
        report_blocked();
    }
    allowed
}

fn blocked_link_kind(url: &Url) -> &str {
    if url.host_str() == Some(BLOCKED_LINK_HOST) {
        return if url.path() == "/file" { "file" } else { "other" };
    }
    // A custom scheme can itself contain arbitrary site-provided text.
    match url.scheme() {
        kind @ ("http" | "https" | "mailto" | "file" | "ms-settings"
            | "about" | "blob" | "data" | "javascript") => kind,
        _ => "other",
    }
}

fn report_blocked_link(app: &AppHandle, label: &str, url: &Url) {
    crate::diag::warn("web-pane-link", &format!("blocked scheme={}", blocked_link_kind(url)));
    if let Some(pane) = app.get_webview(label) {
        let target = tauri::EventTarget::Webview { label: pane.window().label().to_owned() };
        let _ = app.emit_to(target, "web-pane-link-blocked", ());
    }
}

fn os_browser_target(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    allowed_external_scheme(url.scheme()).then_some(url)
}

fn open_in_os_browser(app: &AppHandle, url: &str) -> bool {
    use tauri_plugin_shell::ShellExt;
    let Some(url) = os_browser_target(url) else {
        return false;
    };
    // tauri-plugin-opener is the un-deprecated route, but it is not installed
    // here and one call does not earn a new plugin. The shell plugin already
    // ships with the app and does the same thing.
    #[allow(deprecated)]
    let opened = app.shell().open(url.as_str(), None);
    opened.is_ok()
}

#[tauri::command]
pub async fn webpane_update(
    app: AppHandle,
    tab_id: String,
    bounds: Option<WebPaneBounds>,
    visible: bool,
    forwarded_shortcuts: Vec<String>,
    park: Option<bool>,
) -> Result<(), String> {
    crate::perf_timeline::mark("webpane.update.enter", Some(&tab_id));
    let label = webview_label(&tab_id)?;
    let webview = app
        .get_webview(&label)
        .ok_or_else(|| format!("web pane does not exist: {tab_id}"))?;
    let forwarded_shortcuts = validate_forwarded_shortcuts(forwarded_shortcuts)?;
    update_shortcut_registration(&webview, forwarded_shortcuts)?;

    if !visible {
        // A background tab keeps rendering off-screen; a plain inactive tab
        // is hidden as before.
        if park == Some(true) {
            return park_webview(&webview);
        }
        return_web_input(&webview);
        return webview
            .hide()
            .map_err(|error| format!("failed to hide web pane: {error}"));
    }

    let bounds = bounds.ok_or_else(|| "visible web pane requires bounds".to_string())?;
    set_webview_bounds(&webview, bounds)?;
    webview
        .show()
        .map_err(|error| format!("failed to show web pane: {error}"))?;
    crate::perf_timeline::mark("webpane.update.shown", Some(&tab_id));
    Ok(())
}

#[tauri::command]
pub async fn webpane_destroy(app: AppHandle, tab_id: String) -> Result<(), String> {
    let label = webview_label(&tab_id)?;
    let _lifecycle = WEB_PANE_LIFECYCLE.lock().await;
    open_presets().remove(&label);
    shortcut_registry().remove(&label);
    preview_urls().remove(&label);
    if let Ok(mut state) = download_state().lock() {
        state.records.retain(|record| record.tab_id != tab_id);
        state.reserved.retain(|_, owner| owner != &tab_id);
    }
    if let Some(webview) = app.get_webview(&label) {
        return_web_input(&webview);
        webview
            .close()
            .map_err(|error| format!("failed to destroy web pane: {error}"))?;
    }
    shortcut_proofs().remove(&label);
    #[cfg(any(windows, target_os = "macos"))]
    input_activity::forget_webview(&label);
    Ok(())
}

/// Start the platform's sign-in flow. Windows opens Edge against the pane's
/// WebView2 profile; macOS reports that WKWebView can sign in directly.
#[tauri::command]
pub async fn webpane_signin(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app: AppHandle,
    preset_id: String,
) -> Result<WebPaneSigninResult, String> {
    let preset = preset_by_id(&preset_id)?;

    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        // WKWebView uses Safari's engine and can complete Google OAuth inside
        // the pane. There is no external-profile handoff to perform on macOS.
        Ok(direct_signin_result(preset))
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = &app;
        Err("external web-pane sign-in is not supported on this platform".to_string())
    }

    #[cfg(target_os = "windows")]
    {
        webpane_signin_windows(app, preset).await
    }
}

#[cfg(target_os = "windows")]
async fn webpane_signin_windows(
    app: AppHandle,
    preset: WebPanePreset,
) -> Result<WebPaneSigninResult, String> {
    let browser = find_signin_browser()?;
    let local_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("failed to resolve local app data directory: {error}"))?;
    let profile_dir = profile_directory(
        crate::test_profile::app_data_dir_from(local_data_dir),
        preset,
    )?;
    let user_data_dir = webview2_user_data_directory(&profile_dir);
    std::fs::create_dir_all(&user_data_dir)
        .map_err(|error| format!("failed to create web pane profile directory: {error}"))?;

    // Every pane on this profile has to let go of the folder first: two browser
    // processes cannot own one user data folder.
    let closing: Vec<(String, String)> = open_presets()
        .iter()
        .filter(|entry| {
            preset_by_id(entry.id)
                .map(|other| other.profile_dir == preset.profile_dir)
                .unwrap_or(false)
        })
        .filter_map(|entry| {
            let label = entry.key().clone();
            tab_id_from_label(&label).map(|tab| (label.clone(), tab.to_string()))
        })
        .collect();
    let tab_ids: Vec<String> = closing.iter().map(|(_, tab)| tab.clone()).collect();
    for (label, _) in &closing {
        open_presets().remove(label);
        shortcut_registry().remove(label);
        // A reused webview still embeds this key. Only new creation replaces it.
        if app.get_webview(label).is_none_or(|webview| {
            return_web_input(&webview);
            webview.close().is_ok()
        }) {
            #[cfg(any(windows, target_os = "macos"))]
            input_activity::forget_webview(label);
        }
    }
    let _ = app.emit(
        WEB_PANE_SIGNIN_EVENT,
        WebPaneSigninPayload {
            profile_dir: preset.profile_dir.to_string(),
            tab_ids: tab_ids.clone(),
            state: "running",
            error: None,
        },
    );

    wait_for_profile_release(&profile_dir).await;

    let mut child = std::process::Command::new(&browser)
        .arg(format!("--user-data-dir={}", user_data_dir.display()))
        .arg("--no-first-run")
        .arg(preset.url)
        .spawn()
        .map_err(|error| {
            let message = format!("failed to start the sign-in browser: {error}");
            emit_signin_finished(&app, preset, tab_ids.clone(), Some(message.clone()));
            message
        })?;

    tokio::time::sleep(WEB_PANE_SIGNIN_LIVENESS_DELAY).await;
    if matches!(child.try_wait(), Ok(Some(_))) {
        let message = format!(
            "the sign-in browser exited immediately -- the {} profile is still held by another process. Close the {} panes (or mycmux) and try again.",
            preset.profile_dir, preset.label
        );
        emit_signin_finished(&app, preset, tab_ids.clone(), Some(message.clone()));
        return Err(message);
    }

    let finish_app = app.clone();
    let finish_tabs = tab_ids.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let error = child.wait().err().map(|error| error.to_string());
        emit_signin_finished(&finish_app, preset, finish_tabs, error);
    });

    Ok(WebPaneSigninResult {
        profile_dir: preset.profile_dir.to_string(),
        tab_ids,
        browser_path: browser.display().to_string(),
        external_signin_required: true,
    })
}

#[cfg(target_os = "windows")]
fn emit_signin_finished(
    app: &AppHandle,
    preset: WebPanePreset,
    tab_ids: Vec<String>,
    error: Option<String>,
) {
    let _ = app.emit(
        WEB_PANE_SIGNIN_EVENT,
        WebPaneSigninPayload {
            profile_dir: preset.profile_dir.to_string(),
            tab_ids,
            state: if error.is_some() {
                "failed"
            } else {
                "finished"
            },
            error,
        },
    );
}

#[cfg(target_os = "windows")]
async fn wait_for_profile_release(profile_dir: &Path) {
    let lock = profile_lock_file(profile_dir);
    let deadline = std::time::Instant::now() + WEB_PANE_PROFILE_RELEASE_TIMEOUT;
    while lock.exists() && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// The sign-in window has to be Edge: WebView2 *is* Edge, so the two write the
/// same profile format and use the same DPAPI cookie key. A different browser
/// would leave a profile WebView2 cannot read.
#[cfg(target_os = "windows")]
fn find_signin_browser() -> Result<PathBuf, String> {
    let candidates = [
        std::env::var_os("ProgramFiles(x86)"),
        std::env::var_os("ProgramFiles"),
        std::env::var_os("LOCALAPPDATA"),
    ];
    for base in candidates.into_iter().flatten() {
        let path = PathBuf::from(base)
            .join("Microsoft")
            .join("Edge")
            .join("Application")
            .join("msedge.exe");
        if path.is_file() {
            return Ok(path);
        }
    }
    Err(
        "Microsoft Edge was not found, so the sign-in window cannot be opened. WebView2 shares Edge's profile format, so the sign-in has to happen in Edge."
            .to_string(),
    )
}

#[tauri::command]
pub async fn webpane_push(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    text: Option<String>,
    submit: bool,
) -> Result<WebPanePushResult, String> {
    if caller.label() != caller.window().label() {
        return Err("webpane_push is only available to the primary app webview".to_string());
    }
    let _push_guard = WEB_PANE_PUSH_LOCK.lock().await;
    let webview = command_webview(&caller, &app, &tab_id, "webpane_push", None)?;
    let preset = composer_preset(&webview, &tab_id)?;
    let (_pending, receiver) = start_evaluation(&webview, &WEB_PANE_PUSH_RESULTS, "push", |id| {
        composer_push_script(preset, id, text.as_deref(), submit)
    })?;

    let payload = match tokio::time::timeout(WEB_PANE_PUSH_TIMEOUT, receiver).await {
        Ok(Ok(payload)) => payload,
        Ok(Err(_)) => {
            return Err("web pane push result channel closed".to_string());
        }
        Err(_) => {
            return Err("web pane push timed out waiting for the composer".to_string());
        }
    };
    if !payload.ok {
        return Err(payload
            .error
            .unwrap_or_else(|| "web pane push failed".to_string()));
    }

    Ok(WebPanePushResult {
        tab_id,
        submitted: submit,
        text_bytes: text.as_ref().map_or(0, |value| value.len()),
    })
}

#[tauri::command]
pub async fn webpane_push_result(
    caller: Webview,
    ipc: crate::ipc_caller::IpcCaller,
    request_id: String,
    ok: bool,
    error: Option<String>,
) -> Result<(), String> {
    complete_evaluation(
        &caller,
        &ipc,
        &WEB_PANE_PUSH_RESULTS,
        &request_id,
        "push",
        WebPanePushEventPayload { ok, error },
    )
}

#[tauri::command]
pub async fn webpane_read(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
) -> Result<WebPaneReadResult, String> {
    if caller.label() != caller.window().label() {
        return Err("webpane_read is only available to the primary app webview".to_string());
    }
    let _read_guard = WEB_PANE_READ_LOCK.lock().await;
    let webview = command_webview(&caller, &app, &tab_id, "webpane_read", Some(false))?;
    let preset = composer_preset(&webview, &tab_id)?;
    let (_pending, receiver) = start_evaluation(&webview, &WEB_PANE_READ_RESULTS, "read", |id| {
        read_script(preset, id)
    })?;

    let payload = match tokio::time::timeout(WEB_PANE_READ_TIMEOUT, receiver).await {
        Ok(Ok(payload)) => payload,
        Ok(Err(_)) => {
            return Err("web pane read result channel closed".to_string());
        }
        Err(_) => {
            return Err("web pane read timed out waiting for the reader".to_string());
        }
    };
    let mut result = payload?;
    result.tab_id = tab_id;
    result.preset_id = preset.id.to_string();
    result.signed_out = url_looks_signed_out(preset, &result.url);
    result.chars = result
        .turns
        .iter()
        .map(|turn| turn.text.chars().count())
        .sum();
    if serde_json::to_vec(&result)
        .map_err(|error| error.to_string())?
        .len()
        > WEB_PANE_MAX_READ_BYTES
    {
        return Err("web pane read result exceeds the 512 KB limit".to_string());
    }
    Ok(result)
}

#[tauri::command]
pub async fn webpane_read_result(
    caller: Webview,
    ipc: crate::ipc_caller::IpcCaller,
    request_id: String,
    result: Option<WebPaneReadResult>,
    error: Option<String>,
) -> Result<(), String> {
    let payload = match (result, error) {
        (_, Some(error)) => Err(error),
        (Some(result), None) => Ok(result),
        (None, None) => Err("web pane read returned no result".to_string()),
    };
    complete_evaluation(
        &caller,
        &ipc,
        &WEB_PANE_READ_RESULTS,
        &request_id,
        "read",
        payload,
    )
}

type PendingReplies<T> = OnceLock<DashMap<String, (String, tokio::sync::oneshot::Sender<T>)>>;

struct PendingEvaluation<T: Send + 'static> {
    request_id: String,
    pending: &'static PendingReplies<T>,
}
impl<T: Send + 'static> Drop for PendingEvaluation<T> {
    fn drop(&mut self) {
        self.pending
            .get_or_init(DashMap::new)
            .remove(&self.request_id);
    }
}

fn start_evaluation<T: Send + 'static>(
    webview: &Webview,
    pending: &'static PendingReplies<T>,
    kind: &str,
    make_script: impl FnOnce(&str) -> Result<String, String>,
) -> Result<(PendingEvaluation<T>, tokio::sync::oneshot::Receiver<T>), String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let script = make_script(&request_id)?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    pending
        .get_or_init(DashMap::new)
        .insert(request_id.clone(), (webview.label().to_string(), sender));
    let guard = PendingEvaluation {
        request_id,
        pending,
    };
    let evaluation = webview.eval(script);
    evaluation.map_err(|error| format!("failed to evaluate web pane {kind} script: {error}"))?;
    Ok((guard, receiver))
}


#[cfg(feature = "e2e")]
pub(crate) fn agent_wire_probe_replies(
    child: &Webview,
    parent: &Webview,
) -> ([(&'static str, serde_json::Value); 4], impl FnOnce() -> serde_json::Value) {
    use serde_json::json;
    use tauri::Listener;

    assert_eq!(crate::test_profile::name(), Some("c2b-native-probe"));
    let label = webview_label("fixture").unwrap();
    assert_eq!(child.label(), label);
    assert_eq!(parent.label(), "main");
    let inert = |_: &str| Ok("void 0".to_owned());
    let (read, mut read_reply) = start_evaluation(child, &WEB_PANE_READ_RESULTS, "read", inert).unwrap();
    let (push, mut push_reply) = start_evaluation(child, &WEB_PANE_PUSH_RESULTS, "push", inert).unwrap();
    let (eval, mut eval_reply) = start_evaluation(child, &WEB_PANE_EVAL_RESULTS, "eval", inert).unwrap();

    let key = input_proof::new_key();
    let document = uuid::Uuid::new_v4().simple().to_string();
    let pressed_at = input_activity::unix_millis();
    let message = format!("{document}\n1\n{pressed_at}\nfixture\nTab\nTab\n0\ntrue\nfalse\nfalse\nfalse\nfalse\nfalse");
    let mac = preview_links::click_mac(&key, &message);
    open_presets().insert(label.clone(), OpenPreset::new("chatgpt"));
    shortcut_registry().insert(label.clone(), vec!["ctrl+tab".into()]);
    shortcut_proofs().insert(label, Mutex::new(shortcut_proof::ShortcutProofGate::with_key(key)));
    let (send, receive) = std::sync::mpsc::channel();
    parent.listen(WEB_PANE_KEYDOWN_EVENT, move |event| {
        let value = serde_json::from_str::<serde_json::Value>(event.payload()).unwrap();
        let _ = send.send(value["code"].clone());
    });

    let commands = [
        ("webpane_forward_shortcut", json!({"payload":{
            "tabId":"fixture","key":"Tab","code":"Tab","location":0,
            "ctrlKey":true,"altKey":false,"shiftKey":false,"metaKey":false,
            "repeat":false,"isComposing":false,
            "proof":{"document":document,"sequence":1,"pressedAt":pressed_at,"mac":mac}
        }})),
        ("webpane_read_result", json!({"requestId":read.request_id,"error":"synthetic read"})),
        ("webpane_push_result", json!({"requestId":push.request_id,"ok":false,"error":"synthetic push"})),
        ("webpane_eval_result", json!({"requestId":eval.request_id,"value":"synthetic evaluation"})),
    ];
    (commands, move || {
        let _pending = (read, push, eval);
        json!({
            "shortcut":receive.try_iter().collect::<Vec<_>>(),
            "read":read_reply.try_recv().ok().and_then(Result::err),
            "push":push_reply.try_recv().ok().and_then(|reply| reply.error),
            "eval":eval_reply.try_recv().ok().and_then(Result::ok),
        })
    })
}

fn complete_evaluation<T: Send + 'static>(
    caller: &Webview,
    ipc: &crate::ipc_caller::IpcCaller,
    pending: &'static PendingReplies<T>,
    request_id: &str,
    kind: &str,
    payload: T,
) -> Result<(), String> {
    let result = complete_evaluation_for_label(caller.label(), pending, request_id, kind, payload);
    if result.is_err() { ipc.log_denied(); }
    result
}

fn complete_evaluation_for_label<T: Send + 'static>(
    caller_label: &str,
    pending: &'static PendingReplies<T>,
    request_id: &str,
    kind: &str,
    payload: T,
) -> Result<(), String> {
    let pending = pending.get_or_init(DashMap::new);
    let expected_label = pending
        .get(request_id)
        .map(|entry| entry.value().0.clone())
        .ok_or_else(|| format!("unknown web pane {kind} request"))?;
    if caller_label != expected_label {
        return Err(format!(
            "web pane {kind} result came from the wrong webview"
        ));
    }
    let (_, (_, sender)) = pending
        .remove(request_id)
        .ok_or_else(|| format!("web pane {kind} request already completed"))?;
    sender
        .send(payload)
        .map_err(|_| format!("web pane {kind} request receiver closed"))
}

fn command_webview(
    caller: &Webview,
    app: &AppHandle,
    tab_id: &str,
    command: &str,
    automation: Option<bool>,
) -> Result<Webview, String> {
    if caller.label() != caller.window().label() {
        return Err(format!(
            "{command} is only available to the primary app webview"
        ));
    }
    let label = webview_label(tab_id)?;
    operator_focus::automation_touches().record_command(&label, automation);
    let webview = app
        .get_webview(&label)
        .ok_or_else(|| format!("web pane does not exist: {tab_id}"))?;
    if webview.window().label() != caller.window().label() {
        return Err(format!(
            "{command} cannot operate a web pane in another window"
        ));
    }
    Ok(webview)
}

fn composer_preset(webview: &Webview, tab_id: &str) -> Result<WebPanePreset, String> {
    let preset = preset_for_label(webview.label())
        .ok_or_else(|| format!("web pane {tab_id} has no known preset"))?;
    let current_url = webview
        .url()
        .map_err(|error| format!("failed to read web pane URL: {error}"))?;
    let host = current_url.host_str().unwrap_or_default();
    let expected_host = composer_host(preset)?;
    if !host_matches(host, &[expected_host.as_str()]) {
        return Err(format!(
            "web pane is not on an allowed {} composer host: {host}",
            preset.label
        ));
    }
    Ok(preset)
}

#[derive(Debug)]
struct EvaluationFailure {
    message: String,
    csp_blocked: bool,
}

fn evaluation_failure(message: String, error_name: Option<&str>) -> EvaluationFailure {
    let csp_blocked = error_name == Some("EvalError")
        || message.contains("Content Security Policy")
        || message.contains("unsafe-eval");
    EvaluationFailure {
        message,
        csp_blocked,
    }
}

async fn retry_csp_failure<F, Fut>(
    result: Result<serde_json::Value, EvaluationFailure>,
    fallback: F,
) -> Result<serde_json::Value, EvaluationFailure>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, EvaluationFailure>>,
{
    match result {
        Err(error) if error.csp_blocked => fallback().await,
        result => result,
    }
}

static WEB_PANE_EVAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static WEB_PANE_EVAL_RESULTS: PendingReplies<Result<serde_json::Value, EvaluationFailure>> =
    OnceLock::new();

fn evaluation_timeout(timeout_ms: Option<u64>) -> Result<Duration, String> {
    let timeout_ms = timeout_ms.unwrap_or(5000);
    if timeout_ms > 25000 {
        return Err("web.eval timeoutMs must be <= 25000 (socket response deadline is 30s); poll again instead".to_string());
    }
    Ok(Duration::from_millis(timeout_ms))
}

fn validate_eval_script(script: &str) -> Result<(), String> {
    if script.len() > WEB_PANE_MAX_TEXT_BYTES {
        return Err("web.eval script exceeds 256 KB".to_string());
    }
    Ok(())
}

async fn evaluation_roundtrip(
    webview: &Webview,
    make_script: impl FnOnce(&str) -> Result<String, String>,
) -> Result<serde_json::Value, EvaluationFailure> {
    let (_pending, receiver) =
        start_evaluation(webview, &WEB_PANE_EVAL_RESULTS, "eval", make_script)
            .map_err(|message| evaluation_failure(message, None))?;
    receiver.await.map_err(|_| {
        evaluation_failure("web.eval failed: result channel closed".to_string(), None)
    })?
}

async fn evaluation_with_timeout<T>(
    timeout: Duration,
    fallback_started: &std::sync::atomic::AtomicBool,
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(timeout, operation).await.map_err(|_| {
        if fallback_started.load(std::sync::atomic::Ordering::Relaxed) {
            "web.eval: no reply after the CSP fallback (syntax error in the script?); the script must be a valid async function body".to_string()
        } else {
            "web.eval failed: timed out".to_string()
        }
    })?
}

async fn evaluate_webpane(
    webview: &Webview,
    timeout_ms: Option<u64>,
    fallback_script: Option<&str>,
    make_script: impl FnOnce(&str) -> Result<String, String>,
) -> Result<serde_json::Value, String> {
    let timeout = evaluation_timeout(timeout_ms)?;
    // Queueing and both CSP attempts share one deadline.
    let fallback_started = std::sync::atomic::AtomicBool::new(false);
    evaluation_with_timeout(timeout, &fallback_started, async {
        let _eval_guard = WEB_PANE_EVAL_LOCK.lock().await;
        let result = evaluation_roundtrip(webview, make_script).await;
        let result = if let Some(script) = fallback_script {
            retry_csp_failure(result, || {
                fallback_started.store(true, std::sync::atomic::Ordering::Relaxed);
                evaluation_roundtrip(webview, |id| direct_eval_script(id, script))
            })
            .await
        } else {
            result
        };
        result.map_err(|error| error.message)
    })
    .await
}

#[tauri::command]
pub async fn webpane_eval(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    script: String,
    timeout_ms: Option<u64>,
    direct: Option<bool>,
    automation: Option<bool>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", automation)?;
    validate_eval_script(&script)?;
    let direct = direct.unwrap_or(false);
    let value = evaluate_webpane(
        &webview,
        timeout_ms,
        if direct { None } else { Some(&script) },
        |id| {
            if direct {
                direct_eval_script(id, &script)
            } else {
                eval_script(id, &script)
            }
        },
    )
    .await?;
    Ok(serde_json::json!({ "tabId": tab_id, "value": value }))
}

#[tauri::command]
pub async fn webpane_eval_result(
    caller: Webview,
    ipc: crate::ipc_caller::IpcCaller,
    request_id: String,
    value: Option<serde_json::Value>,
    error: Option<String>,
    error_name: Option<String>,
) -> Result<(), String> {
    let payload = if let Some(error) = error {
        Err(evaluation_failure(
            format!("web.eval failed: {error}"),
            error_name.as_deref(),
        ))
    } else {
        let value = value.unwrap_or(serde_json::Value::Null);
        if serde_json::to_vec(&value)
            .map_err(|error| error.to_string())?
            .len()
            > WEB_PANE_MAX_READ_BYTES - 160
        {
            Err(evaluation_failure(
                "web.eval failed: result exceeds the 512 KB limit".to_string(),
                None,
            ))
        } else {
            Ok(value)
        }
    };
    complete_evaluation(
        &caller,
        &ipc,
        &WEB_PANE_EVAL_RESULTS,
        &request_id,
        "eval",
        payload,
    )
}

fn automation_initialization_script(browser: bool) -> Result<String, String> {
    let config = serde_json::to_string(&serde_json::json!({ "browser": browser }))
        .map_err(|error| error.to_string())?;
    Ok(r##"((config) => {
  if (window.__mycmux) return;
  const state = { generation: Math.floor(Math.random() * 0x100000000), refs: new Map(), lastMutationAt: Date.now(), dialogs: [] };
  Object.defineProperty(window, "__mycmux", { value: state, enumerable: false });
  let nextRef = Math.floor(Math.random() * 1e12);
  const observer = new MutationObserver(records => {
    if (records.some(r => r.type !== "attributes" || r.attributeName !== "data-mycmux-ref"))
      state.lastMutationAt = Date.now();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  const candidates = 'a[href],button,input:not([type="hidden"]),textarea,select,[contenteditable],[role],h1,h2,h3,h4,h5,h6,img[alt],summary,[tabindex]';
  const visible = el => {
    const style = getComputedStyle(el);
    return el.getClientRects().length > 0 && style.visibility !== "hidden" && Number(style.opacity) !== 0
      && !(el.tagName === "INPUT" && el.type === "hidden");
  };
  const rect = el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const role = el => {
    if (el.getAttribute("role")) return el.getAttribute("role");
    const tag = el.tagName.toLowerCase();
    if (tag === "input") return ({ checkbox: "checkbox", radio: "radio", button: "button",
      submit: "button", reset: "button" })[el.type] || "textbox";
    if (el.isContentEditable || el.getAttribute("contenteditable") === "true") return "textbox";
    return ({ a: "link", button: "button", textarea: "textbox", select: "combobox",
      img: "img", summary: "button" })[tag] || (/^h[1-6]$/.test(tag) ? "heading" : "generic");
  };
  const name = el => {
    const labelled = (el.getAttribute("aria-labelledby") || "").split(/\s+/)
      .map(id => document.getElementById(id)?.textContent || "").join(" ").trim();
    const label = [...(el.labels || [])].map(n => n.textContent || "").join(" ").trim()
      || [...document.querySelectorAll("label[for]")].filter(n => n.htmlFor === el.id && el.id)
        .map(n => n.textContent || "").join(" ").trim();
    return el.getAttribute("aria-label") || labelled || label || el.getAttribute("title")
      || el.getAttribute("placeholder") || (el.innerText || el.textContent || "").trim().slice(0, 80)
      || el.getAttribute("alt") || "";
  };
  const describe = (el, ref) => {
    const box = rect(el), tag = el.tagName.toLowerCase();
    const node = { ref, role: role(el), name: name(el), tag, rect: box,
      inViewport: box.x < innerWidth && box.y < innerHeight && box.x + box.width > 0 && box.y + box.height > 0 };
    const text = (el.innerText || el.textContent || "").trim();
    if (text) node.text = text;
    if ("value" in el) node.value = String(el.value);
    if (el.href) node.href = el.href;
    if ("checked" in el) node.checked = Boolean(el.checked);
    else if (el.hasAttribute("aria-checked")) node.checked = el.getAttribute("aria-checked") === "true";
    if ("disabled" in el || el.hasAttribute("aria-disabled"))
      node.disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
    if (/^h[1-6]$/.test(tag)) node.level = Number(tag[1]);
    else if (el.hasAttribute("aria-level")) node.level = Number(el.getAttribute("aria-level"));
    return node;
  };
  const scan = () => {
    for (const el of state.refs.values()) el.removeAttribute("data-mycmux-ref");
    state.refs.clear();
    return [...document.querySelectorAll(candidates)].filter(visible).map(el => {
      const ref = "r" + (++nextRef);
      state.refs.set(ref, el);
      el.setAttribute("data-mycmux-ref", ref);
      return describe(el, ref);
    });
  };
  const resolve = target => {
    let el;
    if (target.ref !== undefined) {
      el = state.refs.get(target.ref);
      if (!el || !el.isConnected) throw new Error("stale ref");
    } else if (target.selector !== undefined) el = document.querySelector(target.selector);
    else el = document.elementFromPoint(target.x, target.y);
    if (!(el instanceof HTMLElement)) throw new Error("target was not found");
    return el;
  };
  const prepare = target => {
    const el = resolve(target);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") throw new Error("target is disabled");
    if (target.ref !== undefined || target.selector !== undefined)
      el.scrollIntoView({ block: "center", inline: "center" });
    return el;
  };
  const targetInfo = el => ({ generation: state.generation, ...(el.getAttribute("data-mycmux-ref") ? { ref: el.getAttribute("data-mycmux-ref") } : {}), rect: rect(el) });
  state.target = ({ target, focus = false, select = false, append = false, editable = false }) => {
    const el = prepare(target);
    if (editable && (el.readOnly
      || (el instanceof HTMLInputElement && !["text","search","email","url","tel","password","number"].includes(el.type))
      || (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)
        && !el.isContentEditable && el.getAttribute("contenteditable") !== "true")))
      throw new Error("target is not a writable text field");
    if (focus) el.focus();
    let appendWithEndKey = false;
    if (append) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        try { el.setSelectionRange(el.value.length, el.value.length); }
        catch (_) { appendWithEndKey = true; }
      }
      else {
        const range = document.createRange(); range.selectNodeContents(el); range.collapse(false);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      }
    }
    if (select) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
      else {
        const range = document.createRange(); range.selectNodeContents(el);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      }
    }
    return { ...targetInfo(el), ...(appendWithEndKey ? { appendWithEndKey: true } : {}) };
  };
  const size = value => new TextEncoder().encode(JSON.stringify(value)).length;
  const bound = (result, maxBytes) => {
    if (size(result) <= maxBytes) return result;
    result.truncated = true;
    while (result.nodes?.length && size(result) > maxBytes) result.nodes.pop();
    for (const field of ["text", "title", "url"]) {
      if (typeof result[field] !== "string" || size(result) <= maxBytes) continue;
      const chars = [...result[field]];
      let low = 0, high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        result[field] = chars.slice(0, mid).join("");
        if (size(result) <= maxBytes) low = mid; else high = mid - 1;
      }
      result[field] = chars.slice(0, low).join("");
    }
    if (size(result) > maxBytes) throw new Error("maxBytes is too small for snapshot metadata");
    return result;
  };
  state.snapshot = ({ mode = "ax", maxBytes = 262144 }) => {
    if (!Number.isInteger(maxBytes) || maxBytes < 4096 || maxBytes > 524288)
      throw new Error("web.snapshot maxBytes must be between 4096 and 524288");
    const nodes = scan();
    const result = { url: location.href, title: document.title, truncated: false };
    if (mode === "text") result.text = document.body?.innerText || document.body?.textContent || "";
    else {
      result.viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
      result.nodes = nodes.slice(0, 800);
      result.truncated = nodes.length > 800;
    }
    return bound(result, maxBytes - 160);
  };
  state.find = ({ text, role: wantedRole, selector, exact = false, limit = 20 }) => {
    const nodes = scan().filter(node => {
      if (selector && !state.refs.get(node.ref).matches(selector)) return false;
      if (wantedRole && node.role !== wantedRole) return false;
      if (text !== undefined) {
        const needle = text.toLowerCase();
        return [node.name, node.text || ""].some(s => exact ? s.toLowerCase() === needle : s.toLowerCase().includes(needle));
      }
      return true;
    }).slice(0, limit);
    return { nodes };
  };
  state.click = ({ target, options = {} }) => {
    const clickCount = options.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3)
      throw new Error("web.click clickCount must be between 1 and 3");
    const el = prepare(target), info = targetInfo(el), box = info.rect;
    const button = ({ left: 0, middle: 1, right: 2 })[options.button || "left"];
    const buttons = ({ 0: 1, 1: 4, 2: 2 })[button];
    const point = { clientX: target.x ?? box.x + box.width / 2, clientY: target.y ?? box.y + box.height / 2 };
    for (let i = 1; i <= clickCount; i++) {
      const init = { bubbles: true, cancelable: true, composed: true, button, detail: i, ...point };
      const pointer = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      el.dispatchEvent(new pointer("pointerdown", { ...init, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      const down = el.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons }));
      if (down) el.focus();
      el.dispatchEvent(new pointer("pointerup", { ...init, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      el.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
      el.dispatchEvent(new MouseEvent(button === 0 ? "click" : "auxclick", { ...init, buttons: 0 }));
      if (button === 2) el.dispatchEvent(new MouseEvent("contextmenu", init));
      if (button === 0 && i === 2) el.dispatchEvent(new MouseEvent("dblclick", init));
    }
    return { target: info, trusted: false };
  };
  state.key = ({ key, code, modifiers = [], ref }) => {
    const el = ref ? prepare({ ref }) : document.activeElement || document.body;
    if (ref) el.focus();
    const init = { key, code: code || "", bubbles: true, cancelable: true, composed: true,
      ctrlKey: modifiers.includes("ctrl"), shiftKey: modifiers.includes("shift"),
      altKey: modifiers.includes("alt"), metaKey: modifiers.includes("meta") };
    for (const kind of ["keydown", "keypress", "keyup"]) el.dispatchEvent(new KeyboardEvent(kind, init));
    return { key, trusted: false };
  };
  state.type = ({ target, text, mode = "replace", submit = false }) => {
    const el = prepare(target); el.focus();
    const native = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    if (!native && !el.isContentEditable && el.getAttribute("contenteditable") !== "true")
      throw new Error("target is not editable");
    if (el.readOnly || (el instanceof HTMLInputElement && !["text","search","email","url","tel","password","number"].includes(el.type)))
      throw new Error("target is not a writable text field");
    const before = new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: text });
    if (!el.dispatchEvent(before)) throw new Error("beforeinput was cancelled");
    if (native) {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const value = mode === "append" ? el.value + text : text;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    } else {
      const range = document.createRange(); range.selectNodeContents(el);
      if (mode === "append") range.collapse(false);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const previous = el.textContent || "";
      let inserted = false;
      try { inserted = document.execCommand("insertText", false, text); } catch (_) {}
      if (!inserted) {
        el.textContent = mode === "append" ? previous + text : text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      }
    }
    if (submit) state.key({ key: "Enter", code: "Enter" });
    return { target: targetInfo(el), chars: [...text].length, submitted: submit };
  };
  state.scroll = ({ target = {}, deltaX = 0, deltaY = 600 }) => {
    let el = target.ref || target.selector ? prepare(target) : null;
    while (el) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflow + style.overflowX + style.overflowY)
        && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) break;
      el = el.parentElement;
    }
    if (el) { el.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" }); return { scrollX: el.scrollLeft, scrollY: el.scrollTop }; }
    window.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
    return { scrollX: window.scrollX, scrollY: window.scrollY };
  };
  state.upload = ({ target, files, mode = "input" }) => {
    const el = prepare(target), transfer = new DataTransfer();
    for (const file of files) {
      const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
      transfer.items.add(new File([bytes], file.name, { type: "application/octet-stream" }));
    }
    if (mode === "drop") {
      for (const kind of ["dragenter", "dragover", "drop"])
        el.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    } else {
      if (!(el instanceof HTMLInputElement) || el.type !== "file") throw new Error("target is not a file input");
      if (!el.multiple && files.length > 1) throw new Error("file input does not accept multiple files");
      el.files = transfer.files;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { files: files.map(({ name, size }) => ({ name, size })), mode, trusted: false };
  };
  state.readDialogs = ({ clear = false }) => {
    const dialogs = state.dialogs.slice();
    if (clear) state.dialogs.length = 0;
    return { dialogs };
  };
  if (config.browser) {
    const record = (kind, message) => state.dialogs.push({ kind, message: String(message ?? ""), at: new Date().toISOString() });
    window.alert = message => { record("alert", message); };
    window.confirm = message => { record("confirm", message); return true; };
    window.prompt = (message, value = "") => { record("prompt", message); return String(value); };
  }
})(__CONFIG__);"##.replace("__CONFIG__", &config))
}

fn evaluation_source(
    request_id: &str,
    script: Option<&str>,
    method: Option<&str>,
    parameters: serde_json::Value,
    execution: &str,
) -> Result<String, String> {
    let config = serde_json::to_string(&serde_json::json!({
        "requestId": request_id, "script": script, "method": method,
        "parameters": parameters, "limit": WEB_PANE_MAX_READ_BYTES - 160
    }))
    .map_err(|error| error.to_string())?;
    Ok(format!(
        r#"((config) => {{
  const reply = (value, error, errorName = null) => window.__TAURI_INTERNALS__.invoke("webpane_eval_result",
    {{ requestId: config.requestId, value, error, errorName }}).catch(() => undefined);
  void (async () => {{
    try {{
      const value = {execution};
      const json = JSON.stringify(value === undefined ? null : value);
      if (json === undefined) throw new Error("result is not JSON serializable");
      if (new TextEncoder().encode(json).length > config.limit) throw new Error("result exceeds the 512 KB limit");
      await reply(JSON.parse(json), null);
    }} catch (error) {{ await reply(null, String(error?.message || error), String(error?.name || "")); }}
  }})();
}})({config});"#
    ))
}

fn evaluation_script(
    request_id: &str,
    script: Option<&str>,
    method: Option<&str>,
    parameters: serde_json::Value,
) -> Result<String, String> {
    let execution = if method.is_some() {
        "await window.__mycmux[config.method](config.parameters)"
    } else {
        "await Object.getPrototypeOf(async function(){}).constructor(config.script)()"
    };
    evaluation_source(request_id, script, method, parameters, execution)
}

fn eval_script(request_id: &str, script: &str) -> Result<String, String> {
    validate_eval_script(script)?;
    evaluation_script(request_id, Some(script), None, serde_json::Value::Null)
}

fn direct_eval_script(request_id: &str, script: &str) -> Result<String, String> {
    validate_eval_script(script)?;
    let execution = format!("await (async () => {{\n{script}\n}})()");
    evaluation_source(request_id, None, None, serde_json::Value::Null, &execution)
}

async fn helper_result(
    webview: &Webview,
    tab_id: &str,
    make_script: impl FnOnce(&str) -> Result<String, String>,
) -> Result<serde_json::Value, String> {
    let mut value = evaluate_webpane(webview, None, None, make_script).await?;
    let result = value
        .as_object_mut()
        .ok_or_else(|| "web.eval failed: expected an object".to_string())?;
    result.insert("tabId".to_string(), serde_json::json!(tab_id));
    Ok(value)
}

#[tauri::command]
pub async fn webpane_navigate(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    url: Option<String>,
    action: Option<String>,
    automation: Option<bool>,
) -> Result<serde_json::Value, String> {
    // The sandboxed frame cannot run document scripts or invoke this itself.
    // BrowserPane forwards a trusted anchor click from the primary app view.
    if action.as_deref() == Some("preview-link") {
        if caller.label() != caller.window().label() {
            return Err("preview links require the primary app webview".into());
        }
        preview_links::throttle_primary(caller.label())?;
        let target = url.ok_or("preview link requires a URL")?;
        preview_links::open(app, target).await?;
        return Ok(serde_json::json!({ "accepted": true }));
    }
    let webview = command_webview(&caller, &app, &tab_id, "web.navigate", automation)?;
    match (url, action.as_deref()) {
        (Some(url), None) => {
            let parsed = url
                .parse::<Url>()
                .map_err(|error| format!("web.navigate invalid URL: {error}"))?;
            let preset = preset_for_label(webview.label())
                .ok_or_else(|| "web.navigate unknown preset".to_string())?;
            if !preset_keeps_url_inside_pane(preset, &parsed) {
                return Err("web.navigate URL is outside the preset's allowed hosts".to_string());
            }
            webview
                .navigate(parsed)
                .map_err(|error| format!("web.navigate failed: {error}"))?;
        }
        (None, Some("reload")) => webview
            .reload()
            .map_err(|error| format!("web.navigate failed: {error}"))?,
        (None, Some("back")) => webview
            .eval("history.back()")
            .map_err(|error| format!("web.navigate failed: {error}"))?,
        (None, Some("forward")) => webview
            .eval("history.forward()")
            .map_err(|error| format!("web.navigate failed: {error}"))?,
        _ => return Err("web.navigate requires url or action back/forward/reload".to_string()),
    }
    Ok(serde_json::json!({ "tabId": tab_id, "accepted": true }))
}

#[tauri::command]
pub async fn webpane_reload_preview(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
) -> Result<(), String> {
    // command_webview accepts the primary webview of either the main window or
    // a detached window, and refuses a caller from any other child webview.
    let webview = command_webview(&caller, &app, &tab_id, "webpane.reload_preview", Some(false))?;
    if preset_for_label(webview.label()).map(|preset| preset.id) != Some("preview") {
        return Err("webpane.reload_preview requires a document preview".to_string());
    }
    let original = preview_urls()
        .get(webview.label())
        .map(|entry| entry.value().clone())
        .ok_or_else(|| "webpane.reload_preview has no original file".to_string())?;
    // A drive can be remapped. The controller recreates the child when a
    // reload cannot reuse its creation-time JavaScript setting.
    if original.scripts_disabled != disable_document_scripts(&original.url).await {
        return Err("the preview drive changed".into());
    }
    let url = preview_reload_url(&original.url)?;
    webview
        .navigate(url)
        .map_err(|error| format!("webpane.reload_preview failed: {error}"))
}

fn validate_snapshot_max_bytes(max_bytes: usize) -> Result<(), String> {
    if !(4096..=WEB_PANE_MAX_READ_BYTES).contains(&max_bytes) {
        return Err("web.snapshot maxBytes must be between 4096 and 524288".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn webpane_snapshot(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    mode: Option<String>,
    max_bytes: Option<usize>,
) -> Result<serde_json::Value, String> {
    let mode = mode.as_deref().unwrap_or("ax");
    if !matches!(mode, "ax" | "text") {
        return Err("web.snapshot mode must be ax or text".to_string());
    }
    let max_bytes = max_bytes.unwrap_or(262144);
    validate_snapshot_max_bytes(max_bytes)?;
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", Some(false))?;
    helper_result(&webview, &tab_id, |id| {
        snapshot_script(
            id,
            serde_json::json!({ "mode": mode, "maxBytes": max_bytes }),
        )
    })
    .await
}

#[tauri::command]
pub async fn webpane_find(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    query: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", Some(false))?;
    helper_result(&webview, &tab_id, |id| find_script(id, query)).await
}

#[tauri::command]
pub async fn webpane_click(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    target: serde_json::Value,
    options: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", None)?;
    helper_result(&webview, &tab_id, |id| click_script(id, serde_json::json!({ "target": target, "options": options.unwrap_or(serde_json::json!({})) }))).await
}

#[tauri::command]
pub async fn webpane_type(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    target: serde_json::Value,
    text: String,
    mode: Option<String>,
    submit: Option<bool>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", None)?;
    let mode = mode.as_deref().unwrap_or("replace");
    if !matches!(mode, "replace" | "append") {
        return Err("web.type mode must be replace or append".to_string());
    }
    helper_result(&webview, &tab_id, |id| type_script(id, serde_json::json!({ "target": target, "text": text, "mode": mode, "submit": submit.unwrap_or(false) }))).await
}

#[tauri::command]
pub async fn webpane_key(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    key: String,
    code: Option<String>,
    modifiers: Option<Vec<String>>,
    target: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", None)?;
    helper_result(&webview, &tab_id, |id| {
        key_script(
            id,
            serde_json::json!({
                "key": key, "code": code, "modifiers": modifiers.unwrap_or_default(),
                "ref": target.and_then(|target| target.get("ref").cloned())
            }),
        )
    })
    .await
}

#[tauri::command]
pub async fn webpane_scroll(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    target: Option<serde_json::Value>,
    delta_x: Option<f64>,
    delta_y: Option<f64>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", None)?;
    helper_result(&webview, &tab_id, |id| scroll_script(id, serde_json::json!({
        "target": target.unwrap_or(serde_json::json!({})), "deltaX": delta_x.unwrap_or(0.0), "deltaY": delta_y.unwrap_or(600.0)
    }))).await
}

const WEB_PANE_MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadFile {
    name: String,
    size: u64,
    data: String,
}

fn upload_files(paths: &[String]) -> Result<Vec<UploadFile>, String> {
    if paths.is_empty() {
        return Err("web.upload paths must not be empty".to_string());
    }
    let mut total = 0_u64;
    // Validate the entire selection before reading or sending any file.
    for path in paths {
        let metadata = std::fs::metadata(path)
            .map_err(|error| format!("web.upload cannot read {path}: {error}"))?;
        if !metadata.is_file() {
            return Err(format!("web.upload path is not a file: {path}"));
        }
        total = total
            .checked_add(metadata.len())
            .ok_or_else(|| "web.upload size overflow".to_string())?;
        if total > WEB_PANE_MAX_UPLOAD_BYTES {
            return Err("web.upload files exceed the 25 MB limit".to_string());
        }
    }
    let mut files = Vec::new();
    total = 0;
    for path in paths {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .map_err(|error| format!("web.upload cannot open {path}: {error}"))?
            .take(WEB_PANE_MAX_UPLOAD_BYTES - total + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("web.upload cannot read {path}: {error}"))?;
        total += bytes.len() as u64;
        if total > WEB_PANE_MAX_UPLOAD_BYTES {
            return Err("web.upload files exceed the 25 MB limit".to_string());
        }
        let name = Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| "web.upload filename is not valid UTF-8".to_string())?
            .to_string();
        files.push(UploadFile {
            name,
            size: bytes.len() as u64,
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
        });
    }
    Ok(files)
}

#[tauri::command]
pub async fn webpane_upload(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    target: serde_json::Value,
    paths: Vec<String>,
    mode: Option<String>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.upload", None)?;
    let mode = mode.unwrap_or_else(|| "input".to_string());
    if !matches!(mode.as_str(), "input" | "drop") {
        return Err("web.upload mode must be input or drop".to_string());
    }
    let files = tauri::async_runtime::spawn_blocking(move || upload_files(&paths))
        .await
        .map_err(|error| format!("web.upload failed: {error}"))??;
    helper_result(&webview, &tab_id, |id| {
        upload_script(
            id,
            serde_json::json!({ "target": target, "files": files, "mode": mode }),
        )
    })
    .await
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadRecord {
    #[serde(skip)]
    tab_id: String,
    url: String,
    path: Option<PathBuf>,
    success: bool,
    finished_at: String,
}
#[derive(Default)]
struct DownloadState {
    records: Vec<DownloadRecord>,
    reserved: HashMap<PathBuf, String>,
}
static WEB_PANE_DOWNLOADS: OnceLock<Mutex<DownloadState>> = OnceLock::new();

fn download_state() -> &'static Mutex<DownloadState> {
    WEB_PANE_DOWNLOADS.get_or_init(|| Mutex::new(DownloadState::default()))
}

fn sanitized_download_name(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut name: String = leaf
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    name = name.trim_matches([' ', '.']).to_string();
    if name.is_empty() {
        name = "download".to_string();
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        name.insert(0, '_');
    }
    while name.len() > 180 {
        name.pop();
    }
    name.truncate(name.trim_end_matches([' ', '.']).len());
    name
}

fn download_reservation_key(path: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

fn reserve_download_path(
    directory: &Path,
    name: &str,
    tab_id: &str,
    state: &mut DownloadState,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("web.downloads cannot create directory: {error}"))?;
    let name = sanitized_download_name(name);
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    let extension = Path::new(&name).extension().and_then(|s| s.to_str());
    let mut number = 1_u64;
    loop {
        let filename = if number == 1 {
            name.clone()
        } else if let Some(extension) = extension {
            format!("{stem}-{number}.{extension}")
        } else {
            format!("{stem}-{number}")
        };
        let path = directory.join(filename);
        let key = download_reservation_key(&path);
        if !path.exists() && !state.reserved.contains_key(&key) {
            state.reserved.insert(key, tab_id.to_string());
            return Ok(path);
        }
        number += 1;
    }
}

fn download_directory(home: PathBuf, preset: WebPanePreset) -> PathBuf {
    crate::test_profile::runtime_dir_from(home)
        .join("handoff")
        .join("web")
        .join(preset.id)
        .join("downloads")
}

fn handle_download(tab_id: &str, preset: WebPanePreset, event: DownloadEvent<'_>) -> bool {
    let Ok(mut state) = download_state().lock() else {
        return false;
    };
    match event {
        DownloadEvent::Requested { destination, .. } => {
            let Some(home) = dirs::home_dir() else {
                return false;
            };
            let directory = download_directory(home, preset);
            let name = destination
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("download");
            match reserve_download_path(&directory, name, tab_id, &mut state) {
                Ok(path) => {
                    *destination = path;
                    true
                }
                Err(error) => {
                    eprintln!("[web-pane] {error}");
                    false
                }
            }
        }
        DownloadEvent::Finished { url, path, success } => {
            if let Some(path) = &path {
                state.reserved.remove(&download_reservation_key(path));
            }
            if open_presets().contains_key(&format!("web-pane-{tab_id}")) {
                state.records.push(DownloadRecord {
                    tab_id: tab_id.to_string(),
                    url: url.to_string(),
                    path,
                    success,
                    finished_at: chrono::Utc::now().to_rfc3339(),
                });
            }
            true
        }
        _ => true,
    }
}

#[tauri::command]
pub async fn webpane_downloads(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
) -> Result<serde_json::Value, String> {
    command_webview(&caller, &app, &tab_id, "web.downloads", Some(false))?;
    let state = download_state()
        .lock()
        .map_err(|_| "web.downloads lock poisoned".to_string())?;
    let downloads: Vec<_> = state
        .records
        .iter()
        .filter(|record| record.tab_id == tab_id)
        .collect();
    Ok(serde_json::json!({ "tabId": tab_id, "downloads": downloads }))
}

#[tauri::command]
pub async fn webpane_dialogs(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    clear: Option<bool>,
) -> Result<serde_json::Value, String> {
    let webview = command_webview(&caller, &app, &tab_id, "web.eval", Some(false))?;
    helper_result(&webview, &tab_id, |id| {
        dialogs_script(id, serde_json::json!({ "clear": clear.unwrap_or(false) }))
    })
    .await
}

fn snapshot_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("snapshot"), parameters)
}

fn find_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("find"), parameters)
}

fn click_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("click"), parameters)
}

fn type_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("type"), parameters)
}

fn key_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("key"), parameters)
}

fn scroll_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("scroll"), parameters)
}

fn upload_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("upload"), parameters)
}

fn dialogs_script(request_id: &str, parameters: serde_json::Value) -> Result<String, String> {
    evaluation_script(request_id, None, Some("readDialogs"), parameters)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn csp_fallback_timeout_explains_the_missing_reply_and_async_body_syntax() {
        let started = std::sync::atomic::AtomicBool::new(false);
        let result: Result<(), String> =
            evaluation_with_timeout(Duration::from_millis(1), &started, async {
                retry_csp_failure(
                    Err(evaluation_failure("blocked".into(), Some("EvalError"))),
                    || async {
                        started.store(true, std::sync::atomic::Ordering::Relaxed);
                        std::future::pending().await
                    },
                )
                .await
                .map(|_| ())
                .map_err(|error| error.message)
            })
            .await;
        assert_eq!(result.unwrap_err(), "web.eval: no reply after the CSP fallback (syntax error in the script?); the script must be a valid async function body");
    }

    #[tokio::test]
    async fn evaluation_timeout_without_csp_keeps_its_existing_message() {
        let started = std::sync::atomic::AtomicBool::new(false);
        let result: Result<(), String> =
            evaluation_with_timeout(Duration::from_millis(1), &started, std::future::pending())
                .await;
        assert_eq!(result.unwrap_err(), "web.eval failed: timed out");
        started.store(true, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(
            evaluation_with_timeout(Duration::from_secs(1), &started, async { Ok(42) })
                .await
                .unwrap(),
            42
        );
        let result: Result<(), String> =
            evaluation_with_timeout(Duration::from_secs(1), &started, async {
                Err("specific reply".to_string())
            })
            .await;
        assert_eq!(result.unwrap_err(), "specific reply");
    }

    #[tokio::test]
    async fn csp_fallback_retries_only_eval_errors_and_csp_messages() {
        for (name, message, retry) in [
            (Some("EvalError"), "blocked", true),
            (
                Some("Error"),
                "Content Security Policy rejected evaluation",
                true,
            ),
            (None, "unsafe-eval is forbidden", true),
            (Some("SyntaxError"), "Unexpected token", false),
            (Some("Error"), "ordinary error mentioning EvalError", false),
        ] {
            let calls = std::cell::Cell::new(0);
            let failure = evaluation_failure(message.to_string(), name);
            let result = retry_csp_failure(Err(failure), || async {
                calls.set(calls.get() + 1);
                Ok(serde_json::json!(42))
            })
            .await;
            assert_eq!(calls.get(), i32::from(retry));
            assert_eq!(result.is_ok(), retry);
        }
        let result = retry_csp_failure(Ok(serde_json::json!(7)), || async {
            panic!("successful evaluation must not run twice");
        })
        .await
        .unwrap();
        assert_eq!(result, 7);
        let result = retry_csp_failure(
            Err(evaluation_failure("blocked".into(), Some("EvalError"))),
            || async { Err(evaluation_failure("fallback failed".into(), None)) },
        )
        .await
        .unwrap_err();
        assert_eq!(result.message, "fallback failed");
    }

    #[test]
    fn eval_script_limits_utf8_bytes_and_embeds_csp_fallback_directly() {
        let at_limit = "\u{1f600}".repeat(65536);
        assert!(validate_eval_script(&at_limit).is_ok());
        assert_eq!(
            validate_eval_script(&(at_limit + "x")).unwrap_err(),
            "web.eval script exceeds 256 KB"
        );
        let source = "return '__CONFIG__ __EXECUTE__ </script>'; // trailing comment";
        let direct = direct_eval_script("request", source).unwrap();
        assert!(direct.contains(&format!("await (async () => {{\n{source}\n}})()")));
        assert!(!direct.contains(".constructor("));
        assert!(eval_script("request", "return 42")
            .unwrap()
            .contains(".constructor(config.script)"));
        assert!(!snapshot_script("request", serde_json::json!({}))
            .unwrap()
            .contains(".constructor("));
    }

    #[test]
    fn snapshot_budget_rejects_below_4096_and_accepts_the_boundary() {
        assert!(validate_snapshot_max_bytes(4095).is_err());
        assert!(validate_snapshot_max_bytes(4096).is_ok());
        assert!(validate_snapshot_max_bytes(524288).is_ok());
        assert!(validate_snapshot_max_bytes(524289).is_err());
    }

    #[test]
    fn download_sanitize_handles_reserved_extensions_and_truncated_suffixes() {
        for name in ["COM1.txt", "LPT1.txt", "CON.x", "AUX", "NUL", "PRN"] {
            assert_eq!(sanitized_download_name(name), format!("_{name}"));
        }
        for suffix in [".txt", " suffix"] {
            assert_eq!(
                sanitized_download_name(&("a".repeat(179) + suffix)),
                "a".repeat(179)
            );
        }
        let long_reserved = sanitized_download_name(&("CON.".to_string() + &"x".repeat(200)));
        assert!(long_reserved.starts_with("_CON."));
        assert!(long_reserved.len() <= 180);
    }

    #[test]
    fn download_reservations_fold_case_on_windows() {
        let directory =
            std::env::temp_dir().join(format!("mycmux-case-download-{}", uuid::Uuid::new_v4()));
        let mut state = DownloadState::default();
        reserve_download_path(&directory, "Report.TXT", "a", &mut state).unwrap();
        let second = reserve_download_path(&directory, "report.txt", "b", &mut state).unwrap();
        assert_eq!(
            second,
            directory.join(if cfg!(target_os = "windows") {
                "report-2.txt"
            } else {
                "report.txt"
            })
        );
        assert_eq!(state.reserved.len(), 2);
    }

    #[test]
    fn evaluation_timeout_stays_below_socket_response_deadline() {
        assert_eq!(
            evaluation_timeout(None).unwrap(),
            Duration::from_millis(5000)
        );
        assert_eq!(
            evaluation_timeout(Some(25000)).unwrap(),
            Duration::from_millis(25000)
        );
        assert_eq!(evaluation_timeout(Some(25001)).unwrap_err(), "web.eval timeoutMs must be <= 25000 (socket response deadline is 30s); poll again instead");
    }

    #[test]
    fn browser_tab_uses_title_then_host_then_the_launcher_name() {
        let browser = preset_by_id("browser").unwrap();
        assert_eq!(browser.label, "ブラウザ");
        let url = Url::parse("https://docs.example.test/guide?q=private").unwrap();
        assert_eq!(browser_tab_name(&url, "  操作の手引き  "), "操作の手引き");
        for missing in ["", "  ", url.as_str(), "docs.example.test/guide?q=private"] {
            assert_eq!(browser_tab_name(&url, missing), "docs.example.test");
        }
        let blank = initial_webpane_url(browser, None).unwrap();
        assert_eq!(browser_tab_name(&blank, "about:blank"), browser.label);
    }

    #[test]
    fn browser_titles_change_the_peer_index_without_changing_the_saved_fragment() {
        use crate::window_registry::{WindowFragment, WindowRegistry};
        use serde_json::json;
        let registry = WindowRegistry::new();
        let label = webview_label("peer-browser").unwrap();
        let source = json!({ "id": "ws", "panes": [{ "pane_id": "pane", "tabs": [{
            "tab_id": "peer-browser", "session_id": "s", "type": "web", "preset_id": "browser",
            "label": "ブラウザ", "display_name": null
        }] }] });
        let publish = |workspace| registry.publish_fragment(WindowFragment {
            window_label: "mycmux-w1".into(), workspaces: vec![workspace], ..Default::default()
        });
        let display_name = || {
            let peers = serde_json::to_value(registry.tab_index("main")).unwrap();
            peers[0]["workspaces"][0]["panes"][0]["tabs"][0]["display_name"].clone()
        };
        publish(source.clone());
        let revision = registry.revision();
        let result = create_with_preset(&label, preset_by_id("browser").unwrap(), None, |_| {
            for title in ["手引き", "次のページ"] {
                remember_browser_title(&label, title);
                assert_eq!(display_name(), title);
                let copy = registry.pane_list_fragments();
                assert_eq!(copy[0].workspaces[0]["panes"][0]["tabs"][0]["display_name"], title);
            }
            assert_eq!(registry.revision(), revision);
            assert_eq!(registry.fragment("mycmux-w1").unwrap().workspaces, vec![source.clone()]);
            let mut named = source.clone();
            named["panes"][0]["tabs"][0]["display_name"] = json!("資料");
            publish(named);
            assert_eq!(display_name(), "資料");
            let mut typed = source.clone();
            typed["panes"][0]["tabs"][0]["label_source"] = json!("user");
            publish(typed);
            assert!(display_name().is_null());
            Err::<(), _>("close fixture")
        });
        assert!(result.is_err());
        publish(source);
        assert!(display_name().is_null());
    }

    #[test]
    fn browser_url_policy_and_profile_do_not_change_service_policies() {
        let browser = preset_by_id("browser").unwrap();
        assert_eq!(browser.profile_dir, "ai");
        assert!(browser.reader.is_none() && browser.composer.is_none());
        assert!(browser.signed_out_patterns.is_empty());
        assert_eq!(
            initial_webpane_url(browser, None).unwrap().as_str(),
            "about:blank"
        );
        for url in [
            "https://example.com/x",
            "http://localhost:8000/a",
            "http://127.0.0.1:1/",
        ] {
            assert!(
                preset_keeps_url_inside_pane(browser, &url.parse().unwrap()),
                "{url}"
            );
        }
        for url in [
            "http://example.com/",
            "file:///C:/x",
            "http://localhost.evil/",
            "about:blank",
            "data:text/html,x",
        ] {
            assert!(
                !preset_keeps_url_inside_pane(browser, &url.parse().unwrap()),
                "{url}"
            );
        }
        for id in ["chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            let preset = preset_by_id(id).unwrap();
            assert!(preset_keeps_url_inside_pane(
                preset,
                &preset.url.parse().unwrap()
            ));
            assert!(preset_keeps_url_inside_pane(
                preset,
                &"https://accounts.google.com/login".parse().unwrap()
            ));
            assert!(!preset_keeps_url_inside_pane(
                preset,
                &"https://example.com/".parse().unwrap()
            ));
            assert!(!automation_initialization_script(false)
                .unwrap()
                .contains("\"browser\":true"));
        }
    }

    #[test]
    fn automation_scripts_json_encode_every_parameter_and_request() {
        let special = "quote ' \" </script>\n\u{1f600}";
        let parameters = serde_json::json!({ "text": special, "selector": special });
        for make in [
            snapshot_script,
            find_script,
            click_script,
            type_script,
            key_script,
            scroll_script,
            upload_script,
            dialogs_script,
        ] {
            let script = make(special, parameters.clone()).unwrap();
            assert!(script.contains(&serde_json::to_string(special).unwrap()));
            assert!(script.contains(&serde_json::to_string(&parameters).unwrap()));
            assert!(script.contains("webpane_eval_result"));
        }
        let script = eval_script(special, special).unwrap();
        assert!(script.contains(&serde_json::to_string(special).unwrap()));
    }

    #[test]
    fn upload_validates_missing_directories_total_size_and_encodes_bytes() {
        let directory =
            std::env::temp_dir().join(format!("mycmux-upload-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        assert!(upload_files(&[]).is_err());
        assert!(upload_files(&[directory.join("missing").to_string_lossy().into_owned()]).is_err());
        assert!(upload_files(&[directory.to_string_lossy().into_owned()])
            .unwrap_err()
            .contains("not a file"));
        let small = directory.join("input.txt");
        std::fs::write(&small, b"hello").unwrap();
        let files = upload_files(&[small.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(files[0].name, "input.txt");
        assert_eq!(files[0].size, 5);
        assert_eq!(files[0].data, "aGVsbG8=");
        let big = directory.join("big.bin");
        std::fs::File::create(&big)
            .unwrap()
            .set_len(WEB_PANE_MAX_UPLOAD_BYTES + 1)
            .unwrap();
        assert!(upload_files(&[big.to_string_lossy().into_owned()])
            .unwrap_err()
            .contains("25 MB"));
        std::fs::File::create(&big)
            .unwrap()
            .set_len(WEB_PANE_MAX_UPLOAD_BYTES)
            .unwrap();
        assert!(upload_files(&[
            big.to_string_lossy().into_owned(),
            small.to_string_lossy().into_owned()
        ])
        .unwrap_err()
        .contains("25 MB"));
    }

    #[test]
    fn profile_downloads_are_reserved_under_the_profile_only() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let preset = WEB_PANE_PRESETS[0];
        let relative = Path::new("handoff/web").join(preset.id).join("downloads");
        assert_eq!(download_directory(root.to_path_buf(), preset), root.join(".mycmux").join(&relative));
        let _profile = crate::test_profile::preview_for_test();
        let directory = download_directory(root.to_path_buf(), preset);
        let path = reserve_download_path(&directory, "report.txt", "tab", &mut DownloadState::default()).unwrap();
        assert_eq!(path, root.join(".mycmux-dev-preview").join(relative).join("report.txt"));
        assert!(directory.is_dir());
        assert!(!root.join(".mycmux").exists());
    }

    #[test]
    fn download_names_are_sanitized_and_reservations_prevent_collisions() {
        assert_eq!(
            sanitized_download_name("../bad:name?.txt "),
            "bad_name_.txt"
        );
        assert_eq!(sanitized_download_name("C:\\path\\CON.txt"), "_CON.txt");
        assert_eq!(sanitized_download_name("..."), "download");
        assert!(sanitized_download_name(&"\u{1f600}".repeat(100)).len() <= 180);
        let directory =
            std::env::temp_dir().join(format!("mycmux-download-{}", uuid::Uuid::new_v4()));
        let mut state = DownloadState::default();
        let first = reserve_download_path(&directory, "../report.txt", "a", &mut state).unwrap();
        let second = reserve_download_path(&directory, "report.txt", "b", &mut state).unwrap();
        assert_eq!(first, directory.join("report.txt"));
        assert_eq!(second, directory.join("report-2.txt"));
        std::fs::write(directory.join("report-3.txt"), b"existing").unwrap();
        assert_eq!(
            reserve_download_path(&directory, "report.txt", "a", &mut state).unwrap(),
            directory.join("report-4.txt")
        );
    }

    #[test]
    fn generated_automation_scripts_execute_against_a_real_dom_in_node() {
        use std::io::Write;
        use std::process::Stdio;
        let scripts = serde_json::json!({
            "init": automation_initialization_script(true).unwrap(),
            "serviceInit": automation_initialization_script(false).unwrap(),
            "snapshot": snapshot_script("snap", serde_json::json!({})).unwrap(),
            "click": click_script("click", serde_json::json!({"target": {"selector": "#counter"}})).unwrap(),
            "type": type_script("type", serde_json::json!({"target": {"selector": "#text"}, "text": "quote ' </script>\n\u{1f600}"})).unwrap(),
            "textarea": type_script("textarea", serde_json::json!({"target": {"selector": "#multiline"}, "text": "line one\nline two\n\u{1f600}"})).unwrap(),
            "editable": type_script("editable", serde_json::json!({"target": {"selector": "#edit"}, "text": "content\nnext\n\u{1f600}", "submit": true})).unwrap(),
            "find": find_script("find", serde_json::json!({"text": "Count", "exact": true})).unwrap(),
            "bounded": snapshot_script("bounded", serde_json::json!({"mode": "text", "maxBytes": 4096})).unwrap(),
            "undefined": eval_script("undefined", "await Promise.resolve();").unwrap(),
            "exception": eval_script("exception", "throw new Error('fixture failure')").unwrap(),
            "oversized": eval_script("oversized", "return 'x'.repeat(524288)").unwrap(),
            "dialogs": dialogs_script("dialogs", serde_json::json!({"clear": true})).unwrap(),
            "upload": upload_script("upload", serde_json::json!({"target":{"selector":"#file"}, "files":[{"name":"fixture.txt","size":5,"data":"aGVsbG8="}]})).unwrap(),
            "drop": upload_script("drop", serde_json::json!({"target":{"selector":"#drop"}, "mode":"drop", "files":[{"name":"fixture.txt","size":5,"data":"aGVsbG8="}]})).unwrap(),
            "csp": eval_script("csp", "return 42").unwrap(),
            "direct": direct_eval_script("direct", "return {value:42,marker:'__CONFIG__ __EXECUTE__'}; // comment").unwrap(),
            "syntax": eval_script("syntax", "return {").unwrap(),
        });
        let fixture = r##"
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const scripts = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const dom = new JSDOM('<h2>Heading</h2><button id="counter">Count</button><label for="text">Your text</label><input id="text"><textarea id="multiline"></textarea><a href="/next">Next</a><div id="edit" contenteditable="true"></div><input type="hidden" id="hidden"><input id="email" type="email" value="a@b.test"><input id="number" type="number" value="12"><input id="file" type="file"><div id="drop"></div><p id="long"></p>', { url: "https://example.com/", runScripts: "outside-only" });
const w = dom.window;
w.TextEncoder = TextEncoder;
w.Math.random = () => 0.25;
w.HTMLElement.prototype.getClientRects = function() { return [this.getBoundingClientRect()]; };
w.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 1, y: 2, width: 100, height: 20 });
let scrolls = 0;
w.HTMLElement.prototype.scrollIntoView = function() { scrolls++; };
w.document.elementFromPoint = () => w.document.querySelector("#counter");
const computed = w.getComputedStyle.bind(w);
w.getComputedStyle = el => { const s = computed(el); return { visibility: s.visibility, opacity: s.opacity || "1" }; };
let reply, clicks = 0, trusted, inputEvents = [], keys = [];
const uploadEvents = [], dropEvents = [];
const fileInput = w.document.querySelector("#file");
if (!w.DataTransfer) {
  w.DataTransfer = class {
    constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
  };
  let files = [];
  Object.defineProperty(fileInput, "files", { get: () => files, set: value => { files = value; } });
}
if (!w.DragEvent) w.DragEvent = class extends w.Event {
  constructor(type, init) { super(type, init); this.dataTransfer = init.dataTransfer; }
};
for (const type of ["input", "change"]) fileInput.addEventListener(type, () => uploadEvents.push(type));
for (const type of ["dragenter", "dragover", "drop"]) w.document.querySelector("#drop").addEventListener(type,
  event => dropEvents.push({ type: event.type, files: Array.from(event.dataTransfer.files, f => ({ name: f.name, size: f.size })) }));
w.__TAURI_INTERNALS__ = { invoke: async (command, payload) => { assert.equal(command, "webpane_eval_result"); reply = payload; } };
w.document.querySelector("#counter").addEventListener("click", event => { clicks++; trusted = event.isTrusted; });
w.document.querySelector("#text").addEventListener("input", event => inputEvents.push(event.data));
w.document.querySelector("#edit").addEventListener("keydown", event => keys.push(event.key));
const run = async script => { reply = undefined; w.eval(script); await new Promise(resolve => setImmediate(resolve)); assert.ok(reply); return reply; };
(async () => {
  w.eval(scripts.init);
  const generation = w.__mycmux.generation;
  assert.equal(generation, 0x40000000);
  w.Math.random = () => 0.75;
  w.eval(scripts.init);
  assert.equal(w.__mycmux.generation, generation);
  let result = await run(scripts.snapshot);
  assert.equal(result.requestId, "snap");
  assert.equal(result.error, null);
  const nodes = result.value.nodes;
  assert.ok(nodes.some(n => n.role === "heading" && n.level === 2));
  assert.ok(nodes.some(n => n.role === "link" && n.name === "Next"));
  const input = nodes.find(n => n.tag === "input");
  assert.equal(input.name, "Your text");
  assert.match(input.ref, /^r\d+$/);
  assert.equal(w.document.querySelector("#text").getAttribute("data-mycmux-ref"), input.ref);
  w.location.hash = "#same-document";
  assert.equal(w.__mycmux.target({target:{ref:input.ref}}).generation, generation);
  result = await run(scripts.click);
  assert.equal(result.error, null); assert.equal(clicks, 1); assert.equal(trusted, false);
  const scrollsBeforePoint = scrolls;
  w.__mycmux.target({ target: { x: 10, y: 10 } });
  assert.equal(scrolls, scrollsBeforePoint);
  assert.throws(() => w.__mycmux.target({ target: { selector: "#hidden" }, editable: true }), /not a writable text field/);
  result = await run(scripts.type);
  assert.equal(result.error, null);
  assert.equal(w.document.querySelector("#text").value, "quote ' </script>\u{1f600}");
  assert.equal(inputEvents[0], "quote ' </script>\n\u{1f600}");
  result = await run(scripts.textarea);
  assert.equal(result.error, null);
  assert.equal(w.document.querySelector("#multiline").value, "line one\nline two\n\u{1f600}");
  assert.equal(inputEvents.length, 1);
  result = await run(scripts.editable);
  assert.equal(result.error, null);
  assert.equal(w.document.querySelector("#edit").textContent, "content\nnext\n\u{1f600}");
  assert.deepEqual(keys, ["Enter"]);
  for (const [id, text, expected] of [["email", ".more", "a@b.test.more"], ["number", "3", "123"]]) {
    const target = {selector: "#" + id};
    assert.equal(w.__mycmux.target({target, focus:true, append:true, editable:true}).appendWithEndKey, true);
    w.__mycmux.type({target, text, mode:"append"});
    assert.equal(w.document.getElementById(id).value, expected);
  }
  for (const clickCount of [0, 4, -1, 1.5]) {
    assert.throws(() => w.__mycmux.click({target:{selector:"#counter"}, options:{clickCount}}), /between 1 and 3/);
  }
  assert.equal(clicks, 1);
  w.__mycmux.click({target:{selector:"#counter"}, options:{clickCount:3}});
  assert.equal(clicks, 4);
  result = await run(scripts.upload);
  assert.equal(result.error, null);
  assert.deepEqual(uploadEvents, ["input", "change"]);
  assert.equal(fileInput.files[0].name, "fixture.txt");
  assert.equal(fileInput.files[0].size, 5);
  const contents = await new Promise((resolve, reject) => {
    const reader = new w.FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject;
    reader.readAsText(fileInput.files[0]);
  });
  assert.equal(contents, "hello");
  result = await run(scripts.drop);
  assert.equal(result.error, null);
  assert.deepEqual(dropEvents, ["dragenter", "dragover", "drop"].map(type => ({type,files:[{name:"fixture.txt",size:5}]})));
  assert.throws(() => w.__mycmux.snapshot({maxBytes:4095}), /between 4096 and 524288/);
  result = await run(scripts.find);
  assert.equal(result.value.nodes.length, 1);
  assert.equal(result.value.nodes[0].name, "Count");
  assert.throws(() => w.__mycmux.target({target: {ref: input.ref}}), /stale ref/);
  w.document.querySelector("#long").textContent = "\u{1f600}".repeat(1000);
  result = await run(scripts.bounded);
  assert.equal(result.value.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.value)) <= 4096);
  w.document.title = "t".repeat(10000);
  dom.reconfigure({url:"https://example.com/" + "u".repeat(10000)});
  assert.ok(Buffer.byteLength(JSON.stringify(w.__mycmux.snapshot({maxBytes:4096}))) <= 4096);
  const asyncPrototype = w.eval("Object.getPrototypeOf(async function(){})");
  const constructorDescriptor = Object.getOwnPropertyDescriptor(asyncPrototype, "constructor");
  Object.defineProperty(asyncPrototype, "constructor", {
    ...constructorDescriptor, value: function() { throw new w.EvalError("blocked by policy"); }
  });
  result = await run(scripts.csp);
  assert.equal(result.errorName, "EvalError");
  result = await run(scripts.direct);
  assert.equal(result.error, null);
  assert.equal(result.value.value, 42);
  assert.equal(result.value.marker, "__CONFIG__ __EXECUTE__");
  assert.equal((await run(scripts.snapshot)).error, null);
  Object.defineProperty(asyncPrototype, "constructor", constructorDescriptor);
  assert.equal((await run(scripts.syntax)).errorName, "SyntaxError");
  assert.equal((await run(scripts.undefined)).value, null);
  assert.match((await run(scripts.exception)).error, /fixture failure/);
  assert.match((await run(scripts.oversized)).error, /512 KB/);
  w.alert("record me");
  assert.equal((await run(scripts.dialogs)).value.dialogs[0].message, "record me");
  assert.equal((await run(scripts.dialogs)).value.dialogs.length, 0);
  dom.window.close();
  const service = new JSDOM("", {runScripts: "outside-only"});
  const nativeAlert = service.window.alert;
  service.window.eval(scripts.serviceInit);
  assert.equal(service.window.alert, nativeAlert);
  service.window.close();
  const fresh = new JSDOM("", { runScripts: "outside-only" });
  fresh.window.Math.random = () => 0.75;
  fresh.window.eval(scripts.init);
  assert.equal(fresh.window.__mycmux.generation, 0xc0000000);
  assert.notEqual(fresh.window.__mycmux.generation, generation);
  assert.equal(fresh.window.confirm("confirm"), true);
  assert.equal(fresh.window.prompt("prompt", "default"), "default");
  assert.equal(fresh.window.__mycmux.dialogs.length, 2);
  fresh.window.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
"##;
        let mut child = std::process::Command::new("node")
            .arg("-e")
            .arg(fixture)
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(serde_json::to_string(&scripts).unwrap().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn readers_match_measured_services_and_scripts_include_selectors_and_request() {
        for id in ["chatgpt", "gemini", "grok"] {
            let preset = preset_by_id(id).unwrap();
            let reader = preset.reader.unwrap();
            let script = read_script(preset, "read-request-123").unwrap();
            for selector in [
                reader.assistant,
                reader.user,
                reader.generating,
                reader.composer,
            ] {
                assert!(script.contains(&serde_json::to_string(selector).unwrap()));
            }
            assert!(script.contains("read-request-123"));
            assert!(script.contains("webpane_read_result"));
            assert!(script.contains("524288"));
        }
        for id in ["claude", "notebooklm"] {
            let preset = preset_by_id(id).unwrap();
            assert!(preset.reader.is_none());
            assert!(read_script(preset, "request")
                .unwrap_err()
                .contains("no reader"));
        }
    }

    #[test]
    fn reader_script_extracts_document_order_visibility_links_and_bounds_utf8_json() {
        let script = read_script(preset_by_id("chatgpt").unwrap(), "read-fixture").unwrap();
        let fixture = r#"
const assert = require("node:assert/strict");
let reply;
global.window = { __TAURI_INTERNALS__: { invoke: (command, payload) => {
  assert.equal(command, "webpane_read_result"); reply = payload; return Promise.resolve();
}}};
global.location = { hostname: "chatgpt.com", href: "https://chatgpt.com/c/fixture" };
let nodes = [], stops = [], composer = true;
global.document = {
  title: "Fixture",
  querySelectorAll: selector => selector.includes("stop-button") ? stops : nodes,
  querySelector: () => composer ? {} : null,
};
const node = (role, text, links = []) => ({
  innerText: text, matches: selector => selector.includes(role),
  querySelectorAll: () => links.map(href => ({ href })),
});
const run = () => { SCRIPT };
nodes = [node("user", "question"), node("assistant", "old"),
         node("user", "next"), node("assistant", "answer", ["https://example.com/source"])];
stops = [{ offsetParent: null, getClientRects: () => [1] }];
run();
assert.equal(reply.requestId, "read-fixture");
assert.deepEqual(reply.result.turns.map(t => t.role), ["user", "assistant", "user", "assistant"]);
assert.equal(reply.result.lastAssistant, "answer");
assert.deepEqual(reply.result.lastAssistantLinks, ["https://example.com/source"]);
assert.equal(reply.result.generating, true);
assert.equal(reply.result.composerPresent, true);
assert.equal(reply.result.truncated, false);
stops = [{ offsetParent: null, getClientRects: () => [] }];
composer = false;
nodes = [];
run();
assert.equal(reply.result.generating, false);
assert.equal(reply.result.composerPresent, false);
assert.deepEqual(reply.result.turns, []);
assert.equal(reply.result.lastAssistant, "");
nodes = [node("user", "\u65e5".repeat(200000)), node("assistant", "latest")];
run();
assert.equal(reply.result.truncated, true);
assert.deepEqual(reply.result.turns, [{ role: "assistant", text: "latest" }]);
assert.equal(reply.result.chars, 6);
nodes = [node("assistant", "\u{1f600}".repeat(200000))];
run();
assert.equal(reply.result.truncated, true);
assert.ok(Buffer.byteLength(JSON.stringify(reply.result), "utf8") <= 512 * 1024 - 128);
assert.ok(reply.result.lastAssistant.length > 0);
assert.ok(!/[\uD800-\uDBFF]$/.test(reply.result.lastAssistant));
location.hostname = "chatgpt.com.evil.example";
run();
assert.equal(reply.result, null);
assert.match(reply.error, /host changed/);
"#;
        let output = std::process::Command::new("node")
            .arg("-e")
            .arg(fixture.replace("SCRIPT", &script))
            .output()
            .expect("Node is required by the frontend test toolchain");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn initial_url_must_stay_inside_the_preset_allowed_hosts() {
        let preset = preset_by_id("chatgpt").unwrap();
        assert_eq!(
            initial_webpane_url(preset, None).unwrap().as_str(),
            preset.url
        );
        assert_eq!(
            initial_webpane_url(preset, Some("https://chatgpt.com/c/x"))
                .unwrap()
                .as_str(),
            "https://chatgpt.com/c/x"
        );
        assert!(
            initial_webpane_url(preset, Some("https://gemini.google.com/"))
                .unwrap_err()
                .starts_with("web pane url is outside the preset's allowed hosts:")
        );
        assert!(initial_webpane_url(preset, Some("https://chatgpt.com.evil.example/")).is_err());
    }

    #[test]
    fn grok_uses_the_measured_tiptap_composer_and_submit_button() {
        let composer = preset_by_id("grok").unwrap().composer.unwrap();
        assert_eq!(
            composer.selector,
            r#"div.tiptap[role="textbox"], [data-testid="chat-input"] [role="textbox"]"#
        );
        assert_eq!(
            composer.submit_selector,
            r#"[data-testid="chat-submit"], form button[type="submit"]"#
        );
    }

    #[test]
    fn push_types_into_a_rich_text_composer_instead_of_assigning_its_text() {
        // 2026-09-10: pushing a brief whose last line was a Markdown code fence
        // into ChatGPT left the text on screen with the editor state empty, so no
        // send button rendered and the push failed with "submit button was not
        // found". ProseMirror refuses a textContent assignment it did not make.
        // Length was not the trigger: 17,000 plain characters went in fine.
        let script =
            composer_push_script(preset_by_id("chatgpt").unwrap(), "req", Some("hi"), false)
                .unwrap();
        assert!(
            script.contains(r#"document.execCommand("insertText", false, text)"#),
            "a rich-text composer has to be typed into, not assigned to"
        );
        assert!(
            script.contains("selectNodeContents(composer)"),
            "the insertion replaces the whole document, so it must select it first"
        );
        // The assignment survives only as the fallback, behind the failed insert.
        let fallback = script
            .split_once("if (!inserted)")
            .expect("textContent must be reachable only when execCommand failed")
            .1;
        assert!(fallback.contains("composer.textContent = text"));
        assert_eq!(
            script.matches("composer.textContent = text").count(),
            1,
            "exactly one textContent assignment, and it is the fallback"
        );
        // A plain <textarea> has no editor of its own, so it keeps the direct
        // value setter; that branch must survive the change.
        assert!(script.contains("HTMLTextAreaElement.prototype"));
    }

    #[test]
    fn gemini_submit_matches_the_japanese_ui_and_push_polls_for_the_button() {
        // 2026-09-07 test machine: `web.push --send` on a Japanese Gemini pane
        // failed with "submit button was not found" -- the button is
        // `プロンプトを送信`, and it is rendered after the input event.
        let composer = preset_by_id("gemini").unwrap().composer.unwrap();
        assert!(composer.submit_selector.contains("プロンプトを送信"));
        assert!(composer.submit_selector.contains("Send"));
        let script =
            composer_push_script(preset_by_id("gemini").unwrap(), "req", Some("hi"), true).unwrap();
        assert!(script.contains("trySubmit"));
        assert!(script.contains("attempts < 30"));
    }

    #[test]
    fn preset_registry_is_generic_and_resolves_every_service() {
        assert_eq!(WEB_PANE_PRESETS.len(), 8);
        for id in ["chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            let preset = preset_by_id(id).unwrap();
            assert!(!preset.label.is_empty(), "{id}");
            assert!(preset.url.starts_with("https://"), "{id}");
            assert!(
                safe_directory_component(preset.profile_dir).is_ok(),
                "{id} has an unusable profile directory"
            );
            assert!(!preset.signed_out_patterns.is_empty(), "{id}");
            assert!(!preset.allowed_hosts.is_empty(), "{id}");
            assert!(composer_host(preset).is_ok(), "{id}");
        }
        let preset = preset_by_id("chatgpt").unwrap();
        assert_eq!(preset.label, "ChatGPT");
        assert_eq!(preset.url, "https://chatgpt.com/");
        assert!(preset_by_id("missing").is_err());
    }

    #[test]
    fn google_services_share_one_profile_so_one_login_covers_them() {
        // The point of the shared folder: signing in to Google once has to be
        // enough for every service that federates through it.
        for id in ["chatgpt", "dots", "gemini", "claude", "notebooklm"] {
            assert_eq!(preset_by_id(id).unwrap().profile_dir, "google", "{id}");
        }
        // Grok signs in through X, so it keeps its own.
        assert_eq!(preset_by_id("grok").unwrap().profile_dir, "grok");
    }

    /// A document served through the asset protocol, spelled the way
    /// `convertFileSrc` spells it on Windows.
    const PREVIEW_DOCUMENT: &str = "http://asset.localhost/C%3A%2FUsers%2Fexample%2Freport.html";

    #[tokio::test]
    async fn only_native_preview_views_can_serve_assets_from_the_first_request() {
        use crate::commands::artifact::asset::Client;
        let config = tauri::utils::config::Config::default();
        let label = webview_label("asset-routing").unwrap();
        let denied = || {
            let response = Client::for_view(&label, &config).err().expect("no asset access");
            assert_eq!(response.status(), 403);
            assert!(response.body().is_empty());
        };
        denied();
        for &preset in WEB_PANE_PRESETS {
            let initial = match preset.id {
                "browser" => "http://127.0.0.1:31000/first",
                "preview" => "asset://localhost/%2FUsers/demo/report.html",
                _ => preset.url,
            };
            let url = Url::parse(initial).unwrap();
            let document = preview_document(preset, &url).await;
            let result = create_with_preset(&label, preset, document, |disabled| {
                assert!(!disabled);
                if preset.id == "preview" {
                    assert_eq!(preview_asset_url(&label).as_ref(), Some(&url));
                    assert!(Client::for_view(&label, &config).is_ok());
                } else {
                    denied();
                    // Even a stale document URL cannot grant a browser access.
                    preview_urls().insert(label.clone(), PreviewDocument {
                        url: PREVIEW_DOCUMENT.parse().unwrap(),
                        scripts_disabled: false,
                    });
                    denied();
                }
                Err::<(), _>("creation failed")
            });
            assert!(result.is_err());
            assert!(preview_asset_url(&label).is_none());
            assert!(!open_presets().contains_key(&label));
            denied();
        }
        assert!(Client::for_view("main", &config).is_ok());
        assert!(Client::for_view("mycmux-w21", &config).is_ok());
        assert!(Client::for_view("mycmux-w01", &config).is_err());
        assert!(Client::for_view("web-pane-main", &config).is_err());
        assert!(Client::for_view("unknown", &config).is_err());
    }

    #[tokio::test]
    async fn only_shared_html_disables_page_scripts_before_preview_creation() {
        let label = webview_label("preview-script-setting").unwrap();
        let preset = preset_by_id("preview").unwrap();
        for (raw, expected) in [
            ("asset://localhost/%2FVolumes/Team/report.HTML", true),
            ("asset://localhost/%2FVolumes%2FTeam%2Fdoc.htm?reload=2", true),
            ("http://asset.localhost/%2F%2Fhost%2Fshare/report.html", true),
            ("asset://localhost/%2FUsers/demo/Volumes/report.html", false),
            ("asset://localhost/%2FVolumes/Team/image.png", false),
            ("asset://localhost/%2FVolumes/Team/report.pdf", false),
            ("about:blank", false),
        ] {
            let url = initial_webpane_url(preset, Some(raw)).unwrap();
            let document = preview_document(preset, &url).await;
            let _ = create_with_preset(&label, preset, document, |disabled| {
                assert_eq!(disabled, expected, "{raw}");
                assert_eq!(preview_asset_url(&label).as_ref(), Some(&url));
                Err::<(), _>(())
            });
        }
    }

    #[test]
    fn a_preview_only_opens_documents_served_from_the_asset_host() {
        // The Mac spelling of the same document. Without it the preview never
        // opens there: `initial_webpane_url` refuses the only URL the pane is
        // ever handed.
        let mac_document = "asset://localhost/C%3A%2FUsers%2Fexample%2Freport.html";
        assert!(preset_keeps_url_inside_pane(
            preset_by_id("preview").expect("the preview preset is registered"),
            &mac_document.parse().expect("a url"),
        ));
        // The scheme alone is not enough: another host on it stays out.
        assert!(!preset_keeps_url_inside_pane(
            preset_by_id("preview").expect("the preview preset is registered"),
            &"asset://evil/x".parse().expect("a url"),
        ));
        let preview = preset_by_id("preview").unwrap();
        for url in [PREVIEW_DOCUMENT, "http://asset.localhost/"] {
            assert!(
                preset_keeps_url_inside_pane(preview, &url.parse().unwrap()),
                "{url}"
            );
        }
        for url in [
            "file:///C:/x",
            "https://example.com/",
            "data:text/html,x",
            // Allowed as a starting page by initial_webpane_url and by the
            // navigation guard, but it is not a URL this rule keeps: it has no
            // host at all.
            "about:blank",
            "http://asset.localhost.evil/",
            "http://localhost/",
            // The right name under the wrong scheme, and a subdomain of it.
            // Neither is where the asset protocol serves a file from.
            "https://asset.localhost/x",
            "http://evil.asset.localhost/x",
        ] {
            assert!(
                !preset_keeps_url_inside_pane(preview, &url.parse().unwrap()),
                "{url}"
            );
        }
    }

    #[test]
    fn a_preview_refuses_the_identity_providers_every_other_preset_allows() {
        // The point of the preview's own rule. A document has no account, so a
        // sign-in screen inside a preview could only be the document's doing --
        // and a page that can park on accounts.google.com inside a pane the
        // operator trusts can imitate it and ask for the password.
        let preview = preset_by_id("preview").unwrap();
        let signin: Url = "https://accounts.google.com/o/oauth2/v2/auth".parse().unwrap();
        for id in ["browser", "chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            assert!(
                preset_keeps_url_inside_pane(preset_by_id(id).unwrap(), &signin),
                "{id} stopped allowing the sign-in flow"
            );
        }
        assert!(!preset_keeps_url_inside_pane(preview, &signin));
        // Not only Google: none of the shared providers are a way in.
        for host in WEB_PANE_AUTH_HOSTS {
            let url: Url = format!("https://{host}/").parse().unwrap();
            assert!(!preset_keeps_url_inside_pane(preview, &url), "{host}");
        }
    }

    #[test]
    fn a_preview_starts_blank_and_takes_only_an_asset_document_as_its_initial_url() {
        let preview = preset_by_id("preview").unwrap();
        assert_eq!(
            initial_webpane_url(preview, None).unwrap().as_str(),
            "about:blank"
        );
        assert_eq!(
            initial_webpane_url(preview, Some(PREVIEW_DOCUMENT))
                .unwrap()
                .as_str(),
            PREVIEW_DOCUMENT
        );
        assert!(
            initial_webpane_url(preview, Some("https://example.com/"))
                .unwrap_err()
                .starts_with("web pane url is outside the preset's allowed hosts:")
        );
        assert!(initial_webpane_url(preview, Some("file:///C:/report.html")).is_err());
    }

    #[test]
    fn preview_reload_keeps_the_original_file_and_refuses_other_origins() {
        let original: Url = PREVIEW_DOCUMENT.parse().unwrap();
        let first = preview_reload_url(&original).unwrap();
        let second = preview_reload_url(&original).unwrap();
        assert_eq!(first.scheme(), original.scheme());
        assert_eq!(first.host_str(), original.host_str());
        assert_eq!(first.path(), original.path());
        assert_ne!(first, second);
        assert!(first.query().unwrap().contains("mycmux_preview_reload="));
        for forbidden in ["about:blank", "file:///C:/report.html", "https://accounts.google.com/"] {
            assert!(preview_reload_url(&forbidden.parse().unwrap()).is_err());
        }
        let mac: Url = "asset://localhost/Users/example/report.html".parse().unwrap();
        assert_eq!(preview_reload_url(&mac).unwrap().path(), mac.path());
    }

    #[test]
    fn the_preview_profile_is_shared_with_no_other_preset() {
        // Whatever a document does with storage, it does in a folder no signed
        // in service has ever written a cookie to.
        let preview = preset_by_id("preview").unwrap();
        assert_eq!(preview.profile_dir, "preview");
        assert!(safe_directory_component(preview.profile_dir).is_ok());
        for other in WEB_PANE_PRESETS.iter().filter(|other| other.id != "preview") {
            assert_ne!(
                other.profile_dir, preview.profile_dir,
                "{} shares the preview's profile folder",
                other.id
            );
        }
    }

    #[test]
    fn dots_uses_the_official_url_without_claiming_a_dom_control_api() {
        let dots = preset_by_id("dots").unwrap();
        assert_eq!(dots.url, "https://chatgpt.com/dots");
        assert_eq!(dots.profile_dir, preset_by_id("chatgpt").unwrap().profile_dir);
        assert!(dots.launchable);
        assert!(dots.composer.is_none());
        assert!(dots.reader.is_none());
        assert!(launchable_presets().iter().any(|preset| preset.id == "dots"));
        assert!(preset_keeps_url_inside_pane(dots, &dots.url.parse().unwrap()));
        assert!(!preset_keeps_url_inside_pane(dots, &"https://example.test/".parse().unwrap()));
    }

    #[test]
    fn exactly_one_preset_is_not_launchable_and_it_is_the_preview() {
        let internal: Vec<&str> = WEB_PANE_PRESETS
            .iter()
            .filter(|preset| !preset.launchable)
            .map(|preset| preset.id)
            .collect();
        assert_eq!(internal, ["preview"]);
        // And the one list the frontend reads does not carry it, which is what
        // keeps it out of the launcher.
        let offered: Vec<&str> = launchable_presets().iter().map(|p| p.id).collect();
        assert_eq!(offered.len(), WEB_PANE_PRESETS.len() - 1);
        assert!(!offered.contains(&"preview"));
        assert!(offered.contains(&"chatgpt"));
    }

    #[test]
    fn adding_the_preview_preset_left_every_other_url_policy_where_it_was() {
        // The browser pane still takes any https host and local http.
        let browser = preset_by_id("browser").unwrap();
        for url in [
            "https://example.com/x",
            "http://localhost:8000/a",
            "http://127.0.0.1:1/",
        ] {
            assert!(
                preset_keeps_url_inside_pane(browser, &url.parse().unwrap()),
                "{url}"
            );
        }
        // The asset host is not one of them: `asset.localhost` is not
        // `localhost`, so a preview's document stays out of every other pane.
        let document: Url = PREVIEW_DOCUMENT.parse().unwrap();
        for id in ["browser", "chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            assert!(
                !preset_keeps_url_inside_pane(preset_by_id(id).unwrap(), &document),
                "{id}"
            );
        }
        // And every service still reaches its own site.
        for id in ["chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            let preset = preset_by_id(id).unwrap();
            assert!(
                preset_keeps_url_inside_pane(preset, &preset.url.parse().unwrap()),
                "{id}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_data_store_identifier_is_deterministic_and_profile_scoped() {
        let first_launch = macos_data_store_identifier("google");
        let second_launch = macos_data_store_identifier("google");
        eprintln!(
            "[web-pane] deterministic test profile=google identifier={}",
            hex::encode(first_launch)
        );
        assert_eq!(first_launch, second_launch);
        assert_ne!(first_launch, macos_data_store_identifier("grok"));
        assert_eq!(first_launch.len(), 16);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_signin_contract_requires_no_external_browser() {
        let result = direct_signin_result(preset_by_id("chatgpt").unwrap());
        assert_eq!(result.profile_dir, "google");
        assert!(result.tab_ids.is_empty());
        assert!(result.browser_path.is_empty());
        assert!(!result.external_signin_required);
    }

    #[test]
    fn profile_directory_stays_below_web_profiles() {
        let preset = preset_by_id("chatgpt").unwrap();
        let base = PathBuf::from(r"C:\Users\test\AppData\Local\com.miyazaki.mycmux");
        assert_eq!(
            profile_directory(base.clone(), preset).unwrap(),
            base.join("web-profiles").join("google")
        );
        let invalid = WebPanePreset {
            profile_dir: "../escape",
            ..preset
        };
        assert!(profile_directory(base, invalid).is_err());
    }

    #[test]
    fn the_profile_path_handed_to_webview2_is_never_an_extended_length_path() {
        // Regression guard for the cookie bug: with a `\\?\` prefix Chromium's
        // network service never creates Default\Network\Cookies, so every login
        // is lost when the app closes. Nothing about the pane looks broken --
        // history and local storage still persist -- so only a test catches it.
        let base = std::env::temp_dir().join("mycmux-webpane-normalize-test");
        std::fs::create_dir_all(&base).unwrap();
        let normalized = normalize_profile_directory(&base).unwrap();
        let rendered = normalized.to_string_lossy().into_owned();
        assert!(
            !rendered.starts_with(r"\\?\"),
            "web pane profile path must not be extended-length: {rendered}"
        );
        assert!(normalized.is_absolute());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_sign_in_browser_is_pointed_at_the_folder_webview2_actually_reads() {
        // Seeding <profile>\Default instead of <profile>\EBWebView\Default is
        // how the 2026-08-28 spike concluded the handoff worked while the pane
        // kept none of the cookies.
        let profile = PathBuf::from(r"C:\profiles\google");
        assert_eq!(
            webview2_user_data_directory(&profile),
            profile.join("EBWebView")
        );
        assert_eq!(
            profile_lock_file(&profile),
            profile.join("EBWebView").join("lockfile")
        );
    }

    #[test]
    fn host_matching_covers_subdomains_without_matching_lookalikes() {
        assert!(host_matches("chatgpt.com", &["chatgpt.com"]));
        assert!(host_matches("cdn.chatgpt.com", &["chatgpt.com"]));
        assert!(host_matches("CHATGPT.COM.", &["chatgpt.com"]));
        assert!(!host_matches("notchatgpt.com", &["chatgpt.com"]));
        assert!(!host_matches("chatgpt.com.evil.example", &["chatgpt.com"]));
        assert!(!host_matches("", &["chatgpt.com"]));
    }

    #[test]
    fn web_input_returns_only_from_the_active_child_of_the_foreground_window() {
        for (window, foreground, focused) in [
            ("main", true, "web-pane-source"),
            ("mycmux-w2", true, "web-pane-source"),
            ("mycmux-w2", true, "web-pane-sibling"),
            ("main", true, "main"),
            ("main", false, "web-pane-source"),
        ] {
            let mut input = if foreground { focused } else { "other-app" };
            return_owned_input(foreground, focused == "web-pane-source", || {
                input = window;
                true
            }, || {});
            let expected = match (foreground, focused) {
                (false, _) => "other-app",
                (true, "web-pane-source") => window,
                _ => focused,
            };
            assert_eq!(input, expected);
        }
    }

    #[test]
    fn web_input_signals_the_terminal_only_after_primary_focus_succeeds() {
        for (foreground, owns, success) in [
            (true, true, true),
            (true, true, false),
            (true, false, true),
            (false, true, true),
        ] {
            let focused = std::cell::Cell::new(false);
            let mut notified = false;
            return_owned_input(
                foreground,
                owns,
                || { focused.set(true); success },
                || {
                    assert!(focused.get());
                    notified = true;
                },
            );
            assert_eq!(focused.get(), foreground && owns);
            assert_eq!(notified, foreground && owns && success);
        }
    }

    #[test]
    fn browser_link_signals_only_notify_and_never_navigate_or_open_an_app() {
        for preset in [preset_by_id("browser").unwrap(), chatgpt()] {
            for kind in ["file", "other"] {
                let url = Url::parse(&format!("https://mycmux-blocked-link.invalid/{kind}")).unwrap();
                let mut notices = 0;
                assert!(!allow_site_navigation(preset, &url, || panic!("opened"), || notices += 1));
                assert_eq!(notices, 1);
                assert_eq!(blocked_link_kind(&url), kind);
            }
        }
    }

    #[test]
    fn browser_frame_navigation_rejects_external_protocols_without_blocking_embedded_documents() {
        for raw in ["file:///C:/sample.txt", "ms-settings:display", "other://example.test"] {
            assert!(blocked_frame_link(raw).is_some(), "{raw}");
        }
        for raw in ["https://example.test/", "http://localhost/", "about:blank", "about:srcdoc",
                    "blob:https://example.test/123", "data:text/plain,hello", "mailto:info@example.test"] {
            assert!(blocked_frame_link(raw).is_none(), "{raw}");
        }
    }

    #[test]
    fn browser_links_notify_on_refusal_and_open_mail_only_once() {
        let browser = preset_by_id("browser").unwrap();
        for (raw, mail_ok, navigate, opens, notices) in [
            ("ms-settings:display", true, false, 0, 1),
            ("file:///C:/example.txt", true, false, 0, 1),
            ("custom://accounts.google.com/login", true, false, 0, 1),
            ("MailTo:contact@example.test", true, false, 1, 0),
            ("mailto:contact@example.test", false, false, 1, 1),
            ("https://example.test/", true, true, 0, 0),
            ("http://localhost:8000/", true, true, 0, 0),
            ("http://example.test/", true, false, 0, 0),
        ] {
            let mut opened = 0;
            let mut blocked = 0;
            let follow = allow_site_navigation(
                browser,
                &Url::parse(raw).unwrap(),
                || { opened += 1; mail_ok },
                || blocked += 1,
            );
            assert_eq!((follow, opened, blocked), (navigate, opens, notices), "{raw}");
        }
    }

    #[test]
    fn service_navigation_opens_mail_outside_the_webview() {
        let service = preset_by_id("chatgpt").unwrap();
        let mut opened = false;
        assert!(!allow_site_navigation(
            service,
            &Url::parse("mailto:contact@example.test").unwrap(),
            || { opened = true; true },
            || panic!("mail was accepted"),
        ));
        assert!(opened);
    }

    #[test]
    fn os_browser_only_receives_web_and_mail_links() {
        for raw in [
            "http://example.test/",
            "HTTPS://example.test/path?q=one#two",
            "MailTo:contact@example.test?subject=hello",
        ] {
            assert_eq!(os_browser_target(raw), Some(Url::parse(raw).unwrap()));
        }
        for raw in [
            "FiLe:///C:/example.txt",
            "ms-settings:display",
            "javascript:void(0)",
            "data:text/plain,https://example.test/",
            "https-extra://example.test/",
            "custom://accounts.google.com/",
            "about:blank",
            "https://",
            "no-scheme",
        ] {
            assert_eq!(os_browser_target(raw), None, "{raw}");
        }
    }

    #[test]
    fn service_navigation_rejects_external_protocols_even_on_sign_in_hosts() {
        let service = preset_by_id("chatgpt").unwrap();
        for raw in [
            "file:///C:/example.txt",
            "ms-settings:display",
            "xyz://chatgpt.com/path",
            "custom://accounts.google.com/login",
            "file://accounts.google.com/document",
        ] {
            let url = Url::parse(raw).unwrap();
            assert!(!preset_keeps_url_inside_pane(service, &url), "{raw}");
            assert!(!service_navigation_allowed(&url), "{raw}");
            assert!(os_browser_target(raw).is_none(), "{raw}");
        }
        for raw in [
            "HTTPS://accounts.google.com/login",
            "http://example.test/",
            "mailto:contact@example.test",
            "about:blank#start",
            "about:srcdoc",
            "blob:https://example.test/123",
            "data:text/plain,hello",
        ] {
            assert!(service_navigation_allowed(&Url::parse(raw).unwrap()), "{raw}");
        }
    }

    #[test]
    fn blocked_link_diagnostics_never_include_the_address_or_an_arbitrary_scheme() {
        for (raw, kind) in [
            ("FiLe:///C:/private.txt", "file"),
            ("ms-settings:private", "ms-settings"),
            ("HTTPS://example.test/private?query=private", "https"),
            ("private://accounts.google.com/private", "other"),
        ] {
            assert_eq!(blocked_link_kind(&Url::parse(raw).unwrap()), kind);
        }
    }

    #[test]
    fn oauth_popups_stay_in_the_pane_and_everything_else_leaves() {
        let inside_flows = [
            ("chatgpt", "https://chatgpt.com/c/abc"),
            ("chatgpt", "https://auth.openai.com/authorize"),
            ("gemini", "https://accounts.google.com/o/oauth2/v2/auth"),
            ("notebooklm", "https://notebook.google.com/login"),
            ("claude", "https://accounts.google.com/o/oauth2/v2/auth"),
            ("grok", "https://accounts.x.ai/sign-in"),
            ("grok", "https://x.com/i/flow/login"),
            ("grok", "https://accounts.google.com/o/oauth2/v2/auth"),
            ("grok", "https://appleid.apple.com/auth/authorize"),
        ];
        for (preset_id, inside) in inside_flows {
            let preset = preset_by_id(preset_id).unwrap();
            assert!(
                preset_keeps_url_inside_pane(preset, &inside.parse().unwrap()),
                "{preset_id}: {inside}"
            );
        }
        let preset = preset_by_id("chatgpt").unwrap();
        for outside in ["https://example.com/", "https://github.com/anthropics"] {
            assert!(
                !preset_keeps_url_inside_pane(preset, &outside.parse().unwrap()),
                "{outside}"
            );
        }
    }

    #[test]
    fn signed_out_screens_are_recognised_per_service() {
        let chatgpt = preset_by_id("chatgpt").unwrap();
        // Same host, login path: only the explicit pattern sees this.
        assert!(url_looks_signed_out(
            chatgpt,
            "https://chatgpt.com/auth/login"
        ));
        assert!(!url_looks_signed_out(chatgpt, "https://chatgpt.com/c/abc"));
        assert!(!url_looks_signed_out(chatgpt, "https://cdn.chatgpt.com/x"));
        let gemini = preset_by_id("gemini").unwrap();
        assert!(url_looks_signed_out(
            gemini,
            "https://accounts.google.com/ServiceLogin"
        ));
        assert!(!url_looks_signed_out(
            gemini,
            "https://gemini.google.com/app/1234"
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn signed_out_status_waits_for_the_finished_url() {
        assert!(!page_load_reports_status(PageLoadEvent::Started));
        assert!(page_load_reports_status(PageLoadEvent::Finished));
    }

    #[test]
    fn a_service_parked_on_someone_elses_host_counts_as_signed_out() {
        // The sign-in button lives on the bar this drives, so a preset whose
        // login path was guessed wrong must still be reachable. Sitting on an
        // identity provider is the signal that needs no guessing.
        for id in ["chatgpt", "gemini", "grok", "claude", "notebooklm"] {
            let preset = preset_by_id(id).unwrap();
            assert!(
                url_looks_signed_out(preset, "https://accounts.google.com/ServiceLogin"),
                "{id}"
            );
            assert!(
                !url_looks_signed_out(preset, preset.url),
                "{id} reads its own landing page as signed out"
            );
        }
    }

    #[test]
    fn webview_labels_accept_persisted_ids_only() {
        assert_eq!(webview_label("tab_1-abc").unwrap(), "web-pane-tab_1-abc");
        for invalid in ["", "../tab", "tab id", "日本語"] {
            assert!(webview_label(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn bounds_reject_non_finite_and_empty_rectangles() {
        assert!(WebPaneBounds {
            x: 0.0,
            y: 1.0,
            width: 800.0,
            height: 600.0,
        }
        .validate()
        .is_ok());
        for bounds in [
            WebPaneBounds {
                x: f64::NAN,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            WebPaneBounds {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 1.0,
            },
        ] {
            assert!(bounds.validate().is_err());
        }
    }

    #[test]
    fn forwarded_shortcuts_are_validated_and_deduplicated() {
        assert_eq!(
            validate_forwarded_shortcuts(vec![
                "ctrl+tab".to_string(),
                "ctrl+1".to_string(),
                "ctrl+tab".to_string(),
            ])
            .unwrap(),
            vec!["ctrl+1".to_string(), "ctrl+tab".to_string()]
        );
        for invalid in ["", "Ctrl+Tab", "ctrl tab", "日本語"] {
            assert!(validate_forwarded_shortcuts(vec![invalid.to_string()]).is_err());
        }
    }

    #[test]
    fn initialization_script_forwards_only_trusted_non_ime_matches() {
        let script = shortcut_initialization_script(
            "tab_1",
            &["ctrl+tab".to_string(), "ctrl+alt+pagedown".to_string()],
            "test-only-key",
        )
        .unwrap();
        assert!(script.contains("event.isTrusted"));
        assert!(script.contains("event.isComposing"));
        assert!(script.contains("event.keyCode === 229"));
        assert!(script.contains("state.shortcuts.has"));
        assert!(script.contains("webpane_forward_shortcut"));
        assert!(!script.contains("plugin:event|emit"));
        assert!(!script.contains(WEB_PANE_KEYDOWN_EVENT));
        assert!(script.contains("ctrl+alt+pagedown"));
        assert!(!script.contains("ctrl+c"));
    }

    fn chatgpt() -> WebPanePreset {
        preset_by_id("chatgpt").unwrap()
    }

    #[test]
    fn composer_push_inserts_without_submitting_by_default() {
        let script =
            composer_push_script(chatgpt(), "push-result", Some("draft only"), false).unwrap();
        assert!(script.contains("#prompt-textarea"));
        assert!(script.contains("InputEvent"));
        assert!(!script.contains("submitButton.click()"));
    }

    #[test]
    fn composer_push_submits_only_when_explicitly_requested() {
        let draft = composer_push_script(chatgpt(), "push-result", Some("draft"), false).unwrap();
        let submitted = composer_push_script(chatgpt(), "push-result", Some("send"), true).unwrap();
        assert!(!draft.contains("submitButton.click()"));
        assert!(submitted.contains("submitButton.click()"));
        assert!(submitted.contains("send-button"));
    }

    #[test]
    fn composer_push_uses_the_selectors_of_the_service_it_targets() {
        let gemini = preset_by_id("gemini").unwrap();
        let script = composer_push_script(gemini, "push-result", Some("hello"), false).unwrap();
        assert!(script.contains("rich-textarea .ql-editor"));
        assert!(script.contains("Gemini"));
        assert!(!script.contains("#prompt-textarea"));
    }

    #[test]
    fn composer_push_refuses_a_service_with_no_wired_composer() {
        let notebooklm = preset_by_id("notebooklm").unwrap();
        let error =
            composer_push_script(notebooklm, "push-result", Some("hello"), false).unwrap_err();
        assert!(error.contains("NotebookLM"));
        assert!(error.contains("composer"));
    }

    #[test]
    fn composer_push_json_encodes_quotes_newlines_backslashes_and_script_text() {
        let text = "quote: \"hello\"\npath: C:\\tmp\\file\n</script>";
        let encoded = serde_json::to_string(text).unwrap();
        let script = composer_push_script(chatgpt(), "push-result", Some(text), false).unwrap();
        assert!(script.contains(&format!("const text = {encoded};")));
        assert!(!script.contains("const text = \"quote: \"hello\""));
    }

    #[test]
    fn composer_push_rejects_oversized_text_before_building_a_script() {
        let at_limit = "a".repeat(WEB_PANE_MAX_TEXT_BYTES);
        assert!(composer_push_script(chatgpt(), "push-result", Some(&at_limit), false).is_ok());
        let oversized = "a".repeat(WEB_PANE_MAX_TEXT_BYTES + 1);
        let error =
            composer_push_script(chatgpt(), "push-result", Some(&oversized), false).unwrap_err();
        assert!(error.contains("exceeds"));
        assert!(error.contains(&WEB_PANE_MAX_TEXT_BYTES.to_string()));
    }

    #[test]
    fn composer_push_requires_text_unless_submit_is_requested() {
        assert!(composer_push_script(chatgpt(), "push-result", None, false).is_err());
        assert!(composer_push_script(chatgpt(), "push-result", None, true).is_ok());
    }
    fn forwarded_key() -> WebPaneForwardedKey {
        WebPaneForwardedKey {
            tab_id: "test".into(), key: "Tab".into(), code: "Tab".into(), location: 0,
            ctrl_key: true, alt_key: false, shift_key: false, meta_key: false,
            repeat: false, is_composing: false, proof: None,
        }
    }

    #[test]
    fn registered_native_keys_match_either_field_and_use_the_latest_mapping() {
        use crate::commands::webpane_native::WebPaneTrustedInput;

        let label = webview_label("native-key-fixture").unwrap();
        let registry = DashMap::new();
        registry.insert(label.clone(), vec!["ctrl+1".to_string(), "alt+a".to_string()]);
        let key = |key: &str, code: &str, modifier: &str| WebPaneTrustedInput::Key {
            key: key.to_owned(), code: Some(code.to_owned()), text: None,
            modifiers: Some(vec![modifier.to_owned()]), expected_generation: None,
        };
        assert!(reject_registered_native_key(&registry, &label, &key("1", "Digit2", "Control")).is_err());
        assert!(reject_registered_native_key(&registry, &label, &key("2", "Digit1", "ctrl")).is_err());
        assert!(reject_registered_native_key(&registry, &label, &key("å", "KeyA", "alt")).is_err());
        assert!(reject_registered_native_key(&registry, &label, &key("2", "Digit2", "ctrl")).is_ok());
        assert!(reject_registered_native_key(&registry, "web-pane-other", &key("1", "Digit1", "ctrl")).is_ok());
        registry.insert(label.clone(), vec!["ctrl+2".to_string()]);
        assert!(reject_registered_native_key(&registry, &label, &key("1", "Digit1", "Control")).is_ok());
        assert!(reject_registered_native_key(&registry, &label, &key("2", "Digit2", "Control")).is_err());
    }

    #[test]
    fn shortcut_forwarding_rejects_an_unsigned_registered_key() {
        let registered = vec!["ctrl+tab".to_string()];
        let mut gate = shortcut_proof::ShortcutProofGate::with_key("test-only-key".to_string());
        assert!(authorize_forwarded_shortcut(
            "web-pane-test", &registered, &forwarded_key(), false, &mut gate, 1_800_000_000_000,
            &input_activity::InputIntervals::default(),
        ).is_err(), "the authorization check accepted a fixture with no document proof");
    }

    #[test]
    fn shortcut_forwarding_accepts_registered_keys_and_binds_the_real_child() {
        let registered = vec!["ctrl+tab".to_string()];
        let payload = forwarded_key();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &payload, false).is_ok());
        assert!(validate_forwarded_shortcut("web-pane-other", &registered, &payload, false).is_err());
        assert!(validate_forwarded_shortcut("main", &registered, &payload, false).is_err());
        assert!(validate_forwarded_shortcut("web-pane-test", &[], &payload, false).is_err());
        let mut forged = payload.clone();
        forged.tab_id = "other".into();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &forged, false).is_err());
    }

    #[test]
    fn shortcut_forwarding_rejects_unregistered_composing_and_malformed_keys() {
        let registered = vec!["ctrl+tab".to_string()];
        let payload = forwarded_key();
        let mut invalid = payload.clone();
        invalid.key = "r".into();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &invalid, false).is_err());
        invalid = payload.clone(); invalid.is_composing = true;
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &invalid, false).is_err());
        invalid = payload.clone(); invalid.location = 4;
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &invalid, false).is_err());
        invalid = payload.clone(); invalid.key = "\n".into();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &invalid, false).is_err());
        invalid = payload.clone(); invalid.code = "x".repeat(65);
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &invalid, false).is_err());
        let mut object = serde_json::to_value(payload).unwrap();
        object["event"] = "unexpected-event".into();
        assert!(serde_json::from_value::<WebPaneForwardedKey>(object).is_err());
    }

    #[test]
    fn shortcut_forwarding_preserves_mac_command_option_and_control_tab() {
        let mut payload = forwarded_key();
        let registered = vec!["ctrl+tab".into(), "meta+1".into(), "alt+meta+d".into()];
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &payload, true).is_ok());
        payload.ctrl_key = false; payload.meta_key = true; payload.key = "1".into(); payload.code = "Digit1".into();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &payload, true).is_ok());
        payload.alt_key = true; payload.key = "∂".into(); payload.code = "KeyD".into();
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &payload, true).is_ok());
        assert!(validate_forwarded_shortcut("web-pane-test", &registered, &payload, false).is_err());
    }

    #[tokio::test]
    async fn reply_authentication_does_not_consume_another_childs_pending_request() {
        for kind in ["read", "push", "eval"] {
            let pending: &'static PendingReplies<u8> = Box::leak(Box::new(OnceLock::new()));
            let (sender, receiver) = tokio::sync::oneshot::channel();
            pending.get_or_init(DashMap::new).insert("request-test".into(), ("web-pane-test".into(), sender));
            assert!(complete_evaluation_for_label("web-pane-other", pending, "request-test", kind, 1).is_err());
            assert!(pending.get().unwrap().contains_key("request-test"));
            assert!(complete_evaluation_for_label("web-pane-test", pending, "unknown-request", kind, 1).is_err());
            assert!(complete_evaluation_for_label("web-pane-test", pending, "request-test", kind, 2).is_ok());
            assert_eq!(receiver.await.unwrap(), 2);
            assert!(complete_evaluation_for_label("web-pane-test", pending, "request-test", kind, 3).is_err());
        }
    }


    #[test]
    fn document_load_restores_current_shortcuts_after_remap() {
        let label = "web-pane-review-load";
        let old = vec!["ctrl+tab".to_string()];
        let current = vec!["ctrl+shift+pageup".to_string()];
        let creation = shortcut_initialization_script("review-load", &old, "test-only-key").unwrap();
        update_shortcut_registration_with(label, old, |_| Ok(())).unwrap();
        update_shortcut_registration_with(label, current.clone(), |_| Ok(())).unwrap();
        for _event in ["navigation", "reload", "blank", "preview"] {
            let mut restored = String::new();
            restore_shortcut_registration_with(label, |script| { restored = script.to_string(); Ok(()) }).unwrap();
            assert_eq!(restored, shortcut_update_script(&current).unwrap());
            assert!(restored.contains("ctrl+shift+pageup"));
            assert!(!restored.contains("ctrl+tab"));
        }
        assert!(creation.contains("ctrl+tab"));
        shortcut_registry().remove(label);
    }

    #[test]
    fn failed_shortcut_update_preserves_registration_and_destroy_has_no_restore() {
        let label = "web-pane-review-restore-failure";
        let current = vec!["ctrl+tab".to_string()];
        update_shortcut_registration_with(label, current.clone(), |_| Ok(())).unwrap();
        assert!(update_shortcut_registration_with(label, vec!["ctrl+shift+pageup".into()], |_| Err("fixture queue failure".into())).is_err());
        restore_shortcut_registration_with(label, |script| {
            assert_eq!(script, shortcut_update_script(&current).unwrap()); Ok(())
        }).unwrap();
        shortcut_registry().remove(label);
        restore_shortcut_registration_with(label, |_| panic!("destroyed registration must not restore")).unwrap();
    }

}
