//! Supplement missing tab lineage in a grouping scan. No transcript data or
//! paths cross the IPC boundary, only links between two tabs in this scan.
use crate::ipc_caller::TrustedAppCaller;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_BYTES: u64 = 2 * 1024 * 1024;
type Parents = HashMap<String, String>;

#[derive(Deserialize)]
struct Spawn {
    tab_id: String,
    parent_tab_id: String,
}

fn links(bytes: &[u8], ids: &HashSet<String>) -> Parents {
    let mut parents = Parents::new();
    let mut conflicts = HashSet::new();
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        // Ignore a writer's unfinished final line, even if the JSON parses.
        if !line.ends_with(b"\n") { continue; }
        let Ok(Spawn { tab_id, parent_tab_id }) = serde_json::from_slice(line) else { continue; };
        if tab_id == parent_tab_id || !ids.contains(&tab_id) || !ids.contains(&parent_tab_id) { continue; }
        if parents.get(&tab_id).is_some_and(|p| p != &parent_tab_id) {
            conflicts.insert(tab_id);
        } else {
            parents.insert(tab_id, parent_tab_id);
        }
    }
    parents.retain(|child, _| !conflicts.contains(child));
    parents
}

fn read_links(path: &Path, ids: HashSet<String>) -> std::io::Result<Parents> {
    if ids.len() < 2 || !fs::symlink_metadata(path)?.is_file() { return Ok(Parents::new()); }
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut data = Vec::new();
    file.take(len - start).read_to_end(&mut data)?;
    // The bounded tail can begin halfway through a log entry.
    let offset = if start == 0 { 0 } else {
        data.iter().position(|b| *b == b'\n').map_or(data.len(), |i| i + 1)
    };
    Ok(links(&data[offset..], &ids))
}

#[tauri::command]
pub async fn read_grouping_spawn_parents(_trusted: TrustedAppCaller, tab_ids: Vec<String>) -> Result<Parents, String> {
    crate::util::task::run_blocking("read_grouping_spawn_parents", move || {
        let Some(home) = dirs::home_dir() else { return Ok(Parents::new()); };
        let path = crate::test_profile::runtime_dir_from(home).join("spawn_parents.jsonl");
        // Older versions and manual launches need no log for grouping to work.
        Ok(read_links(&path, tab_ids.into_iter().collect()).unwrap_or_default())
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_complete_unambiguous_links_with_both_endpoints_present() {
        let ids = ["a", "b", "c", "d"].map(String::from).into_iter().collect();
        let bytes = br#"{"tab_id":"b","parent_tab_id":"a","ts":"2026"}
broken
{"tab_id":"x","parent_tab_id":"a"}
{"tab_id":"a","parent_tab_id":"missing"}
{"tab_id":"a","parent_tab_id":"a"}
{"tab_id":"c","parent_tab_id":"a"}
{"tab_id":"c","parent_tab_id":"d"}
{"tab_id":"d","parent_tab_id":"a"}"#;
        assert_eq!(links(bytes, &ids), HashMap::from([("b".to_owned(), "a".to_owned())]));
    }
}
