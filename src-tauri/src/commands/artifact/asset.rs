// File response semantics adapted from tauri 2.11.6, src/protocol/asset.rs.
// Copyright 2019-2024 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0 OR MIT

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use tauri::http::{header::*, response::Builder, Method, Request, Response, StatusCode};
use tauri::scope::fs::Scope;
use tauri::utils::{config::Config, mime_type::MimeType};
use tauri::{Manager, UriSchemeContext, UriSchemeResponder, Url};

use super::{path_resolve::decode_file_uri, preview_session};
use crate::commands::fs::{asset_path_is_local, check_asset_path_is_local};
use crate::commands::webpane::preview_asset_url;

type AssetResponse = Response<Vec<u8>>;
type AssetResult = Result<AssetResponse, Box<dyn std::error::Error>>;

pub(crate) fn serve<R: tauri::Runtime>(
    context: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    // Resolve the native identity before queuing I/O. A label can be recycled.
    let app = context.app_handle();
    let client = match Client::for_view(context.webview_label(), app.config()) {
        Ok(client) => client,
        Err(response) => return responder.respond(response),
    };
    let scope = app.asset_protocol_scope();
    tauri::async_runtime::spawn_blocking(move || {
        responder.respond(client.response(&request, &scope));
    });
}

fn denied() -> AssetResponse {
    Response::builder().status(StatusCode::FORBIDDEN).body(Vec::new()).unwrap()
}

pub(in crate::commands) struct Client {
    origin: String,
    document: Option<PathBuf>,
}

impl Client {
    pub(in crate::commands) fn for_view(label: &str, config: &Config) -> Result<Self, AssetResponse> {
        let windows = cfg!(windows);
        if label == crate::window_registry::MAIN_WINDOW_LABEL
            || crate::commands::window::is_valid_child_window_label(label)
        {
            let https = config.app.windows.iter().any(|w| w.label == label && w.use_https_scheme);
            let dev_url = config.build.dev_url.as_ref().filter(|_| tauri::is_dev());
            let origin = match dev_url {
                Some(url) => window_origin(url, windows, https),
                None => window_origin(&Url::parse("tauri://localhost").unwrap(), windows, https),
            };
            return Ok(Self { origin, document: None });
        }

        // Only a native preview creation can bind an asset URL. Never trust
        // Origin, Referer, the requested URL or the currently displayed site.
        let url = preview_asset_url(label).ok_or_else(denied)?;
        Ok(Self::preview(&url))
    }

    pub(super) fn preview(url: &Url) -> Self {
        Self {
            origin: window_origin(url, cfg!(windows), false),
            document: Some(PathBuf::from(asset_path(url.path()))),
        }
    }

    pub(super) fn response(&self, request: &Request<Vec<u8>>, scope: &Scope) -> AssetResponse {
        respond(request, &self.origin, |path| {
            scope.is_allowed(path)
                || (cfg!(target_os = "macos")
                    && managed_preview(path, self.document.as_deref())
                    && !scope.is_forbidden(path))
        })
    }
}

fn asset_path(uri_path: &str) -> String {
    decode_file_uri(uri_path.strip_prefix('/').unwrap_or(""))
}

pub(in crate::commands) async fn disable_document_scripts(url: &Url) -> bool {
    let path = asset_path(url.path());
    super::artifact_source_kind(Path::new(&path)) == Some("html") && !check_asset_path_is_local(path).await
}

fn window_origin(url: &Url, windows: bool, https: bool) -> String {
    if url.scheme() == "data" {
        "null".into()
    } else if windows && !matches!(url.scheme(), "http" | "https") {
        let protocol = if https { "https" } else { "http" };
        format!("{protocol}://{}.localhost", url.scheme())
    } else if let Some(host) = url.host() {
        let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
        format!("{}://{host}{port}", url.scheme())
    } else {
        "null".into()
    }
}

