//! Bounded, read-only title adapters. Transcripts are evidence, never instructions.
mod claude;
mod codex;
pub mod material;
mod material_batch;
pub mod name_material;
pub mod name_store;
mod naming_sources;

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(Clone, Deserialize)]
pub struct TitleRequest {
    pub tab_id: String,
    pub agent_kind: String,
    pub agent_session_id: Option<String>,
    pub cwd: String,
}
#[derive(Clone, Default, Serialize)]
pub struct SessionTitles {
    pub tab_id: String,
    pub session_title: Option<String>,
    pub task_title: Option<String>,
    pub history_status: &'static str,
}
#[derive(Clone, Copy, Serialize)]
pub struct TitleCapabilities {
    pub session_title: bool,
}
#[derive(Clone, Default)]
pub(super) struct Evidence {
    title: Option<String>,
    prompt: Option<String>,
}
struct Adapter {
    kind: &'static str,
    capabilities: TitleCapabilities,
    locate: fn(&TitleRequest) -> Option<PathBuf>,
    read: fn(&Path) -> Evidence,
}
const ADAPTERS: &[Adapter] = &[
    Adapter {
        kind: "claude",
        capabilities: TitleCapabilities {
            session_title: true,
        },
        locate: claude::locate,
        read: claude::read,
    },
    Adapter {
        kind: "claude-codex",
        capabilities: TitleCapabilities {
            session_title: true,
        },
        locate: claude::locate_codex_wrapper,
        read: claude::read,
    },
    Adapter {
        kind: "codex",
        capabilities: TitleCapabilities {
            session_title: false,
        },
        locate: codex::locate,
        read: codex::read,
    },
    Adapter {
        kind: "grok",
        capabilities: TitleCapabilities {
            session_title: false,
        },
        locate: locate_grok,
        // Names come from the shared event adapter; grok stores no title to read.
        read: |_| Evidence::default(),
    },
];
fn locate_grok(request: &TitleRequest) -> Option<PathBuf> {
    use crate::{agent_home_roots, cli_accounts::CliProvider};
    let session = request.agent_session_id.as_deref().filter(|id| valid_session(id))?;
    let roots = if request.tab_id.is_empty() {
        agent_home_roots::all(CliProvider::Grok)
    } else {
        agent_home_roots::for_tab(CliProvider::Grok, &request.tab_id).ok()?
    };
    locate_grok_in_roots(&roots, session)
}
fn locate_grok_in_roots(roots: &[crate::agent_home_roots::RecordRoot], session: &str) -> Option<PathBuf> {
    use crate::agent_home_roots::{find_unique_with_global, record_path_allowed};
    let modified = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    find_unique_with_global(roots, crate::cli_accounts::CliProvider::Grok, session,
        // <root>/<cwd group>/<id>/updates.jsonl. Looked up directly so a name poll does not
        // walk every conversation of the shared home; account homes are still walked.
        |root| std::fs::read_dir(root).into_iter().flatten().flatten()
            .map(|group| group.path().join(session).join("updates.jsonl"))
            .filter(|path| record_path_allowed(path) && path.is_file())
            .collect(),
        |candidate, previous| modified(candidate) >= modified(previous))
        .ok().flatten().map(|(_, path)| path)
}
pub fn capabilities(kind: &str) -> TitleCapabilities {
    ADAPTERS
        .iter()
        .find(|a| a.kind == kind)
        .map(|a| a.capabilities)
        .unwrap_or(TitleCapabilities {
            session_title: false,
        })
}
#[derive(Hash, Eq, PartialEq)]
struct FileKey {
    path: PathBuf,
    len: u64,
    mtime: SystemTime,
}
fn file_key(path: &Path) -> Option<FileKey> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() {
        return None;
    }
    Some(FileKey {
        path: path.into(),
        len: m.len(),
        mtime: m.modified().ok()?,
    })
}
static CACHE: OnceLock<Mutex<HashMap<FileKey, Evidence>>> = OnceLock::new();
static HEADINGS: OnceLock<Mutex<HashMap<FileKey, Option<String>>>> = OnceLock::new();
const CACHE_LIMIT: usize = 512;

