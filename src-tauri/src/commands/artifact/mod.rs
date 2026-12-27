pub(crate) mod asset;
mod local_path;
mod markdown;
mod markdown_preview;
mod office;
mod path_resolve;
mod text_preview;

use crate::util::atomic_write::AtomicWrite;
use crate::util::task::run_blocking;
use chrono::Local;
use kuchikiki::{NodeData, NodeRef};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use zip::{ZipArchive, ZipWriter};

pub(crate) use local_path::{decode_link_candidate, decode_local_file_target, has_local_prefix};
pub(crate) use path_resolve::artifact_path_from_uri;
use markdown::html_fragment_to_markdown;
use markdown_preview::markdown_to_static_html;
#[cfg(test)]
use office::docx_to_html;
use office::{editable_docx_html, html_fragment_to_docx_document_xml};
use path_resolve::preview_path_for_artifact;
use text_preview::text_to_static_html;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewArtifactInfo {
    pub preview_path: String,
    pub source_path: String,
    pub source_kind: String,
    /// When the source file was last written, so the pane can leave a
    /// document that has not changed exactly where the reader left it
    /// instead of laying a 13 MB report out again. `None` when the file
    /// will not say, which means the pane reloads as it always did.
    pub source_mtime_ms: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableArtifactSource {
    pub source_path: String,
    pub source_kind: String,
    pub content: String,
    pub raw_content: Option<String>,
    pub source_mtime_ms: Option<u64>,
    pub source_revision: u64,
    /// The file this path led to when it was read. The draft hands it back on
    /// save, because a drive letter can be assigned to another share meanwhile.
    pub source_identity: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveEditableArtifactResult {
    pub preview_warning: bool,
    pub source_path: String,
    pub backup_path: String,
    pub preview_path: String,
    pub source_mtime_ms: Option<u64>,
    pub source_revision: u64,
}

const MAX_ARTIFACT_FILE_BYTES: u64 = 20 * 1024 * 1024;
const UNSUPPORTED_DOCUMENT_MESSAGE: &str =
    "Editable artifact must be .html, .htm, .md, .markdown, .txt, .log, or .docx";
const MAX_ARTIFACT_FILE_MB: u64 = MAX_ARTIFACT_FILE_BYTES / (1024 * 1024);

fn ensure_artifact_file_within_read_limit(path: &Path, action: &str) -> Result<(), String> {
    let size = std::fs::metadata(path)
        .map_err(|error| format!("Failed to inspect artifact file before {action}: {error}"))?
        .len();
    if size > MAX_ARTIFACT_FILE_BYTES {
        let size_mb = size as f64 / (1024.0 * 1024.0);
        return Err(format!(
            "file too large to {action} ({size_mb:.1} MB > {MAX_ARTIFACT_FILE_MB} MB)"
        ));
    }
    Ok(())
}

fn is_safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && !session_id.contains('/')
        && !session_id.contains('\\')
        && session_id != "."
        && session_id != ".."
}

fn sidetab_session_dir(session_id: &str) -> Result<PathBuf, String> {
    if !is_safe_session_id(session_id) {
        return Err("Invalid session id".to_string());
    }
    let runtime_dir = crate::test_profile::runtime_dir()?;
    Ok(runtime_dir.join("sessions").join(session_id))
}

fn normalize_preview_path(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn is_allowed_artifact_path(session_dir: &Path, path: &Path) -> bool {
    let root = normalize_preview_path(session_dir);
    let target = normalize_preview_path(path);
    target == root.join("out.html")
        || target == root.join("out.md")
        || target.starts_with(root.join("artifacts"))
}

fn is_allowed_external_artifact_path(path: &Path) -> bool {
    path.is_absolute() && path.is_file()
}

pub(crate) fn is_previewable_artifact(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("pdf")
            | Some("html")
            | Some("htm")
            | Some("md")
            | Some("markdown")
            | Some("txt")
            | Some("text")
            | Some("log")
            | Some("doc")
            | Some("docx")
            | Some("docm")
            | Some("dot")
            | Some("dotx")
            | Some("dotm")
            | Some("xls")
            | Some("xlsx")
            | Some("xlsm")
            | Some("xlsb")
            | Some("xlt")
            | Some("xltx")
            | Some("xltm")
            | Some("ppt")
            | Some("pptx")
            | Some("pptm")
            | Some("pot")
            | Some("potx")
            | Some("potm")
            | Some("pps")
            | Some("ppsx")
            | Some("ppsm")
    )
}

pub(crate) fn artifact_source_kind(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("pdf") => Some("pdf"),
        Some("html") | Some("htm") => Some("html"),
        Some("md") | Some("markdown") => Some("markdown"),
        Some("txt") | Some("text") | Some("log") => Some("text"),
        Some("doc") | Some("docx") | Some("docm") | Some("dot") | Some("dotx") | Some("dotm")
        | Some("xls") | Some("xlsx") | Some("xlsm") | Some("xlsb") | Some("xlt") | Some("xltx")
        | Some("xltm") | Some("ppt") | Some("pptx") | Some("pptm") | Some("pot") | Some("potx")
        | Some("potm") | Some("pps") | Some("ppsx") | Some("ppsm") => Some("office"),
        _ => None,
    }
}

// Paths supplied by the editor or inbox are already OS paths. Never decode
// them a second time, or a literal percent escape could change the target.
fn require_artifact_path(path: &Path, allow_external: bool) -> Result<(), String> {
    if local_path::is_local_file_target(&path.to_string_lossy())
        || allow_external && local_path::document_share(path).is_some()
    {
        return Ok(());
    }
    Err("Artifact path must be local".to_string())
}

fn checked_artifact_source<'a>(path: &'a Path, canonical: &'a Path) -> Result<&'a Path, String> {
    #[cfg(windows)]
    if let Some(share) = local_path::document_share(path) {
        if !local_path::same_document_share(share, canonical) {
            return Err("Artifact path must be local".to_string());
        }
        return Ok(path);
    }
    require_artifact_path(path, false)?;
    // A selected drive may resolve to a share. Use the drive for access and
    // the canonical name for the save gate shared with UNC aliases.
    #[cfg(windows)]
    if path.is_absolute() && local_path::resolved_document_share(canonical).is_some() {
        return Ok(path);
    }
    require_artifact_path(canonical, false)?;
    Ok(canonical)
}

#[derive(Debug)]
struct EditableArtifactPath {
    path: PathBuf,
    kind: String,
    // A canonical WSL name can identify a file even when it cannot be opened.
    identity: PathBuf,
}

fn validate_editable_artifact_path(source_path: &str) -> Result<EditableArtifactPath, String> {
    let path = PathBuf::from(source_path);
    require_artifact_path(&path, true)?;
    if !path.is_absolute() {
        return Err("Editable artifact path must be absolute".to_string());
    }
    if !path.exists() {
        return Err("Editable artifact file not found".to_string());
    }
    if !path.is_file() {
        return Err("Editable artifact path must be a file".to_string());
    }
    let Some(kind) = artifact_source_kind(&path) else {
        return Err(UNSUPPORTED_DOCUMENT_MESSAGE.to_string());
    };
    if !(matches!(kind, "html" | "markdown" | "text")
        || kind == "office" && is_editable_word_artifact(&path))
    {
        return Err(UNSUPPORTED_DOCUMENT_MESSAGE.to_string());
    }
    // dunce, not std: on Windows `canonicalize()` answers with the
    // extended-length form (`\\?\C:\...`), which travels from here into the tab
    // and onto the toolbar. It keeps the prefix for the paths that genuinely
    // need it (too long, reserved name), so nothing that used to open stops.
    let canonical = dunce::canonicalize(&path)
        .map_err(|error| format!("Failed to canonicalize editable artifact: {error}"))?;
    Ok(EditableArtifactPath {
        path: checked_artifact_source(&path, &canonical)?.to_path_buf(),
        kind: kind.to_string(),
        identity: save_identity(canonical),
    })
}

// Use the same key for ordinary and verbatim UNC spellings. Only the two
// WSL host aliases share a server name. Keep the Linux path case-sensitive.
fn save_identity(canonical: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut parts = canonical.components();
        if let Some(Component::Prefix(prefix)) = parts.next() {
            if let Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) = prefix.kind() {
                let mut key = std::ffi::OsString::from(r"\\");
                if server.to_str().is_some_and(local_path::is_wsl_host) {
                    key.push(r"wsl$\");
                    key.push(share);
                } else {
                    key.push(server.to_ascii_lowercase());
                    key.push(r"\");
                    key.push(share.to_ascii_lowercase());
                }
                key.push(parts.as_path());
                return key.into();
            }
        }
    }
    canonical
}

/// Whether a path that led to `opened` now leads to a different file, with a
/// share on either side. Local files keep their own checks: a renamed folder
/// must not stop their save.
fn leads_to_another_share(opened: &str, now: &Path) -> bool {
    let share = |path: &Path| local_path::document_share(path).is_some();
    (share(Path::new(opened)) || share(now)) && !now.to_string_lossy().eq_ignore_ascii_case(opened)
}

fn is_editable_word_artifact(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("docx") | Some("docm") | Some("dotx") | Some("dotm")
    )
}

/// Milliseconds since the epoch, or `None` for a clock the file system
/// cannot answer for (a network share, a platform without mtime).
fn file_mtime_ms(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|since| since.as_millis() as u64)
}