// Generated documents are requested by the primary view's iframe, including
// on restore. Check that request itself, without granting a process-wide glob.
fn managed_preview(path: &Path, document: Option<&Path>) -> bool {
    let Ok(runtime) = crate::test_profile::runtime_dir() else { return false };
    let sessions = runtime.join("sessions");
    let Some(id) = preview_session(path, &sessions) else { return false };
    if document.is_some_and(|selected| preview_session(selected, &sessions) != Some(id)) {
        return false;
    }
    // Allow aliases above the profile (notably /var on macOS), never a link
    // from a session, its preview directory or a file into another location.
    if runtime.is_symlink() {
        return false;
    }
    let (Ok(root), Ok(target)) = (runtime.canonicalize(), path.canonicalize()) else {
        return false;
    };
    let Some(name) = path.file_name() else { return false };
    target == root.join("sessions").join(id).join("artifacts/previews").join(name)
        && target.is_file()
}

fn respond(
    request: &Request<Vec<u8>>,
    origin: &str,
    allowed: impl FnOnce(&Path) -> bool,
) -> AssetResponse {
    file_response(request, origin, allowed).unwrap_or_else(|error| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .header(CONTENT_TYPE, "text/plain")
            .header(ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .body(error.to_string().into_bytes())
            .unwrap()
    })
}

// A relative navigation can load another document without a new webview.
fn set_document_policy(response: Builder, path: &str, mime: &str) -> Builder {
    if mime == "text/html" && !asset_path_is_local(path) {
        response.header(CONTENT_SECURITY_POLICY, "script-src 'none'")
    } else {
        response
    }
}

fn file_response(
    request: &Request<Vec<u8>>,
    origin: &str,
    allowed: impl FnOnce(&Path) -> bool,
) -> AssetResult {
    let mut response = Response::builder().header(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    let path = asset_path(request.uri().path());
    if tauri::path::SafePathBuf::new(path.clone().into()).is_err() || !allowed(Path::new(&path)) {
        return Ok(response.status(StatusCode::FORBIDDEN).body(Vec::new())?);
    }

    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(e) => {
            let status = match e.kind() {
                io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
                _ => return Err(e.into()),
            };
            return Ok(response.status(status).body(Vec::new())?);
        }
    };
    let len = file.metadata()?.len();
    let mut head = Vec::with_capacity(len.min(8192) as usize);
    (&mut file).take(len.min(8192)).read_to_end(&mut head)?;
    let mime = MimeType::parse(&head, &path);
    response = response.header(CONTENT_TYPE, &mime);
    response = set_document_policy(response, &path, &mime);

    if let Some(range) = request.headers().get(RANGE).and_then(|v| v.to_str().ok()) {
        return ranged_response(response, file, &mime, len, range);
    }
    if request.method() == Method::HEAD {
        head.clear();
    } else if len > head.len() as u64 {
        file.read_to_end(&mut head)?;
    }
    Ok(response.header(CONTENT_LENGTH, len).body(head)?)
}

// Same overlap, suffix and per-part limits as http-range 0.1.5 + Tauri.
// Work with inclusive ends only after rejecting empty files and zero suffixes.
fn byte_ranges(value: &str, len: u64) -> Option<Vec<(u64, u64)>> {
    const MAX_PART: u64 = 1000 * 1024;
    fn number(value: &str) -> Option<u64> {
        if !value.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        value.parse().ok()
    }
    let mut ranges = Vec::new();
    let mut missed = false;
    let spec = if value.is_empty() { "" } else { value.strip_prefix("bytes=")? };
    for part in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (first, last) = part.split_once('-')?;
        let (first, last) = (first.trim(), last.trim());
        let start = if first.is_empty() {
            len.saturating_sub(number(last)?)
        } else {
            number(first)?
        };
        if start >= len {
            missed = true;
            continue;
        }
        let end = if first.is_empty() || last.is_empty() {
            len - 1
        } else {
            number(last)?.min(len - 1)
        };
        if end < start {
            return None;
        }
        ranges.push((start, end.min(start.saturating_add(MAX_PART - 1))));
    }
    if missed && ranges.is_empty() { None } else { Some(ranges) }
}