pub(super) fn chunk(path: &Path, budget: u64, tail: bool) -> Option<Vec<u8>> {
    let mut file = crate::transcript_io::TranscriptFile::open("agent_titles", path).ok()?;
    let start = if tail {
        file.metadata().ok()?.len().saturating_sub(budget)
    } else {
        0
    };
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(budget).read_to_end(&mut bytes).ok()?;
    // Parse complete JSON values only. A valid first line must not be discarded
    // when the bounded window happens to begin exactly at a record boundary.
    Some(bytes)
}
pub(super) fn records(bytes: &[u8]) -> impl Iterator<Item = serde_json::Value> + '_ {
    bytes
        .split(|b| *b == b'\n')
        .filter(|line| line.len() <= 1024 * 1024)
        .filter_map(|line| serde_json::from_slice(line).ok())
}
pub(super) fn message_text(value: &serde_json::Value) -> Option<String> {
    let content = value.get("content")?;
    let text = if let Some(s) = content.as_str() {
        s.to_owned()
    } else {
        content
            .as_array()?
            .iter()
            .filter_map(|c| c.get("text")?.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}
pub(super) fn valid_session(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn heading(path: &Path) -> Option<String> {
    let key = file_key(path)?;
    let cache = HEADINGS.get_or_init(Default::default);
    if let Some(value) = cache.lock().ok()?.get(&key).cloned() {
        return value;
    }
    let bytes = chunk(path, 256 * 1024, false)?;
    let text = String::from_utf8_lossy(&bytes);
    let result = text
        .trim_start_matches('\u{feff}')
        .lines()
        .find_map(|line| {
            let head = line.strip_prefix("# ")?.trim();
            let head = head.rsplit(" — ").next().unwrap_or(head);
            let head = if let Some(rest) = head
                .strip_prefix("作業依頼:")
                .or_else(|| head.strip_prefix("作業依頼："))
            {
                let rest = rest.trim();
                rest.split_once(char::is_whitespace)
                    .map(|(_, title)| title.trim_start_matches([' ', '-', '—', ':', '：']))
                    .unwrap_or("")
            } else {
                head
            };
            (!head.is_empty()).then(|| head.chars().take(4096).collect())
        });
    if let Ok(mut cache) = cache.lock() {
        if cache.len() >= CACHE_LIMIT {
            cache.clear();
        }
        cache.insert(key, result.clone());
    }
    result
}
/// Absolute Markdown paths named in a prompt, in order. A path starts at a drive root (`C:\`,
/// `c:/`) or `/`, may contain spaces, and ends at the first `.md` that is followed by a closing
/// mark, whitespace or the end of the text. Quotes and line breaks end a path. `regex` is only a
/// transitive dependency of this crate, so the scan is written by hand.
fn markdown_paths(prompt: &str) -> Vec<&str> {
    // ponytail: a task file is named near the start of a prompt; scanning the first 8192
    // characters with at most 4 KiB per candidate keeps a pasted log from costing O(n^2).
    const MAX_PATH_BYTES: usize = 4096;
    let text = match prompt.char_indices().nth(8192) {
        Some((cut, _)) => &prompt[..cut],
        None => prompt,
    };
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let rest = &text[start..];
        let drive = rest.len() >= 3
            && bytes[start].is_ascii_alphabetic()
            && bytes[start + 1] == b':'
            && matches!(bytes[start + 2], b'/' | b'\\');
        if drive || bytes[start] == b'/' {
            let mut end = None;
            for (offset, ch) in rest.char_indices() {
                if offset > MAX_PATH_BYTES || matches!(ch, '\r' | '\n' | '"' | '\'' | '`') {
                    break;
                }
                let upto = offset + ch.len_utf8();
                let tail = &rest.as_bytes()[..upto];
                if upto >= 3 && tail[upto - 3..].eq_ignore_ascii_case(b".md") {
                    let closes = rest[upto..].chars().next().map_or(true, |next| {
                        next.is_whitespace()
                            || matches!(next, '"' | '\'' | '`' | ')' | ']' | '>' | ',' | ';' | '.')
                    });
                    if closes {
                        end = Some(upto);
                        break;
                    }
                }
            }
            if let Some(length) = end {
                found.push(rest[..length].trim());
                start += length;
                continue;
            }
        }
        start += rest.chars().next().map_or(1, char::len_utf8);
    }
    found
}
/// mycmux names the files it hands a first prompt over in by the time.
fn is_handover_file(path: &Path) -> bool {
    path.parent().and_then(Path::file_name).is_some_and(|name| name == "agent-prompts")
}
fn handed_over(prompt: &str) -> bool {
    markdown_paths(prompt).into_iter().any(|path| is_handover_file(Path::new(path)))
}
fn task_file_name(path: &Path) -> Option<String> {
    if !path.is_file() || !path.extension()?.eq_ignore_ascii_case("md") { return None; }
    if let Some(value) = heading(path) { return Some(value); }
    if is_handover_file(path) { return None; }
    let stem = path.file_stem()?.to_str()?;
    (!matches!(stem.to_ascii_lowercase().as_str(), "spec" | "readme" | "agents" | "instructions"))
        .then(|| stem.chars().take(160).collect())
}
/// Only files explicitly named by this seat's confirmed input qualify for naming material.
fn explicit_task_title(prompt: &str) -> Option<String> {
    markdown_paths(prompt).into_iter().find_map(|candidate| task_file_name(Path::new(candidate)))
}
fn task_title(cwd: &str, prompt: Option<&str>) -> Option<String> {
    if let Some(prompt) = prompt {
        for candidate in markdown_paths(prompt) {
            if let Some(title) = task_file_name(Path::new(candidate)) {
                return Some(title);
            }
        }
    }
    if cwd.trim().is_empty() {
        return None;
    }
    let root = Path::new(cwd).canonicalize().ok()?;
    for local in [".dispatch/SPEC.md", "spec.md", "SPEC.md"] {
        let Ok(path) = root.join(local).canonicalize() else { continue; };
        if path.starts_with(&root) {
            if let Some(title) = task_file_name(&path) { return Some(title); }
        }
    }
    None
}
fn resolve(request: TitleRequest) -> SessionTitles {
    let mut evidence = Evidence::default();
    let mut history_status = if !matches!(request.agent_kind.as_str(), "claude" | "claude-codex" | "codex") {
        "unsupported"
    } else if request.agent_session_id.as_deref().is_none_or(|id| !valid_session(id)) {
        "missing_identity"
    } else { "unavailable" };
    if let Some(adapter) = ADAPTERS.iter().find(|a| a.kind == request.agent_kind) {
        if let Some(path) = (adapter.locate)(&request) {
            if let Some(key) = file_key(&path) {
                let cache = CACHE.get_or_init(Default::default);
                let cached = cache.lock().ok().and_then(|c| c.get(&key).cloned());
                evidence = cached.unwrap_or_else(|| {
                    let value = (adapter.read)(&path);
                    if let Ok(mut cache) = cache.lock() {
                        if cache.len() >= CACHE_LIMIT {
                            cache.clear();
                        }
                        cache.insert(key, value.clone());
                    }
                    value
                });
                if evidence.title.is_some() || evidence.prompt.is_some() { history_status = "available"; }
            }
        }
        if !capabilities(&request.agent_kind).session_title {
            evidence.title = None;
        }
    }
    SessionTitles {
        tab_id: request.tab_id,
        session_title: evidence.title,
        task_title: task_title(&request.cwd, evidence.prompt.as_deref()),
        history_status,
    }
}

#[tauri::command]
pub async fn agent_session_titles(
    requests: Vec<TitleRequest>,
) -> Result<Vec<SessionTitles>, String> {
    if requests.len() > 64 {
        return Err("At most 64 title requests are allowed".into());
    }
    static LIMIT: OnceLock<std::sync::Arc<tokio::sync::Semaphore>> = OnceLock::new();
    let limit = LIMIT.get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)));
    let mut tasks = Vec::new();
    for request in requests {
        let permit = limit
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "Title reader closed")?;
        tasks.push(tokio::task::spawn_blocking(move || {
            let _permit = permit;
            resolve(request)
        }));
    }
    let mut results = Vec::new();
    for task in tasks {
        results.push(task.await.map_err(|_| "Title reader failed")?);
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn fixture(bytes: &[u8]) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(bytes).unwrap();
        file
    }
    #[test]
    fn capabilities_are_explicit() {
        assert!(capabilities("claude-codex").session_title);
        assert!(!capabilities("codex").session_title);
        assert!(!capabilities("grok").session_title);
    }
    #[test]
    fn custom_title_wins_and_latest_of_each_kind_is_used() {
        let f = fixture(b"{\"type\":\"custom-title\",\"customTitle\":\"chosen\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"later AI\"}\n");
        assert_eq!(claude::read(f.path()).title.as_deref(), Some("chosen"));
    }
    #[test]
    fn tail_is_bounded_and_head_is_fallback() {
        let mut bytes = b"{\"type\":\"ai-title\",\"aiTitle\":\"head\"}\n".to_vec();
        bytes.extend(vec![b' '; 3 * 1024 * 1024]);
        bytes.push(b'\n');
        let f = fixture(&bytes);
        assert!(chunk(f.path(), 2 * 1024 * 1024, true).unwrap().len() <= 2 * 1024 * 1024);
        assert_eq!(claude::read(f.path()).title.as_deref(), Some("head"));
        bytes.extend_from_slice(b"{\"type\":\"ai-title\",\"aiTitle\":\"tail\"}\n");
        let f = fixture(&bytes);
        assert_eq!(claude::read(f.path()).title.as_deref(), Some("tail"));
    }
    #[test]
    fn codex_skips_long_lines_and_instruction_blocks() {
        let mut bytes = vec![b'x'; 1024 * 1024 + 7];
        bytes.push(b'\n');
        for text in [
            "# AGENTS.md instructions",
            "<environment>",
            "Please read the task",
        ] {
            let v = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}});
            bytes.extend(serde_json::to_vec(&v).unwrap());
            bytes.push(b'\n');
        }
        let f = fixture(&bytes);
        let evidence = codex::read(f.path());
        assert_eq!(evidence.prompt.as_deref(), Some("Please read the task"));
        assert!(evidence.title.is_none());
    }
    #[test]
    fn heading_uses_last_separator_and_file_metadata_cache() {
        let mut f = fixture("# 作業依頼: lane — old — 見出し\n".as_bytes());
        assert_eq!(heading(f.path()).as_deref(), Some("見出し"));
        f.as_file_mut().set_len(0).unwrap();
        f.as_file_mut().seek(SeekFrom::Start(0)).unwrap();
        f.write_all(b"# Changed title\n").unwrap();
        assert_eq!(heading(f.path()).as_deref(), Some("Changed title"));
        let prompt = format!("Read \"{}\"", f.path().display());
        // The suffix rule accepts only Markdown references.
        assert!(task_title("", Some(&prompt)).is_none());
    }
    #[test]
    fn a_handed_over_prompt_is_named_by_its_heading_only() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("agent-prompts");
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("20260102T030405Z-0a1b2c.md");
        let prompt = format!("Read '{}' and follow the instructions in it.", path.display());
        std::fs::write(&path, "Answer in two lines.\n").unwrap();
        assert_eq!(explicit_task_title(&prompt), None);
        std::fs::write(&path, "# Check the sample tables\n\nAnswer in two lines.\n").unwrap();
        assert_eq!(explicit_task_title(&prompt).as_deref(), Some("Check the sample tables"));
        let own = dir.path().join("20260102T030405Z-0a1b2c.md");
        std::fs::write(&own, "Answer in two lines.\n").unwrap();
        assert!(explicit_task_title(&format!("Read '{}'", own.display())).is_some());
    }
    #[test]
    fn a_title_made_from_the_handover_line_is_not_taken() {
        let file = tempfile::tempdir().unwrap().path().join("agent-prompts").join("20260102T030405Z-0a1b2c.md");
        let handed = format!("Read '{}' and follow the instructions in it.", file.display());
        let record = |prompt: &str, chosen: bool| {
            let mut lines = vec![
                serde_json::json!({"type": "user", "message": {"role": "user", "content": prompt}}),
                serde_json::json!({"type": "ai-title", "aiTitle": "Agent prompt 20260102T030405Z-0a1b2c"}),
            ];
            if chosen { lines.push(serde_json::json!({"type": "custom-title", "customTitle": "chosen"})); }
            fixture(lines.iter().map(|line| format!("{line}\n")).collect::<String>().as_bytes())
        };
        assert_eq!(claude::read(record(&handed, false).path()).title, None);
        assert_eq!(claude::read(record(&handed, true).path()).title.as_deref(), Some("chosen"));
        assert!(claude::read(record("Check the sample tables", false).path()).title.is_some());
    }
    #[test]
    fn absolute_markdown_with_spaces_precedes_cwd_and_reads_only_head() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("task notes.md");
        std::fs::write(&source, "# 作業依頼: lane 検査\n").unwrap();
        std::fs::write(dir.path().join("spec.md"), "# Fallback\n").unwrap();
        let prompt = format!("Read \"{}\" in full", source.display());
        assert_eq!(
            task_title(dir.path().to_str().unwrap(), Some(&prompt)).as_deref(),
            Some("検査")
        );
        let markdown_prompt = format!("Read [task]({})", source.display());
        assert_eq!(
            task_title("", Some(&markdown_prompt)).as_deref(),
            Some("検査")
        );
        assert_eq!(
            task_title(dir.path().to_str().unwrap(), None).as_deref(),
            Some("Fallback")
        );
        let mut large = vec![b'x'; 256 * 1024];
        large.extend_from_slice(b"\n# Outside budget\n");
        std::fs::write(&source, large).unwrap();
        assert!(heading(&source).is_none());
    }
    #[test]
    fn markdown_paths_are_found_without_regex() {
        let prompt = "Read C:/Users/a/spec.md in full. Also \"C:\\Users\\a\\task notes.md\" \
                      and [lane](c:/x/G6-PA.md), then /srv/plan.md. Ignore C:/x/notes.txt and and/or.";
        assert_eq!(
            markdown_paths(prompt),
            vec![
                "C:/Users/a/spec.md",
                "C:\\Users\\a\\task notes.md",
                "c:/x/G6-PA.md",
                "/srv/plan.md",
            ]
        );
        assert!(markdown_paths("no paths here, not even C:/x/readme.mdx").is_empty());
        assert_eq!(
            markdown_paths("日本語の前置き C:/作業/依頼書.md を読む"),
            vec!["C:/作業/依頼書.md"]
        );
    }
    #[test]
    fn codex_prompt_outside_four_megabytes_is_not_read() {
        let mut bytes = vec![b'x'; 4 * 1024 * 1024];
        bytes.push(b'\n');
        bytes.extend_from_slice(
            br#"{"type":"response_item","payload":{"role":"user","content":"Too late"}}"#,
        );
        assert!(codex::read(fixture(&bytes).path()).prompt.is_none());
    }
    #[test]
    fn tail_window_keeps_a_complete_first_record() {
        let line = b"{\"type\":\"custom-title\",\"customTitle\":\"boundary\"}\n";
        let mut bytes = b"padding\n".to_vec();
        bytes.extend_from_slice(line);
        bytes.extend(vec![b' '; 2 * 1024 * 1024 - line.len()]);
        let f = fixture(&bytes);
        assert_eq!(claude::read(f.path()).title.as_deref(), Some("boundary"));
    }
    #[test]
    fn claude_skips_metadata_and_markup_before_the_first_prompt() {
        let f = fixture(
            br#"{"type":"system"}
{"type":"user","message":{"content":"<environment>"}}
{"type":"user","message":{"content":[{"type":"text","text":"Read task"}]}}
{"type":"custom-title","customTitle":"old"}
{"type":"custom-title","customTitle":"new"}
{"type":"ai-title","aiTitle":"later"}
"#,
        );
        let evidence = claude::read(f.path());
        assert_eq!(evidence.prompt.as_deref(), Some("Read task"));
        assert_eq!(evidence.title.as_deref(), Some("new"));
    }
    #[test]
    fn history_status_distinguishes_missing_identity_and_unsupported_adapters() {
        for (kind, expected) in [("claude", "missing_identity"), ("claude-codex", "missing_identity"),
            ("codex", "missing_identity"), ("grok", "unsupported"), ("antigravity", "unsupported"),
            ("hermes", "unsupported"), ("omp", "unsupported"), ("cursor", "unsupported")] {
            let result = resolve(TitleRequest { tab_id: "tab".into(), agent_kind: kind.into(), agent_session_id: None, cwd: String::new() });
            assert_eq!(result.history_status, expected);
            assert_eq!(result.tab_id, "tab");
        }
    }
    #[tokio::test]
    async fn batch_limit() {
        let requests = vec![
            TitleRequest {
                tab_id: "t".into(),
                agent_kind: "none".into(),
                agent_session_id: None,
                cwd: String::new()
            };
            65
        ];
        assert!(agent_session_titles(requests).await.is_err());
    }
}
