use crate::core::{child_env, history::*};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use uuid::Uuid;

fn complete(scan: &mut Discovery) -> Evidence {
    for _ in 0..2048 {
        let step = scan.step(16);
        if step != Evidence::Pending {
            return step;
        }
    }
    panic!("the continuation failed to make progress");
}

#[test]
fn c1f2r_013_mapping_continues_and_reads_old_and_current_names() {
    let dir = tempfile::tempdir().unwrap();
    let tab = Uuid::from_u128(10);
    let thread = Uuid::from_u128(41);
    for n in 0..4096 {
        fs::write(dir.path().join(format!("unused-{n}.txt")), b"").unwrap();
    }
    let old = dir.path().join(format!("pty-{}-{}-{tab}.txt", Uuid::from_u128(1), Uuid::from_u128(2)));
    fs::write(&old, format!("codex:{thread}\n")).unwrap();
    let mut scan = Discovery::mappings(dir.path(), tab).unwrap();
    assert_eq!(scan.step(16), Evidence::Pending);
    assert_eq!(complete(&mut scan), Evidence::One);
    assert_eq!(scan.mapping(), Some(thread));

    fs::write(dir.path().join(format!("{tab}.txt")), format!("codex:{}\n", Uuid::from_u128(42))).unwrap();
    let mut scan = Discovery::mappings(dir.path(), tab).unwrap();
    assert_eq!(complete(&mut scan), Evidence::Conflict);
    assert!(scan.mapping().is_none());
}

#[test]
fn c1fr_025_empty_or_oversized_matching_evidence_is_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let tab = Uuid::from_u128(10);
    let path = dir.path().join(format!("{tab}.txt"));
    let evidence = format!("codex:{}", Uuid::from_u128(41));
    for malformed in [String::new(), format!("{evidence}{}\n", " ".repeat(128))] {
        fs::write(&path, malformed).unwrap();
        let mut scan = Discovery::mappings(dir.path(), tab).unwrap();
        assert_eq!(complete(&mut scan), Evidence::Unavailable);
        assert!(scan.mapping().is_none());
    }
}

fn write_rollout(root: &Path, thread: Uuid, name: &str) {
    let header = serde_json::json!({"type":"session_meta","payload":{"id":thread}});
    fs::write(root.join(format!("rollout-{name}-{thread}.jsonl")), format!("{header}\n")).unwrap();
}

#[test]
fn c1b_r018_c1f2r_014_rollout_scan_has_a_resumable_work_limit_and_rejects_duplicates() {
    let dir = tempfile::tempdir().unwrap();
    let thread = Uuid::from_u128(10);
    for n in 0..8193 {
        fs::create_dir(dir.path().join(format!("{n:05}"))).unwrap();
    }
    write_rollout(&dir.path().join("08192"), thread, "one");
    let mut scan = Discovery::rollouts(dir.path(), thread).unwrap();
    assert_eq!(scan.step(16), Evidence::Pending);
    assert_eq!(complete(&mut scan), Evidence::One);
    assert!(scan.rollout().is_some());

    write_rollout(&dir.path().join("08191"), thread, "two");
    let mut scan = Discovery::rollouts(dir.path(), thread).unwrap();
    assert_eq!(complete(&mut scan), Evidence::Conflict);
    assert!(scan.rollout().is_none());
}

#[test]
fn c1r_015_c1fr_017_history_pages_split_long_utf8_and_stop_at_the_original_complete_row() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sample.jsonl");
    let start = "{\"text\":\"sample\"}\n".repeat(40);
    let long = format!("{{\"text\":\"{}\"}}\n", "\u{5317}\u{6597}".repeat(32_770));
    let all = format!("{start}{long}");
    fs::write(&path, format!("{all}{{\"partial\"")).unwrap();
    let subscription = Uuid::from_u128(10);
    let mut history = History::open(&path, subscription, 7).unwrap();
    OpenOptions::new().append(true).open(&path).unwrap().write_all(b":true}\n").unwrap();
    let boundary = history.boundary();
    assert_eq!(boundary.fixed_end, all.len() as u64);
    let mut position = 0;
    let mut loaded = String::new();
    while position < boundary.fixed_end {
        let page = history.page(position, 4096).unwrap();
        assert_eq!(page.start, position);
        assert_eq!(page.boundary, boundary);
        assert!(page.next > position && page.text.len() <= 4096);
        loaded.push_str(&page.text);
        position = page.next;
    }
    assert_eq!(loaded.len(), all.len());
    assert!(loaded == all);
    assert!(history.page(position, 4096).unwrap().text.is_empty());
    assert!(!boundary.includes_live(subscription, 8, Some(position)));
    assert!(!boundary.includes_live(subscription, 7, Some(position + 1)));
    assert!(!boundary.includes_live(Uuid::from_u128(11), 8, None));
    assert!(boundary.includes_live(subscription, 8, Some(position + 1)));
    assert!(boundary.includes_live(subscription, 9, None));
}

#[test]
fn c1r_009_c1r_010_isolated_child_gets_only_the_backend_chosen_home() {
    use std::process::Command;
    const TEST_NAMES: [&str; 4] = ["codex_home", "OpenAi_Api_Key", "MYCMUX_LAUNCH_ACCOUNT", "GROK_HOME"];
    let mut child = Command::new(std::env::current_exe().unwrap());
    child.env_clear();
    for name in TEST_NAMES {
        child.env(name, "fixture-value");
    }
    assert!(child_env::prepare(&mut child, TEST_NAMES, true, None).is_err());
    child_env::prepare(&mut child, TEST_NAMES, true, Some(Path::new("fixture-home"))).unwrap();
    let output = child.args(["--exact", "history_cases::verify_child_environment"]).env("C2A_CHILD_TEST", "yes")
        .output().unwrap();
    assert!(output.status.success(), "the isolated fake child inherited unexpected names");
}

#[test]
fn verify_child_environment() {
    if std::env::var_os("C2A_CHILD_TEST").is_none() {
        return;
    }
    assert_eq!(std::env::var_os("CODEX_HOME").as_deref(), Some(std::ffi::OsStr::new("fixture-home")));
    for name in ["OpenAi_Api_Key", "MYCMUX_LAUNCH_ACCOUNT", "GROK_HOME"] {
        assert!(std::env::var_os(name).is_none());
    }
}