fn ranged_response(
    response: Builder,
    mut file: File,
    mime: &str,
    len: u64,
    range: &str,
) -> AssetResult {
    let Some(ranges) = byte_ranges(range, len) else {
        return Ok(Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())?);
    };
    let response = response
        .header(ACCEPT_RANGES, "bytes")
        .header(ACCESS_CONTROL_EXPOSE_HEADERS, "content-range");
    let mut body = Vec::new();
    if let &[(start, end)] = ranges.as_slice() {
        let length = end + 1 - start;
        file.seek(SeekFrom::Start(start))?;
        file.take(length).read_to_end(&mut body)?;
        return Ok(response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .header(CONTENT_LENGTH, length)
            .body(body)?);
    }

    // Keep Tauri's multipart status, header order and final delimiter.
    let boundary = hex::encode(rand::random::<[u8; 30]>());
    let separator = format!("\r\n--{boundary}\r\n");
    for (start, end) in ranges {
        write!(body, "{separator}{CONTENT_TYPE}: {mime}\r\n")?;
        write!(body, "{CONTENT_RANGE}: bytes {start}-{end}/{len}\r\n\r\n")?;
        file.seek(SeekFrom::Start(start))?;
        (&mut file).take(end + 1 - start).read_to_end(&mut body)?;
    }
    body.extend_from_slice(separator.as_bytes());
    Ok(response
        .header(CONTENT_TYPE, format!("multipart/byteranges; boundary={boundary}"))
        .body(body)?)
}