pub(crate) fn preview_info_for_artifact(
    session_id: &str,
    path: &Path,
    allow_external: bool,
) -> Result<PreviewArtifactInfo, String> {
    let preview_path = preview_path_for_artifact(session_id, path, allow_external)?;
    let source_kind = artifact_source_kind(path)
        .ok_or_else(|| "Unsupported artifact source kind".to_string())?
        .to_string();
    let canonical = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let source_path = checked_artifact_source(path, &canonical)?.to_string_lossy().into_owned();
    Ok(PreviewArtifactInfo {
        preview_path,
        source_path,
        source_kind,
        source_mtime_ms: file_mtime_ms(path),
    })
}

fn escape_html(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn element_name(node: &NodeRef) -> Option<String> {
    match node.data() {
        NodeData::Element(element) => Some(element.name.local.to_string()),
        _ => None,
    }
}

fn text_content(node: &NodeRef) -> String {
    match node.data() {
        NodeData::Text(text) => text.borrow().to_string(),
        _ => node
            .children()
            .map(|child| text_content(&child))
            .collect::<Vec<_>>()
            .join(""),
    }
}

fn preview_artifact_uri_for_session_v2_inner(
    session_id: String,
    uri: String,
) -> Result<PreviewArtifactInfo, String> {
    let path = artifact_path_from_uri(&uri)?;
    preview_info_for_artifact(&session_id, &path, true)
}

// Only a click can disambiguate two filenames on a share. Never scan the directory to repair spaces.
#[tauri::command]
pub async fn clicked_file_exists(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    path: String,
) -> Result<bool, String> {
    run_blocking("clicked_file_exists", move || {
        let path = Path::new(&path);
        require_artifact_path(path, true)?;
        if !path.is_absolute() {
            return Err("Artifact path must be absolute".to_string());
        }
        match std::fs::metadata(path) {
            Ok(metadata) => Ok(metadata.is_file()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
}

#[tauri::command]
pub async fn preview_artifact_uri_for_session_v2(
    session_id: String,
    uri: String,
) -> Result<PreviewArtifactInfo, String> {
    run_blocking("preview_artifact_uri_for_session_v2", move || {
        preview_artifact_uri_for_session_v2_inner(session_id, uri)
    })
    .await
}

// Drafts live in separate windows for the lifetime of this process. Keep one
// counter per save target, even between saves on a coarse or missing clock.
// Looking at a preview alone must not add a path to this table.
#[derive(Default)]
struct SavedSource {
    revision: u64,
    word_lines: Vec<Option<usize>>,
    word_notes: Option<office::WordNotes>,
    mtime_ms: Option<u64>,
}

impl SavedSource {
    fn lines_at(&self, mtime_ms: Option<u64>) -> &[Option<usize>] {
        if self.mtime_ms == mtime_ms {
            &self.word_lines
        } else {
            &[]
        }
    }
}

type SaveGate = Arc<Mutex<SavedSource>>;
static SAVE_GATES: LazyLock<Mutex<HashMap<PathBuf, SaveGate>>> = LazyLock::new(Default::default);

fn save_gate(identity: PathBuf) -> SaveGate {
    SAVE_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .entry(identity)
        .or_default()
        .clone()
}

fn observed_revision(identity: &Path) -> u64 {
    // Never wait for a file while holding the table lock.
    let gate = SAVE_GATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(identity)
        .cloned();
    let Some(gate) = gate else { return 0 };
    let state = gate.lock().unwrap_or_else(|error| error.into_inner());
    state.revision
}

fn read_editable_artifact_inner(source_path: String) -> Result<EditableArtifactSource, String> {
    let EditableArtifactPath {
        path,
        kind: source_kind,
        identity,
    } = validate_editable_artifact_path(&source_path)?;
    // A save racing this read must never label old content with its new revision.
    let word_gate = (source_kind == "office").then(|| save_gate(identity.clone()));
    let word = word_gate
        .as_ref()
        .map(|gate| gate.lock().unwrap_or_else(|e| e.into_inner()));
    let source_revision = word
        .as_ref()
        .map_or_else(|| observed_revision(&identity), |state| state.revision);
    let source_mtime_ms = file_mtime_ms(&path);
    let mut raw_content = None;
    let content = match source_kind.as_str() {
        "markdown" => {
            ensure_artifact_file_within_read_limit(&path, "read")?;
            let raw = std::fs::read_to_string(&path)
                .map_err(|error| format!("Failed to read editable artifact: {error}"))?;
            raw_content = Some(raw.clone());
            markdown_to_static_html(&raw, Some(&path))
        }
        "html" => {
            ensure_artifact_file_within_read_limit(&path, "read")?;
            std::fs::read_to_string(&path)
                .map_err(|error| format!("Failed to read editable artifact: {error}"))?
        }
        "text" => {
            ensure_artifact_file_within_read_limit(&path, "read")?;
            let raw = std::fs::read(&path)
                .map_err(|error| format!("Failed to read editable artifact: {error}"))?;
            text_to_static_html(&raw, Some(&path))?
        }
        "office" => {
            ensure_artifact_file_within_read_limit(&path, "read")?;
            let lines = word.as_ref().unwrap().lines_at(source_mtime_ms);
            editable_docx_html(&path, (!lines.is_empty()).then_some(lines))?
        }
        _ => return Err("Unsupported editable artifact source kind".to_string()),
    };
    Ok(EditableArtifactSource {
        source_path: path.to_string_lossy().to_string(),
        source_kind,
        content,
        raw_content,
        source_mtime_ms,
        source_revision,
        source_identity: identity.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn read_editable_artifact(source_path: String) -> Result<EditableArtifactSource, String> {
    run_blocking("read_editable_artifact", move || {
        read_editable_artifact_inner(source_path)
    })
    .await
}

const BACKUP_STAMP: &str = "%Y%m%d-%H%M%S";
const BACKUP_LIMIT: usize = 20;

fn backup_dir(identity: &Path) -> io::Result<PathBuf> {
    use sha2::{Digest, Sha256};
    let key = Sha256::digest(identity.as_os_str().as_encoded_bytes());
    Ok(crate::test_profile::runtime_dir()
        .map_err(io::Error::other)?
        .join("artifact-backups")
        .join(hex::encode(key)))
}

/// Copy `original` aside. The second value lists the older copies that the
/// caller may remove once the file itself has been replaced.
fn write_backup(
    identity: &Path,
    original: &[u8],
    timestamp: impl std::fmt::Display,
) -> io::Result<(PathBuf, Vec<PathBuf>)> {
    let dir = backup_dir(identity)?;
    std::fs::create_dir_all(&dir)?;
    let name = identity
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::other("Editable artifact file name is invalid"))?;
    let prefix = format!("{name}.bak-");
    // Keep save order even when timestamps repeat or the clock moves back.
    let mut previous = Vec::new();
    for entry in dir.read_dir()? {
        let entry = entry?;
        let file = entry.file_name();
        let Some((date, number)) = file
            .to_str()
            .and_then(|name| name.strip_prefix(&prefix))
            .and_then(|suffix| suffix.rsplit_once('-'))
        else {
            continue;
        };
        let Ok(index) = number.parse::<u64>() else { continue };
        if chrono::NaiveDateTime::parse_from_str(date, BACKUP_STAMP).is_ok()
            && entry.file_type()?.is_file()
        {
            previous.push((index, entry.path()));
        }
    }
    previous.sort_unstable();
    let displaced = |older: Vec<(u64, PathBuf)>| {
        older.into_iter().rev().skip(BACKUP_LIMIT - 1).map(|(_, path)| path).collect()
    };
    // A save that failed left a copy of the file as it still is. Use it again,
    // so that repeated failures do not push out copies with other contents.
    if let Some((_, newest)) =
        previous.pop_if(|(_, path)| std::fs::read(path).is_ok_and(|bytes| bytes == original))
    {
        return Ok((newest, displaced(previous)));
    }
    let mut index = previous.last().map_or(0, |entry| entry.0);

    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    file.write_all(original)?;
    file.as_file().sync_all()?;
    let backup = loop {
        index = index.checked_add(1).ok_or_else(|| io::Error::other("Backup index exhausted"))?;
        let candidate = dir.join(format!("{prefix}{timestamp}-{index}"));
        match file.persist_noclobber(&candidate) {
            Ok(_) => break candidate,
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => file = error.file,
            Err(error) => return Err(error.error),
        }
    };
    Ok((backup, displaced(previous)))
}

fn remove_backups(outdated: Vec<PathBuf>) {
    #[cfg(test)]
    use self::save_tests::remove_old_backup;
    #[cfg(not(test))]
    use std::fs::remove_file as remove_old_backup;

    // A locked copy will be retried on the next save.
    for old in outdated {
        let _ = remove_old_backup(old);
    }
}

fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), String> {
    AtomicWrite::new("temporary save file", "Failed to replace editable artifact")
        .parent_missing("Editable artifact parent directory not found")
        .write_bytes(path, contents)
}

fn write_docx_document_xml_atomic(path: &Path, document_xml: &str) -> Result<(), String> {
    AtomicWrite::new("temporary Word file", "Failed to replace Word document")
        .parent_missing("Editable artifact parent directory not found")
        .write_with(path, |temp_file| {
            let mut replaced = false;
            let source = File::open(path)
                .map_err(|error| format!("Failed to open Word document: {error}"))?;
            let mut archive = ZipArchive::new(source)
                .map_err(|error| format!("Failed to read Word document: {error}"))?;
            let mut writer = ZipWriter::new(temp_file);
            for index in 0..archive.len() {
                let mut entry = archive
                    .by_index(index)
                    .map_err(|error| format!("Failed to inspect Word archive: {error}"))?;
                let name = entry.name().to_string();
                let options = entry.options();
                if entry.is_dir() {
                    writer
                        .add_directory(name, options)
                        .map_err(|error| format!("Failed to write Word directory entry: {error}"))?;
                    continue;
                }
                writer
                    .start_file(&name, options)
                    .map_err(|error| format!("Failed to write Word file entry: {error}"))?;
                if name == "word/document.xml" {
                    writer
                        .write_all(document_xml.as_bytes())
                        .map_err(|error| format!("Failed to write Word document body: {error}"))?;
                    replaced = true;
                } else {
                    std::io::copy(&mut entry, &mut writer)
                        .map_err(|error| format!("Failed to copy Word archive entry: {error}"))?;
                }
            }
            writer
                .finish()
                .map_err(|error| format!("Failed to finish Word archive: {error}"))?;
            if !replaced {
                return Err("Word document body entry not found".to_string());
            }
            Ok(())
        })
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkdownInput {
    Source,
    HtmlFragment,
}

#[derive(Default)]
struct SaveOptions {
    expected_mtime_ms: Option<u64>,
    expected_source_revision: Option<u64>,
    expected_source_identity: Option<String>,
    markdown_input: Option<MarkdownInput>,
    preview_path: Option<String>,
}

// Only recover the session from a managed preview. An old sidecar path or
// caller-supplied file name is never opened or used as a write destination.
fn preview_session_for_save(previous: Option<&str>) -> Result<String, String> {
    let sessions = crate::test_profile::runtime_dir()?.join("sessions");
    let owner = previous.and_then(|path| preview_session(Path::new(path), &sessions));
    Ok(owner.unwrap_or("editor").to_owned())
}

fn preview_session<'a>(path: &'a Path, sessions: &Path) -> Option<&'a str> {
    let dir = path.parent()?.strip_prefix(sessions).ok()?;
    let mut parts = dir.iter();
    let id = parts.next()?.to_str()?;
    (is_safe_session_id(id)
        && matches!(Path::new(id).components().next(), Some(std::path::Component::Normal(_)))
        && parts.as_path() == Path::new("artifacts/previews"))
    .then_some(id)
}

fn save_editable_artifact_inner(
    source_path: String,
    source_kind: String,
    content: String,
    options: SaveOptions,
) -> Result<SaveEditableArtifactResult, String> {
    let EditableArtifactPath {
        path,
        kind: actual_kind,
        identity,
    } = validate_editable_artifact_path(&source_path)?;
    if actual_kind == "text" {
        return Err("Plain text files open read-only: saving would rewrite the file in UTF-8 even when it was read as Shift_JIS.".to_string());
    }
    if source_kind != actual_kind {
        return Err("Editable artifact source kind does not match file extension".to_string());
    }
    // A confirmed overwrite drops the two checks below, but never this one: the
    // question is about a changed original, not about another share's file.
    if options.expected_source_identity.as_deref().is_some_and(|opened| leads_to_another_share(opened, &identity)) {
        return Err("ドライブの割り当て先が、編集を始めたときと違うため、保存しませんでした。元の共有先に割り当て直してから、もう一度保存してください。".into());
    }

    // All windows share this gate, including confirmed overwrites. The revision
    // covers our own saves. The mtime check still catches changes from outside.
    let gate = save_gate(identity.clone());
    let mut state = gate.lock().unwrap_or_else(|error| error.into_inner());
    ensure_artifact_file_within_read_limit(&path, "save")?;
    let current_mtime = file_mtime_ms(&path);
    if options
        .expected_source_revision
        .is_some_and(|expected| expected != state.revision)
        || options
            .expected_mtime_ms
            .is_some_and(|expected| current_mtime != Some(expected))
    {
        return Err("原本が変わった".into());
    }
    let next_xml = (actual_kind == "office")
        .then(|| {
            // Confirmed overwrites come from a different document version.
            let lines = options
                .expected_source_revision
                .map(|_| state.lines_at(current_mtime));
            // The live editor still shows the notes from its last save.
            let notes = state
                .word_notes
                .as_ref()
                .filter(|_| state.mtime_ms == current_mtime);
            html_fragment_to_docx_document_xml(&path, &content, lines, notes)
        })
        .transpose()?;
    let (backup_path, outdated) = {
        let original = std::fs::read(&path)
            .map_err(|error| format!("Failed to read original artifact before save: {error}"))?;
        write_backup(&identity, &original, Local::now().format(BACKUP_STAMP))
            .map_err(|error| format!("Failed to write artifact backup: {error}"))?
    };

    if let Some((next_xml, lines, notes)) = next_xml {
        write_docx_document_xml_atomic(&path, &next_xml)?;
        state.word_lines = lines;
        state.word_notes = Some(notes);
    } else {
        let next_content = match (actual_kind.as_str(), options.markdown_input) {
            ("markdown", Some(MarkdownInput::HtmlFragment)) => html_fragment_to_markdown(&content),
            _ => content,
        };
        write_atomic(&path, next_content.as_bytes())?;
    }
    remove_backups(outdated);
    state.revision += 1;
    let source_mtime_ms = file_mtime_ms(&path);
    state.mtime_ms = source_mtime_ms;
    // The source and backup have already been committed. A preview failure
    // must not invite another save of the same revision and another backup.
    let preview = if actual_kind == "html" {
        Ok(path.to_string_lossy().into_owned())
    } else {
        preview_session_for_save(options.preview_path.as_deref())
            .and_then(|session| preview_path_for_artifact(&session, &path, true))
    };
    let preview_warning = preview.is_err();
    let preview_path = preview.unwrap_or_default();

    Ok(SaveEditableArtifactResult {
        preview_warning,
        source_path: path.to_string_lossy().to_string(),
        backup_path: backup_path.to_string_lossy().to_string(),
        preview_path,
        source_mtime_ms,
        source_revision: state.revision,
    })
}

#[tauri::command]
pub async fn save_editable_artifact(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    source_path: String,
    source_kind: String,
    content: String,
    markdown_input: Option<MarkdownInput>,
    preview_path: Option<String>,
    expected_mtime_ms: Option<u64>,
    expected_source_revision: Option<u64>,
    expected_source_identity: Option<String>,
) -> Result<SaveEditableArtifactResult, String> {
    run_blocking("save_editable_artifact", move || {
        save_editable_artifact_inner(
            source_path,
            source_kind,
            content,
            SaveOptions {
                markdown_input,
                preview_path,
                expected_mtime_ms,
                expected_source_revision,
                expected_source_identity,
            },
        )
    })
    .await
}

#[cfg(test)]
mod save_tests;

#[cfg(test)]
mod tests {
    use super::markdown_preview::markdown_to_static_html;
    use super::office::{
        docx_xml_to_html, office_to_static_html, pptx_slide_xml_to_paragraphs, read_zip_text_entry,
        xlsx_shared_strings_xml_to_vec, xlsx_sheet_xml_to_html,
    };
    use super::path_resolve::{
        decode_file_uri, external_markdown_preview_path, external_office_preview_path,
    };
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;

    #[test]
    fn pdf_source_kind_and_previewability_are_case_insensitive() {
        for name in ["report.pdf", "report.PDF"] {
            let path = Path::new(name);
            assert_eq!(artifact_source_kind(path), Some("pdf"));
            assert!(is_previewable_artifact(path));
        }
    }

    #[tokio::test]
    async fn clicked_file_checks_the_exact_name_without_repairing_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("product-1.2 notes.md");
        std::fs::write(&file, b"notes").unwrap();
        let check = |path: &Path| clicked_file_exists(
            crate::ipc_caller::TrustedAppCaller, path.to_string_lossy().into_owned(),
        );
        assert!(check(&file).await.unwrap());
        assert!(!check(&dir.path().join("product-1.2  notes.md")).await.unwrap());
        assert!(!check(dir.path()).await.unwrap());
        assert!(check(Path::new("notes.md")).await.is_err());
    }

    #[test]
    fn pdf_preview_returns_original_path_without_conversion() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.PDF");
        let bytes = b"%PDF-1.4\n%%EOF";
        std::fs::write(&path, bytes).unwrap();
        let preview = preview_path_for_artifact("pdf-preview-test", &path, true).unwrap();
        assert_eq!(preview, path.to_string_lossy());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(preview_path_for_artifact("pdf-preview-test", &path, false).is_err());
    }

    #[test]
    fn pdf_editable_path_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.pdf");
        std::fs::write(&path, b"%PDF-1.4\n%%EOF").unwrap();
        let error = validate_editable_artifact_path(&path.to_string_lossy()).unwrap_err();
        assert!(error.contains("Editable artifact must be"));
    }

    fn write_test_docx(path: &Path, document_xml: &str) {
        let file = File::create(path).unwrap();
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let mut writer = ZipWriter::new(file);
        writer.start_file("[Content_Types].xml", options).unwrap();
        writer
            .write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"#,
            )
            .unwrap();
        writer.start_file("word/document.xml", options).unwrap();
        writer.write_all(document_xml.as_bytes()).unwrap();
        writer.finish().unwrap();
    }

    #[test]
    fn artifact_preview_allows_only_session_files() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().join("session-1");
        let artifacts_dir = session_dir.join("artifacts");
        std::fs::create_dir_all(&artifacts_dir).unwrap();
        let html_path = session_dir.join("out.html");
        let markdown_path = artifacts_dir.join("report.md");
        let office_path = artifacts_dir.join("report.docx");
        let outside_path = dir.path().join("outside.html");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();
        std::fs::write(&markdown_path, "# ok").unwrap();
        std::fs::write(&office_path, "office").unwrap();
        std::fs::write(&outside_path, "<h1>bad</h1>").unwrap();

        assert!(is_allowed_artifact_path(&session_dir, &html_path));
        assert!(is_allowed_artifact_path(&session_dir, &markdown_path));
        assert!(is_allowed_artifact_path(&session_dir, &office_path));
        assert!(!is_allowed_artifact_path(&session_dir, &outside_path));
        assert!(is_previewable_artifact(&markdown_path));
        assert!(is_previewable_artifact(&office_path));
        assert!(is_previewable_artifact(&artifacts_dir.join("notes.txt")));
        assert!(!is_previewable_artifact(&artifacts_dir.join("secret.zip")));
    }

    #[test]
    fn external_preview_allows_absolute_documents_only() {
        let dir = tempfile::tempdir().unwrap();
        let html_path = dir.path().join("report.html");
        let markdown_path = dir.path().join("report.md");
        let word_path = dir.path().join("report.docx");
        let excel_path = dir.path().join("budget.xlsx");
        let powerpoint_path = dir.path().join("deck.pptx");
        let text_path = dir.path().join("notes.txt");
        let archive_path = dir.path().join("secret.zip");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();
        std::fs::write(&markdown_path, "# ok").unwrap();
        std::fs::write(&word_path, "word").unwrap();
        std::fs::write(&excel_path, "excel").unwrap();
        std::fs::write(&powerpoint_path, "powerpoint").unwrap();
        std::fs::write(&text_path, "notes").unwrap();
        std::fs::write(&archive_path, "archive").unwrap();

        assert!(is_allowed_external_artifact_path(&html_path));
        assert!(is_allowed_external_artifact_path(&markdown_path));
        assert!(is_allowed_external_artifact_path(&word_path));
        assert!(is_previewable_artifact(&html_path));
        assert!(is_previewable_artifact(&markdown_path));
        assert!(is_previewable_artifact(&word_path));
        assert!(is_previewable_artifact(&excel_path));
        assert!(is_previewable_artifact(&powerpoint_path));
        assert!(is_previewable_artifact(&text_path));
        assert!(!is_previewable_artifact(&archive_path));
        assert!(!is_allowed_external_artifact_path(Path::new(
            "relative.html"
        )));
    }

    #[test]
    fn external_markdown_preview_writes_under_session_previews() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().join("session-1");
        let outside_markdown = dir.path().join("outside report.md");
        std::fs::write(&outside_markdown, "# ok").unwrap();

        let preview_path = external_markdown_preview_path(&session_dir, &outside_markdown, &outside_markdown).unwrap();
        assert!(preview_path.starts_with(session_dir.join("artifacts").join("previews")));
        assert_eq!(
            preview_path
                .extension()
                .and_then(|extension| extension.to_str()),
            Some("html")
        );
    }

    #[test]
    fn external_office_preview_writes_under_session_previews() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().join("session-1");
        let outside_doc = dir.path().join("outside report.docx");
        std::fs::write(&outside_doc, "office").unwrap();

        let preview_path = external_office_preview_path(&session_dir, &outside_doc, &outside_doc).unwrap();
        assert!(preview_path.starts_with(session_dir.join("artifacts").join("previews")));
        assert_eq!(
            preview_path
                .extension()
                .and_then(|extension| extension.to_str()),
            Some("html")
        );
        assert!(preview_path
            .file_name()
            .and_then(|file_name| file_name.to_str())
            .unwrap()
            .contains(".office.preview.html"));
    }

    #[test]
    fn office_preview_html_escapes_path_and_labels_kind() {
        let path = Path::new(r"C:\Users\example\budget & plan.xlsx");
        let html = office_to_static_html(path);

        assert!(html.contains(">Excel<"));
        assert!(html.contains("budget &amp; plan.xlsx"));
        assert!(html.contains("C:\\Users\\example\\budget &amp; plan.xlsx"));
        assert!(!html.contains("<script"));
    }

    #[test]
    fn docx_xml_preview_renders_paragraphs_and_tables() {
        let html = docx_xml_to_html(
            r#"<w:document xmlns:w="w"><w:body>
                <w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t> world</w:t></w:r></w:p>
                <w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body></w:document>"#,
        );

        assert!(html.contains("<p>Hello world</p>"));
        assert!(html.contains("<table><tbody>"));
        assert!(html.contains("<td>A1</td>"));
        assert!(html.contains("<td>B1</td>"));
    }

    #[test]
    fn docx_tab_stops_add_no_spaces_to_the_text() {
        let html = docx_xml_to_html(
            r#"<w:document xmlns:w="w"><w:body>
                <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="840"/><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr><w:r><w:t>Name</w:t><w:tab/><w:t>Score</w:t></w:r></w:p>
                <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="840"/></w:tabs></w:pPr></w:p>
                <w:tbl><w:tr><w:tc><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="840"/></w:tabs></w:pPr><w:r><w:t>A1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body></w:document>"#,
        );

        assert!(html.contains("<p>Name Score</p>"), "{html}");
        assert!(html.contains("<p><br></p>"), "{html}");
        assert!(html.contains("<td>A1</td>"), "{html}");
    }

    #[test]
    fn docx_xml_preview_renders_word_formatting() {
        let html = docx_xml_to_html(
            r#"<w:document xmlns:w="w" xmlns:m="m"><w:body>
                <w:p>
                    <w:pPr><w:jc w:val="center"/><w:ind w:left="720"/></w:pPr>
                    <w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r>
                    <w:r><w:t> </w:t></w:r>
                    <w:r><w:rPr><w:i/><w:rFonts w:ascii="Aptos"/><w:sz w:val="28"/></w:rPr><w:t>Styled</w:t></w:r>
                </w:p>
                <w:p><w:r><m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></w:r></w:p>
            </w:body></w:document>"#,
        );

        assert!(html.contains(r#"<p style="text-align:center; margin-left:0.50in;">"#));
        assert!(html.contains("<strong>Bold</strong>"));
        assert!(html.contains("<em>Styled</em>"));
        assert!(html.contains("font-family:'Aptos'"));
        assert!(html.contains("font-size:14pt"));
        assert!(html.contains("class=\"mycmux-equation\""));
        assert!(html.contains("x+1"));
    }

    #[test]
    fn docx_xml_preview_renders_extended_run_formatting_and_empty_lines() {
        let html = docx_xml_to_html(
            r##"<w:document xmlns:w="w"><w:body>
                <w:p><w:r><w:rPr><w:u w:val="single"/><w:strike/><w:color w:val="FF0000"/><w:highlight w:val="yellow"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>Marked</w:t></w:r></w:p>
                <w:p><w:r><w:t></w:t></w:r></w:p>
            </w:body></w:document>"##,
        );

        assert!(html.contains("text-decoration:underline line-through"));
        assert!(html.contains("color:#FF0000"));
        assert!(html.contains("background-color:#fff2cc"));
        assert!(html.contains("vertical-align:super"));
        assert!(html.contains("<p><br></p>"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_office_scope_only_allows_the_selected_sessions_preview_directory() {
        use tauri::Manager;

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.security.asset_protocol =
            serde_json::from_value(config["app"]["security"]["assetProtocol"].clone()).unwrap();
        let app = tauri::test::mock_builder().build(context).unwrap();
        let scope = app.asset_protocol_scope();

        // Keep the test home visible so only the runtime directory starts with a dot.
        let home = tempfile::Builder::new().prefix("office-scope-").tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&home);
        let [workbook, deck] = desktop_office_samples(home.path());
        let preview_for = |session: &str, source: &Path| {
            let root = sidetab_session_dir(session).unwrap();
            assert!(root.starts_with(home.path()));
            let info = preview_artifact_uri_for_session_v2_inner(
                session.to_owned(), source.to_str().unwrap().to_owned(),
            ).unwrap();
            PathBuf::from(info.preview_path)
        };
        let sheet = preview_for("selected", &workbook);
        let slides = preview_for("selected", &deck);
        let peer = preview_for("other", &workbook);
        let previews = sheet.parent().unwrap();
        let adjacent = previews.parent().unwrap().join("other.html");
        std::fs::write(&adjacent, "OtherSample").unwrap();
        for path in [&sheet, &slides, &peer, &adjacent] {
            assert!(!scope.is_allowed(path));
        }
        let nested = previews.join("subfolder/other.html");
        let outside = home.path().join(".mycmux-foreign/sessions/selected/artifacts/previews/other.html");
        let unsafe_id = crate::test_profile::runtime_dir().unwrap()
            .join(r"sessions/not\one/artifacts/previews/other.html");
        for path in [&nested, &outside, &unsafe_id] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "Not a preview").unwrap();
        }
        let linked = previews.join("link.html");
        std::os::unix::fs::symlink(&adjacent, &linked).unwrap();
        let initial = asset::sample_request(&sheet).uri().to_string().parse().unwrap();
        let selected = asset::Client::preview(&initial);
        for path in [&sheet, &slides] {
            let request = asset::sample_request(path);
            let folder_url = request.uri().to_string().replace("%2F", "/")
                .replacen("localhost//", "localhost/%2F", 1);
            // No preliminary fetch or grant on a restored window or a reload.
            for (label, url) in [
                ("main", request.uri().to_string()),
                ("mycmux-w2", folder_url.clone()),
                ("main", folder_url.clone()),
                ("main", format!("{folder_url}?mycmux_preview_reload=1")),
            ] {
                let client = asset::Client::for_view(label, app.config()).unwrap();
                let get = tauri::http::Request::builder().uri(url).body(Vec::new()).unwrap();
                let response = client.response(&get, &scope);
                assert_eq!(response.status(), 200);
                assert_eq!(response.headers()["content-type"], "text/html");
                let html = std::str::from_utf8(response.body()).unwrap();
                let (_, body) = html.split_once(r#"<main class="office-preview">"#).unwrap();
                assert!(body.contains("OfficeSample42"));
                assert!(!scope.is_allowed(path));
            }
            assert_eq!(selected.response(&request, &scope).status(), 200);
        }
        let primary = asset::Client::for_view("main", app.config()).unwrap();
        for path in [&adjacent, &nested, &outside, &unsafe_id, &linked] {
            let request = asset::sample_request(path);
            assert_eq!(primary.response(&request, &scope).status(), 403, "{path:?}");
            assert_eq!(selected.response(&request, &scope).status(), 403, "{path:?}");
        }
        assert_eq!(selected.response(&asset::sample_request(&peer), &scope).status(), 403);
        assert!(!scope.is_allowed(&peer));
        scope.forbid_file(&sheet).unwrap();
        assert_eq!(primary.response(&asset::sample_request(&sheet), &scope).status(), 403);
    }

    fn desktop_office_samples(home: &Path) -> [PathBuf; 2] {
        let desktop = home.join("Desktop");
        std::fs::create_dir_all(&desktop).unwrap();
        [
            (
                "preview-sample.xlsx",
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData><row><c t="inlineStr"><is><t>OfficeSample42</t></is></c></row></sheetData></worksheet>"#,
            ),
            (
                "preview-sample.pptx",
                "ppt/slides/slide1.xml",
                r#"<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><a:p><a:r><a:t>OfficeSample42</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>"#,
            ),
        ].map(|(source, part, xml)| {
            let path = desktop.join(source);
            let mut writer = ZipWriter::new(File::create(&path).unwrap());
            writer.start_file(part, SimpleFileOptions::default()).unwrap();
            writer.write_all(xml.as_bytes()).unwrap();
            writer.finish().unwrap();
            path
        })
    }

    #[test]
    fn desktop_spreadsheets_and_slides_keep_the_test_word_in_the_session_preview() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let previews = sidetab_session_dir("office-test").unwrap().join("artifacts").join("previews");
        for path in desktop_office_samples(dir.path()) {
            let source = path.display();
            let info = preview_info_for_artifact("office-test", &path, true).unwrap();
            assert_eq!(info.source_kind, "office");
            assert_eq!(Path::new(&info.preview_path).parent(), Some(previews.as_path()));
            let html = std::fs::read_to_string(&info.preview_path).unwrap();
            let (_, body) = html.split_once(r#"<main class="office-preview">"#).unwrap();
            assert!(body.contains("OfficeSample42"), "{source}");
        }
    }

    #[test]
    fn xlsx_xml_preview_resolves_shared_strings() {
        let shared = xlsx_shared_strings_xml_to_vec(
            r#"<sst><si><t>Name</t></si><si><t>Value</t></si></sst>"#,
        );
        let html = xlsx_sheet_xml_to_html(
            r#"<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>42</v></c></row></sheetData></worksheet>"#,
            &shared,
        );

        assert!(html.contains("<td>Name</td>"));
        assert!(html.contains("<td>Value</td>"));
        assert!(html.contains("<td>42</td>"));
    }

    #[test]
    fn pptx_xml_preview_collects_slide_text() {
        let paragraphs = pptx_slide_xml_to_paragraphs(
            r#"<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>
                <a:p><a:r><a:t>Title</a:t></a:r></a:p>
                <a:p><a:r><a:t>Body</a:t></a:r></a:p>
            </p:spTree></p:cSld></p:sld>"#,
        );

        assert_eq!(paragraphs, vec!["Title".to_string(), "Body".to_string()]);
    }

    #[test]
    fn markdown_preview_filters_raw_html_and_unsafe_links() {
        // The preview renders raw HTML now instead of showing it as text, so
        // the contract moved: nothing dangerous may reach the webview.
        let html = markdown_to_static_html(
            "# レポート\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n- [safe](https://example.com)\n- [js](javascript:alert(1))\n- [bad](file:///C:/Users/example/.ssh/id_rsa)\n\n```\n<div>code</div>\n```",
            None,
        );
        assert!(html.contains(">レポート</h1>"));
        assert!(html.contains("<a href=\"https://example.com\""));
        assert!(html.contains("&lt;div&gt;code&lt;/div&gt;"));
        assert!(!html.contains("<script"));
        assert!(!html.contains("onerror"));
        assert!(!html.contains(" style="));
        assert!(!html.contains("javascript:"));
        // A file on this machine is handed to the pane, which decides what
        // opening it means, rather than being followed by the webview.
        assert!(html.contains("data-mycmux-local-path="));
    }

    #[test]
    fn preview_info_for_html_artifact_returns_source_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let html_path = dir.path().join("report.html");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();

        let info = preview_info_for_artifact("session-1", &html_path, true).unwrap();

        assert_eq!(info.source_kind, "html");
        assert_eq!(
            normalize_preview_path(Path::new(&info.source_path)),
            normalize_preview_path(&html_path)
        );
        assert_eq!(
            normalize_preview_path(Path::new(&info.preview_path)),
            normalize_preview_path(&html_path)
        );
    }

    #[test]
    fn a_source_path_is_spelled_the_way_a_person_would_type_it() {
        // The path travels into the tab and onto the toolbar, so it must not
        // carry Windows' extended-length prefix (`\\?\C:\...`).
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let markdown_path = dir.path().join("report.md");
        std::fs::write(&markdown_path, "# ok\n").unwrap();

        let info = preview_info_for_artifact("session-1", &markdown_path, true).unwrap();
        assert!(Path::new(&info.preview_path).starts_with(dir.path()), "preview output escaped its explicit fixture root: {}", info.preview_path);
        let validated = validate_editable_artifact_path(&markdown_path.to_string_lossy())
            .expect("the file is editable")
            .path;

        assert!(!info.source_path.starts_with(r"\\?\"), "{}", info.source_path);
        assert!(
            !validated.to_string_lossy().starts_with(r"\\?\"),
            "{}",
            validated.display()
        );
        assert_eq!(
            normalize_preview_path(Path::new(&info.source_path)),
            normalize_preview_path(&markdown_path)
        );
    }

    #[test]
    fn save_editable_artifact_creates_backup_before_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let html_path = dir.path().join("report.html");
        std::fs::write(&html_path, "<h1>old</h1>").unwrap();

        let result = save_editable_artifact_inner(
            html_path.to_string_lossy().to_string(),
            "html".to_string(),
            "<!doctype html><html><body><h1>new</h1></body></html>".to_string(),
            SaveOptions::default(),
        )
        .unwrap();

        assert_eq!(
            std::fs::read_to_string(&html_path).unwrap(),
            "<!doctype html><html><body><h1>new</h1></body></html>"
        );
        assert!(Path::new(&result.backup_path).is_file());
        assert_eq!(
            std::fs::read_to_string(&result.backup_path).unwrap(),
            "<h1>old</h1>"
        );
        assert!(result.backup_path.contains("report.html.bak-"));
        let root = crate::test_profile::runtime_dir().unwrap().join("artifact-backups");
        assert!(Path::new(&result.backup_path).starts_with(root));
        assert!(!dir.path().read_dir().unwrap().any(|entry|
            entry.unwrap().file_name().to_string_lossy().contains(".bak-")));
    }

    #[test]
    fn a_text_file_opens_but_cannot_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let text_path = dir.path().join("notes.txt");
        // Shift_JIS, which read_to_string would have refused outright.
        std::fs::write(&text_path, [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]).unwrap();

        let source = read_editable_artifact_inner(text_path.to_string_lossy().to_string())
            .expect("a text file opens");
        assert_eq!(source.source_kind, "text");
        assert!(source.content.contains("日本語"), "{}", source.content);
        assert!(source.content.contains("Shift_JIS"), "{}", source.content);

        // Saving would write the editor's UTF-8 over a Shift_JIS file and
        // change its encoding without saying so.
        let error = save_editable_artifact_inner(
            text_path.to_string_lossy().to_string(),
            "text".to_string(),
            "rewritten".to_string(),
            SaveOptions::default(),
        )
        .map(|_| ())
        .expect_err("a text file does not save");
        assert!(error.contains("read-only"), "{error}");
        assert_eq!(std::fs::read(&text_path).unwrap().len(), 7);
    }

    #[test]
    fn save_editable_artifact_rejects_invalid_targets() {
        let dir = tempfile::tempdir().unwrap();
        let text_path = dir.path().join("secret.txt");
        let markdown_path = dir.path().join("report.md");
        let office_path = dir.path().join("report.xlsx");
        std::fs::write(&text_path, "secret").unwrap();
        std::fs::write(&markdown_path, "# ok").unwrap();
        std::fs::write(&office_path, "office").unwrap();

        assert!(save_editable_artifact_inner(
            "relative.html".to_string(),
            "html".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
        assert!(save_editable_artifact_inner(
            dir.path()
                .join("missing.html")
                .to_string_lossy()
                .to_string(),
            "html".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
        assert!(save_editable_artifact_inner(
            text_path.to_string_lossy().to_string(),
            "html".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
        assert!(save_editable_artifact_inner(
            dir.path().to_string_lossy().to_string(),
            "html".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
        assert!(save_editable_artifact_inner(
            markdown_path.to_string_lossy().to_string(),
            "html".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
        assert!(save_editable_artifact_inner(
            office_path.to_string_lossy().to_string(),
            "office".to_string(),
            "x".to_string(),
            SaveOptions::default(),
        )
        .is_err());
    }

    #[test]
    fn word_save_keeps_line_markers_with_the_revision_across_live_saves() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("revision.docx");
        let source_path = path.to_string_lossy().into_owned();
        write_test_docx(
            &path,
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:spacing w:line="360"/></w:pPr><w:r><w:t>一行目の文です。</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>最後の行です。</w:t></w:r></w:p></w:body></w:document>"#,
        );
        let read = || read_editable_artifact_inner(source_path.clone()).unwrap();
        let save = |revision, html: String| {
            save_editable_artifact_inner(
                source_path.clone(),
                "office".to_owned(),
                html,
                SaveOptions {
                    expected_source_revision: Some(revision),
                    ..Default::default()
                },
            )
        };
        let initial = read();
        assert_eq!(initial.content.matches("data-mycmux-line").count(), 3);
        assert!(initial.content.contains(r#"<table data-mycmux-line="1">"#));
        assert!(!office_to_static_html(&path).contains("data-mycmux-line"));
        let edited = initial.content.replace(
            "一行目の文です。",
            r#"一行目</p><p data-mycmux-line="0">の文です。"#,
        );
        let first = save(initial.source_revision, edited.clone()).unwrap();
        let reopened = read();
        assert_eq!(reopened.source_revision, first.source_revision);
        assert_eq!(
            reopened.content.matches(r#"data-mycmux-line="0""#).count(),
            2
        );
        assert!(reopened.content.contains(r#"<table data-mycmux-line="1">"#));
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            matches!(save(initial.source_revision, initial.content), Err(msg) if msg == "原本が変わった")
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let next = edited
            .replace("の文です。", "の文章です。")
            .replace("最後の行です。", "末尾です。");
        let second = save(first.source_revision, next).unwrap();
        let saved = read_zip_text_entry(&path, "word/document.xml").unwrap();
        assert_eq!(saved.matches("w:spacing").count(), 2);
        assert!(saved.contains("の文章です。") && saved.contains("末尾です。"));
        assert!(!saved.contains("data-mycmux-line"));
        assert_eq!(read().source_revision, second.source_revision);
    }

    #[test]
    fn save_docx_serializes_body_and_creates_backup() {
        let dir = tempfile::tempdir().unwrap();
        let docx_path = dir.path().join("report.docx");
        write_test_docx(
            &docx_path,
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Old</w:t></w:r></w:p><w:sectPr/></w:body></w:document>"#,
        );

        let result = save_editable_artifact_inner(
            docx_path.to_string_lossy().to_string(),
            "office".to_string(),
            r#"<h1>Title</h1><p>Hello <strong>bold</strong> <em>italic</em></p><table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>"#.to_string(),
            SaveOptions::default(),
        )
        .unwrap();

        assert!(Path::new(&result.backup_path).is_file());
        assert!(Path::new(&result.preview_path).is_file());
        let saved_xml = read_zip_text_entry(&docx_path, "word/document.xml").unwrap();
        assert!(saved_xml.contains("Heading1"));
        assert!(saved_xml.contains("Hello "));
        assert!(saved_xml.contains("<w:b/>"));
        assert!(saved_xml.contains("<w:i/>"));
        assert!(saved_xml.contains("<w:tbl>"));
        assert!(saved_xml.contains(">A<"));
        let preview_html = docx_to_html(&docx_path).unwrap();
        assert!(preview_html.contains("<td>A</td>"));
        assert!(preview_html.contains("<td>B</td>"));
    }

    #[test]
    fn save_docx_serializes_word_editor_formatting() {
        let dir = tempfile::tempdir().unwrap();
        let docx_path = dir.path().join("formatted.docx");
        write_test_docx(
            &docx_path,
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Old</w:t></w:r></w:p><w:sectPr/></w:body></w:document>"#,
        );

        let result = save_editable_artifact_inner(
            docx_path.to_string_lossy().to_string(),
            "office".to_string(),
            r#"<p style="text-align:right;margin-left:0.5in">Hello <span style="font-family: Aptos; font-size: 14pt"><strong>bold</strong></span> <span class="mycmux-equation" data-mycmux-equation="x^2">x^2</span></p>"#.to_string(),
            SaveOptions::default(),
        )
        .unwrap();

        assert!(Path::new(&result.backup_path).is_file());
        let saved_xml = read_zip_text_entry(&docx_path, "word/document.xml").unwrap();
        assert!(saved_xml.contains(r#"<w:jc w:val="right"/>"#));
        assert!(saved_xml.contains(r#"<w:ind w:left="720"/>"#));
        assert!(
            saved_xml.contains(r#"<w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Aptos"/>"#)
        );
        assert!(saved_xml.contains(r#"<w:sz w:val="28"/>"#));
        assert!(saved_xml.contains(r#"<w:rStyle w:val="MycmuxEquation"/>"#));
        assert!(saved_xml.contains("x^2"));
        let preview_html = docx_to_html(&docx_path).unwrap();
        assert!(preview_html.contains("text-align:right"));
        assert!(preview_html.contains("class=\"mycmux-equation\""));
    }

    #[test]
    fn save_docx_serializes_extended_run_formatting() {
        let dir = tempfile::tempdir().unwrap();
        let docx_path = dir.path().join("extended.docx");
        write_test_docx(
            &docx_path,
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Old</w:t></w:r></w:p><w:sectPr/></w:body></w:document>"#,
        );

        save_editable_artifact_inner(
            docx_path.to_string_lossy().to_string(),
            "office".to_string(),
            r##"<p><span style="text-decoration: underline line-through; color: #00AAFF; background-color: #fff2cc; vertical-align: super">Marked</span></p>"##.to_string(),
            SaveOptions::default(),
        )
        .unwrap();

        let saved_xml = read_zip_text_entry(&docx_path, "word/document.xml").unwrap();
        assert!(saved_xml.contains(r#"<w:u w:val="single"/>"#));
        assert!(saved_xml.contains("<w:strike/>"));
        assert!(saved_xml.contains(r#"<w:color w:val="00AAFF"/>"#));
        assert!(saved_xml.contains(r#"<w:highlight w:val="yellow"/>"#));
        assert!(saved_xml.contains(r#"<w:vertAlign w:val="superscript"/>"#));
    }

    #[test]
    fn save_docx_rejects_unsupported_complex_word_features() {
        let dir = tempfile::tempdir().unwrap();
        let docx_path = dir.path().join("image.docx");
        write_test_docx(
            &docx_path,
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:drawing/></w:r></w:p><w:sectPr/></w:body></w:document>"#,
        );

        let error = match save_editable_artifact_inner(
            docx_path.to_string_lossy().to_string(),
            "office".to_string(),
            "<p>Edited</p>".to_string(),
            SaveOptions::default(),
        ) {
            Ok(_) => panic!("complex Word document should be rejected"),
            Err(error) => error,
        };
        assert!(error.contains("画像") && error.contains("既定のアプリで開く"));
        let saved_xml = read_zip_text_entry(&docx_path, "word/document.xml").unwrap();
        assert!(saved_xml.contains("<w:drawing/>"));
        assert!(!saved_xml.contains("Edited"));
    }

    #[test]
    fn markdown_dom_serializer_preserves_common_blocks_and_table_html() {
        let markdown = html_fragment_to_markdown(
            r#"
            <h2>Summary</h2>
            <p>Hello <strong>bold</strong> <em>italic</em> <a href="https://example.com">link</a></p>
            <ul><li>First</li><li>Second</li></ul>
            <ol><li>One</li><li>Two</li></ol>
            <pre><code>let x = 1;</code></pre>
            <table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>
            "#,
        );

        assert!(markdown.contains("## Summary"));
        assert!(markdown.contains("Hello **bold** *italic* [link](https://example.com)"));
        assert!(markdown.contains("- First\n- Second"));
        assert!(markdown.contains("1. One\n2. Two"));
        assert!(markdown.contains("```\nlet x = 1;\n```"));
        assert!(markdown.contains("<table>"));
        assert!(markdown.contains("<td>A</td>"));
    }

    #[test]
    fn save_markdown_serializes_dom_and_keeps_table_as_html() {
        let dir = tempfile::tempdir().unwrap();
        let markdown_path = dir.path().join("report.md");
        std::fs::write(&markdown_path, "# old").unwrap();

        let result = save_editable_artifact_inner(
            markdown_path.to_string_lossy().to_string(),
            "markdown".to_string(),
            "<h1>New</h1><p>See <a href=\"https://example.com\">link</a></p><table><tbody><tr><td>A</td></tr></tbody></table>".to_string(),
            SaveOptions {
                markdown_input: Some(MarkdownInput::HtmlFragment),
                ..Default::default()
            },
        )
        .unwrap();
        let saved = std::fs::read_to_string(&markdown_path).unwrap();

        assert!(saved.contains("# New"));
        assert!(saved.contains("[link](https://example.com)"));
        assert!(saved.contains("<table>"));
        assert!(Path::new(&result.backup_path).is_file());
        assert!(Path::new(&result.preview_path).is_file());
    }

    #[test]
    fn markdown_editor_reads_and_saves_raw_text() {
        let dir = tempfile::tempdir().unwrap();
        let markdown_path = dir.path().join("raw.md");
        let raw = "# Title\n\n- keep\n- markdown\n\n```rust\nlet x = 1;\n```\n";
        std::fs::write(&markdown_path, raw).unwrap();

        let source =
            read_editable_artifact_inner(markdown_path.to_string_lossy().to_string()).unwrap();
        assert_eq!(source.raw_content.as_deref(), Some(raw));

        let next = "# Next\n\nText with **markdown** syntax.\n";
        save_editable_artifact_inner(
            markdown_path.to_string_lossy().to_string(),
            "markdown".to_string(),
            next.to_string(),
            SaveOptions {
                markdown_input: Some(MarkdownInput::Source),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&markdown_path).unwrap(), next);
    }

    #[test]
    fn preview_and_editor_reject_unsupported_paths_before_lookup() {
        for remote in [
            #[cfg(not(windows))]
            r"\\fileserver.example.test\share\a.md",
            #[cfg(not(windows))]
            "//fileserver.example.test/share/a.html",
            "file://host/share/a.docx",
            r"\\?\UNC\host\share\a.pdf",
            r"\\.\C:\docs\a.md",
        ] {
            // Even session validation must come after the disk-free target check.
            assert_eq!(
                preview_path_for_artifact("../invalid", Path::new(remote), true).unwrap_err(),
                "Artifact path must be local",
            );
            assert_eq!(
                validate_editable_artifact_path(remote).unwrap_err(),
                "Artifact path must be local",
            );
        }
        for encoded in ["%2F%2Fhost/share/a.md", "file://%68ost/share/a.pdf"] {
            assert_eq!(artifact_path_from_uri(encoded).unwrap_err(), "Artifact path must be local");
        }
    }

    #[test]
    fn artifact_save_uses_only_managed_session_hints() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let owned = sidetab_session_dir("owner")
            .unwrap()
            .join("artifacts/previews/sample.html");
        let formatted = owned.to_string_lossy().replace('\\', "/");
        assert_eq!(preview_session_for_save(Some(&formatted)).unwrap(), "owner");
        let foreign = dir
            .path()
            .join("sessions/other/artifacts/previews/sample.html");
        assert_eq!(
            preview_session_for_save(foreign.to_str()).unwrap(),
            "editor"
        );
        let old = dir.path().join("report.preview.html");
        assert_eq!(preview_session_for_save(old.to_str()).unwrap(), "editor");
        assert!(!old.exists());
    }

    #[test]
    fn text_preview_keeps_the_session_neighbor_intact() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let folder = sidetab_session_dir("owner").unwrap().join("artifacts");
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("notes.txt");
        let neighbor = folder.join("notes.text.preview.html");
        std::fs::write(&path, "before").unwrap();
        std::fs::write(&neighbor, "independent file").unwrap();
        let preview = preview_path_for_artifact("owner", &path, false).unwrap();
        assert!(Path::new(&preview).starts_with(folder.join("previews")));
        assert_eq!(
            std::fs::read_to_string(neighbor).unwrap(),
            "independent file"
        );
    }

    #[test]
    fn markdown_source_preserves_html_openers_and_line_breaks() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("draft.md");
        for opener in ["<!-- keep this note -->", "<div class=\"lead\">Title</div>"] {
            let original = format!("{opener}\n\n# Plan\n\n- one\n- two\n");
            std::fs::write(&path, &original).unwrap();
            let source = read_editable_artifact_inner(path.to_string_lossy().into_owned()).unwrap();
            let edited = format!(
                "{}- three\n\n<script>unsafe()</script>\n",
                source.raw_content.unwrap()
            );
            let result = save_editable_artifact_inner(
                source.source_path,
                source.source_kind,
                edited.clone(),
                SaveOptions {
                    markdown_input: Some(MarkdownInput::Source),
                    ..Default::default()
                },
            )
            .unwrap();

            assert_eq!(std::fs::read(&path).unwrap(), edited.as_bytes());
            assert_eq!(
                std::fs::read(result.backup_path).unwrap(),
                original.as_bytes()
            );
            let preview = std::fs::read_to_string(result.preview_path).unwrap();
            assert!(!preview.contains("<script>unsafe()"));
        }
    }

    fn check_managed_preview(kind: &str, in_session: bool) {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let session = sidetab_session_dir("owner").unwrap();
        let folder = if in_session {
            session.join("artifacts")
        } else {
            dir.path().join("shared")
        };
        std::fs::create_dir_all(&folder).unwrap();
        let (path, sibling, content) = if kind == "office" {
            let path = folder.join("report.docx");
            write_test_docx(
                &path,
                r#"<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Before</w:t></w:r></w:p></w:body></w:document>"#,
            );
            (
                path,
                folder.join("report.office.preview.html"),
                "<p>After</p>",
            )
        } else {
            let path = folder.join("report.md");
            std::fs::write(&path, "# Before").unwrap();
            (path, folder.join("report.preview.html"), "# After")
        };
        let user_bytes = b"unrelated html\x00\xff";
        std::fs::write(&sibling, user_bytes).unwrap();
        let info = preview_info_for_artifact("owner", &path, !in_session).unwrap();
        assert!(
            std::fs::read(&sibling).unwrap() == user_bytes,
            "neighbor was overwritten"
        );
        assert!(
            Path::new(&info.preview_path).starts_with(session.join("artifacts").join("previews"))
        );
        let before = std::fs::read(&info.preview_path).unwrap();
        // A direct write through the existing file would also alter this hard link.
        let old = dir.path().join("old-preview");
        std::fs::hard_link(&info.preview_path, &old).unwrap();
        let saved = save_editable_artifact_inner(
            info.source_path,
            info.source_kind,
            content.to_owned(),
            SaveOptions {
                markdown_input: Some(MarkdownInput::Source),
                preview_path: Some(info.preview_path.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            std::fs::read(&sibling).unwrap() == user_bytes,
            "neighbor was overwritten"
        );
        assert_eq!(saved.preview_path, info.preview_path);
        assert!(std::fs::read_to_string(&saved.preview_path)
            .unwrap()
            .contains("After"));
        assert_eq!(std::fs::read(&old).unwrap(), before);

        let later = dir.path().join("saved-preview");
        std::fs::hard_link(&saved.preview_path, &later).unwrap();
        let previous = std::fs::read(&later).unwrap();
        if kind == "office" {
            write_test_docx(
                &path,
                r#"<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Later</w:t></w:r></w:p></w:body></w:document>"#,
            );
        } else {
            std::fs::write(&path, "# Later").unwrap();
        }
        let refreshed = preview_info_for_artifact("owner", &path, !in_session).unwrap();
        assert_eq!(refreshed.preview_path, saved.preview_path);
        assert!(std::fs::read_to_string(&refreshed.preview_path)
            .unwrap()
            .contains("Later"));
        assert_eq!(std::fs::read(&later).unwrap(), previous);
        assert!(
            std::fs::read(&sibling).unwrap() == user_bytes,
            "neighbor was overwritten"
        );
    }

    #[test]
    fn markdown_preview_never_overwrites_external_neighbor() {
        check_managed_preview("markdown", false);
    }

    #[test]
    fn word_preview_never_overwrites_external_neighbor() {
        check_managed_preview("office", false);
    }

    #[test]
    fn markdown_preview_never_overwrites_session_neighbor() {
        check_managed_preview("markdown", true);
    }

    #[test]
    fn word_preview_never_overwrites_session_neighbor() {
        check_managed_preview("office", true);
    }

    #[test]
    fn editor_r2_time_mismatch_does_not_write_or_back_up() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("shared.md");
        std::fs::write(&path, "other writer").unwrap();
        let observed = file_mtime_ms(&path).unwrap() - 1;
        let result = save_editable_artifact_inner(
            path.to_string_lossy().into_owned(),
            "markdown".into(),
            "local".into(),
            SaveOptions { expected_mtime_ms: Some(observed), ..Default::default() },
        );
        assert_eq!(result.err().as_deref(), Some("原本が変わった"));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "other writer");
        assert!(!crate::test_profile::runtime_dir().unwrap().join("artifact-backups").exists());
        assert!(!dir.path().read_dir().unwrap().any(|entry|
            entry.unwrap().file_name().to_string_lossy().contains(".bak-")));
    }

    #[test]
    fn editor_r2_preview_failure_keeps_the_successful_save() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("saved.md");
        std::fs::write(&path, "before").unwrap();
        let sessions = crate::test_profile::runtime_dir().unwrap().join("sessions");
        assert!(sessions.starts_with(dir.path()));
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("editor"), "not a directory").unwrap();
        let saved = save_editable_artifact_inner(
            path.to_string_lossy().into_owned(),
            "markdown".into(),
            "after".into(),
            SaveOptions { expected_mtime_ms: file_mtime_ms(&path), ..Default::default() },
        ).unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "after");
        assert_eq!(std::fs::read_to_string(&saved.backup_path).unwrap(), "before");
        let result = serde_json::to_value(saved).unwrap();
        assert_eq!(result["previewWarning"], true);
        assert_eq!(result["sourceRevision"], 1);
    }

    #[cfg(windows)]
    #[test]
    fn explicit_unc_html_is_resolved_without_searching_the_share() {
        let path = r"\\fileserver.example.test\share\report%20final.html";
        assert_eq!(artifact_path_from_uri(path).unwrap(), Path::new(path));
        let normalized = "//fileserver.example.test/share/report%20final.html";
        assert_eq!(artifact_path_from_uri(normalized).unwrap(), Path::new(path));
    }

    #[cfg(windows)]
    #[test]
    fn explicit_unc_html_passes_only_the_external_preview_gate() {
        // An invalid session stops the preview before any filesystem access.
        let path = Path::new(r"\\fileserver.example.test\share\doc.html");
        assert_eq!(
            preview_path_for_artifact("../invalid", path, true).unwrap_err(),
            "Invalid session id"
        );
        assert_eq!(
            preview_path_for_artifact("../invalid", path, false).unwrap_err(),
            "Artifact path must be local"
        );
    }

    #[cfg(windows)]
    #[test]
    fn explicit_unc_html_keeps_the_selected_source_after_canonicalization() {
        let canonical = Path::new(r"\\?\UNC\fileserver.example.test\share\doc.html");
        for path in [
            Path::new(r"\\fileserver.example.test\share\doc.html"),
            Path::new("//fileserver.example.test/share/doc.html"),
        ] {
            assert_eq!(checked_artifact_source(path, canonical).unwrap(), path);
            assert_eq!(artifact_source_kind(path), Some("html"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn mapped_documents_keep_the_selected_drive_and_share_the_unc_save_identity() {
        for ext in ["html", "md", "docx", "xlsx", "pdf"] {
            let unc = PathBuf::from(format!(r"\\server\docs\file.{ext}"));
            let canonical = PathBuf::from(format!(r"\\?\UNC\server\docs\file.{ext}"));
            for drive in [r"X:\", "x:/", r"\\?\X:\"] {
                let path = PathBuf::from(format!("{drive}file.{ext}"));
                assert!(is_previewable_artifact(&path));
                for resolved in [&canonical, &unc] {
                    assert_eq!(checked_artifact_source(&path, resolved).unwrap(), path);
                }
            }
            let selected = save_identity(unc);
            let mapped = save_identity(canonical);
            assert_eq!(selected, mapped);
            assert_eq!(backup_dir(&selected).unwrap(), backup_dir(&mapped).unwrap());
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_assigned_to_another_share_leads_to_another_file() {
        let opened = r"\\server\docs\plan.md";
        for now in [opened, r"\\server\docs\Plan.md"] {
            assert!(!leads_to_another_share(opened, Path::new(now)), "{now}");
        }
        for (from, now) in [
            (opened, r"\\other\docs\plan.md"),
            (opened, r"\\server\other\plan.md"),
            (opened, r"\\server\docs\team\plan.md"),
            (opened, r"X:\plan.md"),
            (r"X:\plan.md", opened),
        ] {
            assert!(leads_to_another_share(from, Path::new(now)), "{from} -> {now}");
        }
        // Windows spells a mapped drive's file this way. The saved spelling must
        // still be read as a share, or the check would pass everything.
        let saved = |path: &str| save_identity(PathBuf::from(path));
        let opened = saved(r"\\?\UNC\Server\Docs\plan.md");
        assert!(!leads_to_another_share(&opened.to_string_lossy(), &saved(r"\\server\docs\plan.md")));
        assert!(leads_to_another_share(&opened.to_string_lossy(), &saved(r"\\?\UNC\other\docs\plan.md")));
        // A folder renamed on a local drive keeps the checks it had.
        assert!(!leads_to_another_share(r"C:\docs\plan.md", Path::new(r"C:\archive\plan.md")));
    }

    #[cfg(windows)]
    #[test]
    fn mapped_documents_still_reject_unsafe_sources_and_targets() {
        let selected = Path::new(r"X:\docs\file.md");
        for resolved in [
            r"\\?\UNC\server\pipe\file.md",
            r"\\?\UNC\server\docs\AUX.md",
            r"\\?\UNC\server\docs\file:stream.md",
            r"\\.\pipe\file.md",
        ] {
            assert!(checked_artifact_source(selected, Path::new(resolved)).is_err());
        }
        let resolved = Path::new(r"\\?\UNC\server\docs\file.md");
        for path in [r"X:file.md", r"X:\NUL.md", r"X:\file:stream.md", r"\\?\UNC\server\docs\file.md"] {
            assert!(checked_artifact_source(Path::new(path), resolved).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_selected_share_cannot_redirect_the_editor_to_another_share_or_a_device() {
        let selected = Path::new(r"\\fileserver.example.test\share\doc.html");
        for resolved in [
            r"\\?\UNC\other.example.test\share\doc.html",
            r"\\fileserver.example.test\other\doc.html",
            r"\\?\UNC\fileserver.example.test\share\NUL.html",
            r"\\?\UNC\fileserver.example.test\share\doc:stream.html",
        ] {
            assert!(checked_artifact_source(selected, Path::new(resolved)).is_err());
        }
        for unsafe_path in [
            r"\\fileserver.example.test\pipe\doc.html",
            r"\\fileserver.example.test\share:stream\doc.html",
            r"\\fileserver.example.test\share\doc:stream.html",
            r"\\fileserver.example.test\share\AUX.html",
            r"\\?\UNC\fileserver.example.test\share\doc.html",
            "//?/UNC/fileserver.example.test/share/doc.html",
            "//./pipe/doc.html",
        ] {
            assert!(
                require_artifact_path(Path::new(unsafe_path), true).is_err(),
                "{unsafe_path}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn editor_r2_wsl_preview_uses_the_accepted_path_for_access() {
        let path = Path::new(r"\\wsl$\Ubuntu\home\a.md");
        let canonical = Path::new(r"\\?\UNC\wsl$\Ubuntu\home\a.md");
        assert_eq!(checked_artifact_source(path, canonical).unwrap(), path);
        assert!(checked_artifact_source(path, Path::new(r"\\?\UNC\host\share\a.md")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn editor_r2_preview_resolves_links_from_the_original_path() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let real = dir.path().join("report.md");
        std::fs::write(&real, "[link](next.md)").unwrap();
        let alias = dir.path().join("via-alias");
        std::fs::create_dir(&alias).unwrap();
        let path = alias.join("report.md");
        std::os::unix::fs::symlink(&real, &path).unwrap();
        std::fs::write(alias.join("next.md"), "next").unwrap();
        let preview = preview_path_for_artifact("editor", &path, true).unwrap();
        assert!(std::fs::read_to_string(preview).unwrap().contains("via-alias/next.md"));
    }

    #[test]
    fn saving_markdown_creates_no_sibling_preview() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("share.md");
        std::fs::write(&path, "# Old").unwrap();
        let saved = save_editable_artifact_inner(
            path.to_string_lossy().into_owned(),
            "markdown".into(),
            "# New".into(),
            SaveOptions {
                markdown_input: Some(MarkdownInput::Source),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!dir.path().join("share.preview.html").exists());
        assert!(Path::new(&saved.preview_path).starts_with(dir.path()));
    }

    #[test]
    fn safe_session_id_rejects_path_segments() {
        assert!(is_safe_session_id("pane-123"));
        assert!(!is_safe_session_id("../secret"));
        assert!(!is_safe_session_id("pane/secret"));
        assert!(!is_safe_session_id("pane\\secret"));
        assert!(!is_safe_session_id("."));
        assert!(!is_safe_session_id(""));
    }

    #[test]
    fn file_uri_decode_preserves_utf8_names() {
        assert_eq!(
            decode_file_uri("C:/Users/example/%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88.md"),
            "C:/Users/example/レポート.md"
        );
        assert_eq!(
            decode_file_uri("C:/Users/example/レポート.md"),
            "C:/Users/example/レポート.md"
        );
    }

    #[test]
    fn file_uri_decode_survives_a_percent_before_a_multibyte_char() {
        // Reading the two hex digits by slicing the &str panicked whenever the
        // '%' was followed by a multi-byte character, and this runs over every
        // line scanned for path links - a Japanese sentence or a box-drawing
        // rule in ordinary terminal output was enough to hit it repeatedly.
        assert_eq!(decode_file_uri("100%。次へ"), "100%。次へ");
        assert_eq!(decode_file_uri("│ 50% │"), "│ 50% │");
        assert_eq!(decode_file_uri("%E3%83%AC%あ"), "レ%あ");
        // A trailing '%' has no digits left to read.
        assert_eq!(decode_file_uri("done 100%"), "done 100%");
        assert_eq!(decode_file_uri("%"), "%");
        assert_eq!(decode_file_uri("%4"), "%4");
        // Non-hex after '%' stays literal rather than being consumed.
        assert_eq!(decode_file_uri("%zz"), "%zz");
    }

    #[cfg(windows)]
    #[test]
    fn artifact_path_from_raw_windows_path_trims_cli_decoration() {
        let path = artifact_path_from_uri(r"C:\Users\example\report.html＋＋＋").unwrap();
        assert_eq!(
            path.file_name().and_then(|file_name| file_name.to_str()),
            Some("report.html")
        );
    }

    #[test]
    fn artifact_path_from_uri_repairs_soft_wrap_padding_before_separator() {
        let dir = tempfile::tempdir().unwrap();
        let nested_dir = dir.path().join("folder");
        std::fs::create_dir_all(&nested_dir).unwrap();
        let html_path = nested_dir.join("report.html");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();

        let uri = html_path
            .to_string_lossy()
            .replace('\\', "/")
            .replace("/report.html", "   /report.html");
        let path = artifact_path_from_uri(&uri).unwrap();

        assert_eq!(
            normalize_preview_path(&path),
            normalize_preview_path(&html_path)
        );
    }

    #[test]
    fn artifact_path_from_uri_collapses_soft_wrap_padding_between_words() {
        let dir = tempfile::tempdir().unwrap();
        let spaced_dir = dir.path().join("company Dropbox");
        std::fs::create_dir_all(&spaced_dir).unwrap();
        let html_path = spaced_dir.join("report.html");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();

        let uri = html_path
            .to_string_lossy()
            .replace('\\', "/")
            .replace("company Dropbox", "company   Dropbox");
        let path = artifact_path_from_uri(&uri).unwrap();

        assert_eq!(
            normalize_preview_path(&path),
            normalize_preview_path(&html_path)
        );
    }

    #[test]
    fn artifact_path_from_uri_repairs_missing_space_at_wrap_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let spaced_dir = dir.path().join("company Dropbox");
        std::fs::create_dir_all(&spaced_dir).unwrap();
        let html_path = spaced_dir.join("report.html");
        std::fs::write(&html_path, "<h1>ok</h1>").unwrap();

        let uri = html_path
            .to_string_lossy()
            .replace('\\', "/")
            .replace("company Dropbox", "companyDropbox");
        let path = artifact_path_from_uri(&uri).unwrap();

        assert_eq!(
            normalize_preview_path(&path),
            normalize_preview_path(&html_path)
        );
    }
}
