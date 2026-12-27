//! Supplement missing tab lineage in a grouping scan. No transcript data or
//! paths cross the IPC boundary, only live links or a child with a closed parent.
use crate::ipc_caller::TrustedAppCaller;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_BYTES: u64 = 2 * 1024 * 1024;
type Parents = HashMap<String, String>;

#[derive(Clone, Copy, PartialEq)]
enum Scope {
    Live,
    Origins,
    Dashboard,
}

#[derive(Deserialize)]
struct Spawn {
    tab_id: String,
    parent_tab_id: String,
}

// Each child has at most one parent after conflict filtering. Start at
// every live tab and stop at the next live tab, so a bad ancestor cannot
// hide a healthy branch. Closed-only cycles cannot be reached from here.
fn nearest_live_parents(parents: &Parents, ids: &HashSet<String>) -> Parents {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for (child, parent) in parents {
        children.entry(parent).or_default().push(child);
    }
    let mut links = HashMap::new();
    let mut child_counts: HashMap<&str, usize> = HashMap::new();
    let mut pending = Vec::new();
    for parent in ids {
        pending.push(parent.as_str());
        while let Some(id) = pending.pop() {
            let Some(next) = children.get(id) else {
                continue;
            };
            for &child in next {
                if !ids.contains(child) {
                    pending.push(child);
                } else if child != parent.as_str() {
                    links.insert(child, parent.as_str());
                    *child_counts.entry(parent).or_default() += 1;
                }
            }
        }
    }

    // Peel off leaves first. Only links within a live cycle remain
    // unvisited, including when valid children point into that cycle.
    pending.extend(
        links
            .keys()
            .copied()
            .filter(|id| !child_counts.contains_key(id)),
    );
    let mut result = Parents::new();
    while let Some(child) = pending.pop() {
        let Some(&parent) = links.get(child) else {
            continue;
        };
        result.insert(child.to_owned(), parent.to_owned());
        if let Some(count) = child_counts.get_mut(parent) {
            *count -= 1;
            if *count == 0 {
                pending.push(parent);
            }
        }
    }
    result
}

fn links(bytes: &[u8], ids: &HashSet<String>, scope: Scope) -> Parents {
    let mut parents = Parents::new();
    let mut conflicts = HashSet::new();
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        // Ignore a writer's unfinished final line, even if the JSON parses.
        if !line.ends_with(b"\n") {
            continue;
        }
        let Ok(Spawn {
            tab_id,
            parent_tab_id,
        }) = serde_json::from_slice(line)
        else {
            continue;
        };
        if tab_id == parent_tab_id || tab_id.trim().is_empty() || parent_tab_id.trim().is_empty() {
            continue;
        }
        if scope != Scope::Dashboard && !ids.contains(&tab_id) {
            continue;
        }
        if scope == Scope::Live && !ids.contains(&parent_tab_id) {
            continue;
        }
        if parents.get(&tab_id).is_some_and(|p| p != &parent_tab_id) {
            conflicts.insert(tab_id);
        } else {
            parents.insert(tab_id, parent_tab_id);
        }
    }
    parents.retain(|child, _| !conflicts.contains(child));
    if scope == Scope::Dashboard {
        return nearest_live_parents(&parents, ids);
    }
    // Check conflicts before hiding IDs. An empty value says only who opened this tab.
    if scope == Scope::Origins {
        for parent in parents.values_mut() {
            if !ids.contains(parent) {
                parent.clear();
            }
        }
    }
    parents
}

fn read_links(path: &Path, ids: HashSet<String>, scope: Scope) -> std::io::Result<Parents> {
    if ids.is_empty() || (ids.len() == 1 && scope != Scope::Origins)
        || !fs::symlink_metadata(path)?.is_file()
    {
        return Ok(Parents::new());
    }
    read_tail(File::open(path)?, &ids, scope)
}

fn read_tail(
    mut file: impl Read + Seek,
    ids: &HashSet<String>,
    scope: Scope,
) -> std::io::Result<Parents> {
    let len = file.seek(SeekFrom::End(0))?;
    let start = len.saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut data = Vec::new();
    file.take(len - start).read_to_end(&mut data)?;
    // The bounded tail can begin halfway through a log entry.
    let offset = if start == 0 {
        0
    } else {
        data.iter()
            .position(|b| *b == b'\n')
            .map_or(data.len(), |i| i + 1)
    };
    Ok(links(&data[offset..], ids, scope))
}