#[cfg(test)]
pub(super) fn sample_request(path: &Path) -> Request<Vec<u8>> {
    let encoded: String = path.to_string_lossy().bytes().map(|b| format!("%{b:02X}")).collect();
    Request::builder()
        .uri(format!("asset://localhost/{encoded}"))
        .body(Vec::new())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "tauri://localhost";

    fn get(path: &Path, range: Option<&str>) -> AssetResponse {
        let mut request = sample_request(path);
        if let Some(range) = range {
            request.headers_mut().insert(RANGE, range.parse().unwrap());
        }
        respond(&request, APP, |decoded| decoded == path)
    }

    #[test]
    fn origins_match_the_native_initial_url_including_webview2_https() {
        for scheme in ["asset", "tauri"] {
            let url = Url::parse(&format!("{scheme}://localhost/example")).unwrap();
            assert_eq!(window_origin(&url, false, false), format!("{scheme}://localhost"));
            assert_eq!(window_origin(&url, true, false), format!("http://{scheme}.localhost"));
            assert_eq!(window_origin(&url, true, true), format!("https://{scheme}.localhost"));
        }
        let dev = Url::parse("http://localhost:1420/index.html").unwrap();
        assert_eq!(window_origin(&dev, true, true), "http://localhost:1420");
        assert_eq!(window_origin(&Url::parse("about:blank").unwrap(), false, false), "null");
    }

    #[test]
    fn get_head_and_empty_files_keep_length_type_and_origin() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image %2F #1.png");
        let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
        data.resize(19_000, 42);
        std::fs::write(&path, &data).unwrap();
        let full = get(&path, None);
        assert_eq!(full.status(), 200);
        assert_eq!(full.headers()[CONTENT_TYPE], "image/png");
        assert_eq!(full.headers()[CONTENT_LENGTH], "19000");
        assert_eq!(full.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], APP);
        assert_eq!(full.body(), &data);

        let mut request = sample_request(&path);
        *request.method_mut() = Method::HEAD;
        let head = respond(&request, APP, |_| true);
        assert_eq!(head.status(), 200);
        assert_eq!(head.headers(), full.headers());
        assert!(head.body().is_empty());

        let pdf = dir.path().join("paper.pdf");
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        assert_eq!(get(&pdf, None).headers()[CONTENT_TYPE], "application/pdf");

        let empty = dir.path().join("empty.txt");
        std::fs::write(&empty, []).unwrap();
        let full = get(&empty, None);
        assert_eq!(full.status(), 200);
        assert_eq!(full.headers()[CONTENT_LENGTH], "0");
        assert!(full.body().is_empty());
        for range in ["bytes=0-", "bytes=-1"] {
            let result = get(&empty, Some(range));
            assert_eq!(result.status(), 416);
            assert_eq!(result.headers()[CONTENT_RANGE], "bytes */0");
            assert!(result.body().is_empty());
        }
    }

    #[test]
    fn single_and_multiple_ranges_match_tauri_media_responses() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        for (range, bytes, content_range) in [
            ("bytes=2-4", "234", "bytes 2-4/10"),
            ("bytes=8-", "89", "bytes 8-9/10"),
            ("bytes=-3", "789", "bytes 7-9/10"),
            ("bytes=15-22,8-13", "89", "bytes 8-9/10"),
        ] {
            let result = get(&path, Some(range));
            assert_eq!(result.status(), 206);
            assert_eq!(result.headers()[CONTENT_TYPE], "video/mp4");
            assert_eq!(result.headers()[ACCEPT_RANGES], "bytes");
            assert_eq!(result.headers()[ACCESS_CONTROL_EXPOSE_HEADERS], "content-range");
            assert_eq!(result.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], APP);
            assert_eq!(result.headers()[CONTENT_RANGE], content_range);
            assert_eq!(result.headers()[CONTENT_LENGTH], bytes.len().to_string());
            assert_eq!(result.body().as_slice(), bytes.as_bytes());
        }
        // Tauri processes a Range before the ordinary HEAD case.
        let mut head = sample_request(&path);
        *head.method_mut() = Method::HEAD;
        head.headers_mut().insert(RANGE, "bytes=1-3".parse().unwrap());
        let partial = respond(&head, APP, |_| true);
        assert_eq!(partial.status(), 206);
        assert_eq!(partial.body().as_slice(), b"123");

        let multi = get(&path, Some("bytes=0-1, 7-9"));
        assert_eq!(multi.status(), 200);
        assert_eq!(multi.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], APP);
        assert_eq!(multi.headers()[ACCEPT_RANGES], "bytes");
        assert!(multi.headers().get(CONTENT_LENGTH).is_none());
        let boundary = multi.headers().get_all(CONTENT_TYPE).iter()
            .find_map(|v| v.to_str().ok()?.strip_prefix("multipart/byteranges; boundary="))
            .unwrap();
        assert!(!boundary.is_empty());
        let sep = format!("\r\n--{boundary}\r\n");
        let expected = format!(
            "{sep}content-type: video/mp4\r\ncontent-range: bytes 0-1/10\r\n\r\n01\
             {sep}content-type: video/mp4\r\ncontent-range: bytes 7-9/10\r\n\r\n789{sep}"
        );
        assert_eq!(multi.body().as_slice(), expected.as_bytes());

        for range in ["bytes=10-", "bytes=5-4", "items=0-9", "bytes=-0", "bytes=+1-3"] {
            let result = get(&path, Some(range));
            assert_eq!(result.status(), 416);
            assert_eq!(result.headers()[CONTENT_RANGE], "bytes */10");
            assert!(result.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            assert!(result.body().is_empty());
        }

        std::fs::write(&path, vec![1u8; 1_100_000]).unwrap();
        let large = get(&path, Some("bytes=10-"));
        assert_eq!(large.headers()[CONTENT_RANGE], "bytes 10-1024009/1100000");
        assert_eq!(large.body().len(), 1000 * 1024);
    }

    #[test]
    fn only_network_html_responses_block_document_scripts() {
        for (path, mime, disabled) in [
            ("/Volumes/Reports/doc.html", "text/html", true),
            ("//host/share/report.htm", "text/html", true),
            (r"\\host\share\report.html", "text/html", true),
            ("/Users/demo/doc.html", "text/html", false),
            ("/Volumes/Reports/logo.svg", "image/svg+xml", false),
            ("/Volumes/Reports/preview.pdf", "application/pdf", false),
            ("//host/share/clip.mp4", "video/mp4", false),
        ] {
            let result = set_document_policy(Response::builder(), path, mime).body(()).unwrap();
            let policy = result.headers().get(CONTENT_SECURITY_POLICY);
            assert_eq!(policy.map(|v| v.to_str().unwrap()), disabled.then_some("script-src 'none'"));
        }
    }

    #[test]
    fn missing_denied_and_unsafe_files_never_return_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.txt");
        let missing = get(&path, None);
        assert_eq!(missing.status(), 404);
        assert_eq!(missing.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], APP);
        assert!(missing.body().is_empty());

        std::fs::write(&path, "sample").unwrap();
        let forbidden = respond(&sample_request(&path), APP, |_| false);
        assert_eq!(forbidden.status(), 403);
        assert_eq!(forbidden.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], APP);
        assert!(forbidden.body().is_empty());
        let unsafe_path = dir.path().join("nested/../sample.txt");
        let traversal = respond(&sample_request(&unsafe_path), APP, |_| panic!("must reject first"));
        assert_eq!(traversal.status(), 403);
        assert!(traversal.body().is_empty());
    }
}