#[tauri::command]
pub async fn read_grouping_spawn_parents(
    _trusted: TrustedAppCaller,
    tab_ids: Vec<String>,
    bridge_closed: Option<bool>,
    include_origins: Option<bool>,
) -> Result<Parents, String> {
    crate::util::task::run_blocking("read_grouping_spawn_parents", move || {
        let Some(home) = dirs::home_dir() else {
            return Ok(Parents::new());
        };
        let path = crate::test_profile::runtime_dir_from(home).join("spawn_parents.jsonl");
        let scope = if bridge_closed.unwrap_or(false) {
            Scope::Dashboard
        } else if include_origins.unwrap_or(false) {
            Scope::Origins
        } else {
            Scope::Live
        };
        // Older versions and manual launches need no log for grouping to work.
        Ok(read_links(&path, tab_ids.into_iter().collect(), scope).unwrap_or_default())
    })
    .await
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
        assert_eq!(
            links(bytes, &ids, Scope::Live),
            HashMap::from([("b".to_owned(), "a".to_owned())])
        );
    }

    #[test]
    fn kind_grouping_keeps_the_origin_without_returning_closed_parent_ids() {
        let ids = ["a", "b", "c", "d"].map(String::from).into_iter().collect();
        let bytes = br#"{"tab_id":"a","parent_tab_id":"closed"}
{"tab_id":"b","parent_tab_id":"a"}
{"tab_id":"c","parent_tab_id":"closed"}
{"tab_id":"c","parent_tab_id":"other"}
{"tab_id":"d","parent_tab_id":"d"}
{"tab_id":"missing","parent_tab_id":"b"}
"#;
        assert_eq!(
            links(bytes, &ids, Scope::Origins),
            HashMap::from([
                ("a".to_owned(), String::new()),
                ("b".to_owned(), "a".to_owned()),
            ])
        );
    }

    #[test]
    fn only_the_dashboard_bridges_closed_tabs_to_the_nearest_live_ancestor() {
        let ids = ["14", "16", "17", "18", "19", "child"]
            .map(String::from)
            .into_iter()
            .collect();
        let bytes = br#"{"tab_id":"16","parent_tab_id":"15"}
{"tab_id":"17","parent_tab_id":"15"}
{"tab_id":"18","parent_tab_id":"15"}
{"tab_id":"19","parent_tab_id":"15"}
{"tab_id":"15","parent_tab_id":"14"}
{"tab_id":"15","parent_tab_id":"14"}
{"tab_id":"child","parent_tab_id":"closed"}
{"tab_id":"closed","parent_tab_id":"also_closed"}
{"tab_id":"also_closed","parent_tab_id":"16"}
"#;
        assert!(links(bytes, &ids, Scope::Live).is_empty());
        let mut expected: Parents = ["16", "17", "18", "19"]
            .into_iter()
            .map(|id| (id.to_owned(), "14".to_owned()))
            .collect();
        expected.insert("child".to_owned(), "16".to_owned());
        assert_eq!(links(bytes, &ids, Scope::Dashboard), expected);
    }

    #[test]
    fn dashboard_never_bridges_conflicts_cycles_or_an_incomplete_chain() {
        let ids = ["a", "b", "c", "d", "e", "f", "g"]
            .map(String::from)
            .into_iter()
            .collect();
        let bytes = br#"{"tab_id":"b","parent_tab_id":"conflict"}
{"tab_id":"conflict","parent_tab_id":"a"}
{"tab_id":"conflict","parent_tab_id":"missing"}
{"tab_id":"c","parent_tab_id":"c"}
{"tab_id":"d","parent_tab_id":"closed"}
{"tab_id":"closed","parent_tab_id":"e"}
{"tab_id":"e","parent_tab_id":"d"}
{"tab_id":"f","parent_tab_id":"last"}
broken
{"tab_id":"g","parent_tab_id":"a"}
{"tab_id":"last","parent_tab_id":"a"}"#;
        assert_eq!(
            links(bytes, &ids, Scope::Dashboard),
            HashMap::from([("g".to_owned(), "a".to_owned())])
        );
    }

    #[test]
    fn dashboard_keeps_live_descendants_below_a_self_referencing_root() {
        let ids = ["14", "16", "17"].map(String::from).into_iter().collect();
        let bytes = br#"{"tab_id":"14","parent_tab_id":"14"}
{"tab_id":"15","parent_tab_id":"14"}
{"tab_id":"16","parent_tab_id":"15"}
{"tab_id":"17","parent_tab_id":"16"}
"#;
        assert_eq!(
            links(bytes, &ids, Scope::Dashboard),
            HashMap::from([
                ("16".to_owned(), "14".to_owned()),
                ("17".to_owned(), "16".to_owned()),
            ])
        );
    }

    #[test]
    fn dashboard_keeps_live_descendants_below_a_cycle_of_closed_ancestors() {
        let ids = ["14", "16", "17"].map(String::from).into_iter().collect();
        let bytes = br#"{"tab_id":"old-a","parent_tab_id":"old-b"}
{"tab_id":"old-b","parent_tab_id":"old-a"}
{"tab_id":"14","parent_tab_id":"old-b"}
{"tab_id":"15","parent_tab_id":"14"}
{"tab_id":"16","parent_tab_id":"15"}
{"tab_id":"17","parent_tab_id":"16"}
"#;
        assert_eq!(
            links(bytes, &ids, Scope::Dashboard),
            HashMap::from([
                ("16".to_owned(), "14".to_owned()),
                ("17".to_owned(), "16".to_owned()),
            ])
        );
    }

    #[test]
    fn dashboard_discards_only_the_live_cycle_and_spurious_self_links() {
        let ids = ["a", "b", "c", "d"].map(String::from).into_iter().collect();
        let bytes = br#"{"tab_id":"a","parent_tab_id":"b"}
{"tab_id":"b","parent_tab_id":"a"}
{"tab_id":"c","parent_tab_id":"a"}
{"tab_id":"d","parent_tab_id":"d"}
{"tab_id":"d","parent_tab_id":"c"}
"#;
        assert_eq!(
            links(bytes, &ids, Scope::Dashboard),
            HashMap::from([
                ("c".to_owned(), "a".to_owned()),
                ("d".to_owned(), "c".to_owned()),
            ])
        );
    }

    #[test]
    fn dashboard_does_not_read_past_the_bounded_tail_to_recover_an_old_parent() {
        let ids = ["a", "b", "c"].map(String::from).into_iter().collect();
        let mut bytes = br#"{"tab_id":"old","parent_tab_id":"a"}
"#
        .to_vec();
        bytes.resize(bytes.len() + MAX_BYTES as usize, b'x');
        bytes.extend_from_slice(
            br#"
{"tab_id":"b","parent_tab_id":"old"}
{"tab_id":"c","parent_tab_id":"a"}
"#,
        );
        let result = read_tail(std::io::Cursor::new(bytes), &ids, Scope::Dashboard).unwrap();
        assert_eq!(result, HashMap::from([("c".to_owned(), "a".to_owned())]));
    }
}
