//! No real home, process or sign-in. Observe the first outbound request and
//! the ledger on both sides of the reply.
use super::*;
use super::tests::opening_fixture;
use std::fs;
use tokio::io::{AsyncWriteExt, BufReader};

fn fixture_home(wire: &Coordinator) -> PathBuf {
    let directory = wire.lock().store.as_ref().unwrap().directory().to_owned();
    super::super::default_account::terminal_home(&directory).unwrap()
}

fn rollout(root: &std::path::Path, thread: Uuid) {
    fs::create_dir_all(root).unwrap();
    let header = json!({"type":"session_meta","payload":{"id":thread}});
    fs::write(root.join(format!("rollout-sample-{thread}.jsonl")), format!("{header}\n")).unwrap();
}

async fn check_open(case: &str, fresh: bool) {
    let folder = tempfile::tempdir().unwrap();
    let (_rt, wire, mut row, placement, rpc, op, side) = opening_fixture(folder.path());
    let old = if case == "different-day" {
        // A v7 ID from March 2025. Its actual folder is far outside the three-day shortcut.
        Uuid::parse_str("01954fa5-7b80-7000-8000-000000000123").unwrap()
    } else { Uuid::new_v4() };
    let tab = row.tab;
    row.session = Some(SessionId::Codex(old));
    row.draft = "never replay this".into();
    row.preferences.model = Some("chosen-model".into());
    let home = fixture_home(&wire);
    if case != "unavailable-home" { fs::create_dir_all(&home).unwrap(); }
    let active = home.join("sessions");
    let archive = home.join("archived_sessions");
    match case {
        "untouched" | "refused" | "appears" | "appears-after-warning" | "stale" => {}
        "removed" => fs::create_dir_all(active.join("2026/12/22")).unwrap(),
        "unavailable-home" => {}
        "other" => rollout(&active, Uuid::new_v4()),
        "active" | "removed-after-check" => rollout(&active, old),
        "different-day" => {
            fs::create_dir_all(active.join("2025/03/01")).unwrap();
            rollout(&active.join("2025/04/18"), old);
        }
        "archived" => {
            fs::create_dir_all(&active).unwrap();
            for i in 0..145 { fs::write(active.join(format!("other-{i}.jsonl")), b"{}\n").unwrap(); }
            rollout(&archive.join("2026/12/22"), old);
        }
        "compressed" | "compressed-archive" => {
            let root = if case == "compressed" { &active } else { &archive };
            fs::create_dir_all(root).unwrap();
            fs::write(root.join(format!("rollout-sample-{old}.jsonl.zst")), b"opaque").unwrap();
        }
        "duplicate" => { rollout(&active, old); rollout(&archive, old); }
        "unreadable" => fs::write(&archive, b"not a directory").unwrap(),
        "partial" => {
            fs::create_dir_all(&active).unwrap();
            fs::write(active.join(format!("rollout-sample-{old}.jsonl")), b"{").unwrap();
        }
        "depth" => {
            let mut deep = active.clone();
            for _ in 0..34 { deep.push("d"); }
            fs::create_dir_all(deep).unwrap();
        }
        _ => unreachable!(),
    }
    // Project a stopped tab first. A check for display must not change its number.
    let child = {
        let mut state = wire.lock();
        state.direct.opening.remove(&tab);
        if case == "removed" { state.direct.resume_errors.insert(tab, "trial_resume_refused"); }
        state.store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, row.clone());
            let child = data.codex_child().unwrap().clone();
            data.set_codex_child(None);
            Ok(child)
        }).unwrap()
    };
    let initial = wire.screen_conversation_status("main", placement, tab, None, false).await.unwrap();
    assert_eq!(initial["rolloutPending"], true, "{case}");
    assert_eq!(initial["draft"], row.draft);
    let status = wire.screen_conversation_status("main", placement, tab, None, true).await.unwrap();
    assert_eq!(status["activity"], "stopped");
    assert_eq!(status["draft"], row.draft);
    assert_eq!(status["reason"] == "trial_codex_rollout_missing", (fresh && case != "removed-after-check") || matches!(case, "appears" | "appears-after-warning"), "{case}");
    assert_eq!(status["hasHistory"], true);
    if case == "appears" { rollout(&archive, old); }
    if case == "removed-after-check" {
        let path = active.join(format!("rollout-sample-{old}.jsonl"));
        fs::rename(&path, path.with_extension("aside")).unwrap();
        let cached = wire.screen_conversation_status("main", placement, tab, None, false).await.unwrap();
        assert!(cached.get("rolloutPending").is_none());
        assert!(cached.get("reason").is_none());
    }
    {
        let mut state = wire.lock();
        state.direct.opening.insert(tab, op);
        state.store.as_mut().unwrap().edit(|data| {
            assert_eq!(data.conversations[&tab].thread(), Some(old));
            data.set_codex_child(Some(child));
            Ok(())
        }).unwrap();
    }
    let mut connection = BufReader::new(side);
    let mut op = op;
    let mut confirmed = None;
    if fresh || case == "appears-after-warning" {
        // A display check is not consent. Neither is a confirmation for a different thread.
        let stale = (case == "stale").then(Uuid::new_v4);
        let reply = tokio::select! {
            result = wire.open_thread("main", placement, row.clone(), rpc.clone(), op, stale) => result.unwrap(),
            _ = rpc::read_frame(&mut connection) => panic!("sent a frame before confirmation: {case}"),
        };
        assert_eq!(reply, json!({"tabId":tab, "activity":"stopped", "reason":"trial_codex_rollout_missing",
            "missingThreadId":old}));
        confirmed = Some(serde_json::from_value(reply["missingThreadId"].clone()).unwrap());
        if case == "appears-after-warning" { rollout(&archive, old); }
        let mut state = wire.lock();
        assert!(!state.direct.opening.contains_key(&tab) && !state.direct.live.contains_key(&tab));
        op = Uuid::new_v4();
        state.store.as_mut().unwrap().edit(|data| {
            assert_eq!(data.conversations[&tab].thread(), Some(old));
            assert_eq!(data.conversations[&tab].draft, row.draft);
            let targets = &mut data.codex_child_mut().unwrap().targets;
            assert!(!targets.contains(&tab));
            targets.push(tab);
            Ok(())
        }).unwrap();
        state.direct.opening.insert(tab, op);
    }
    let expected = if fresh { Uuid::new_v4() } else { old };
    let other = Uuid::new_v4();
    let peer = async {
        let mut peer = connection;
        let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
        assert_eq!(frame["method"], if fresh { "thread/start" } else { "thread/resume" }, "{case}");
        assert_eq!(frame["params"]["model"], "chosen-model");
        assert_eq!(frame["params"].get("threadId").cloned(), (!fresh).then(|| json!(old)));
        assert!(!frame.to_string().contains(row.draft.as_str()));
        let reply = if case == "refused" {
            json!({"id":frame["id"], "error":{"code":-32600,"message":"denied"}})
        } else {
            json!({"id":frame["id"],"result":{"thread":{"id":expected,"cwd":row.cwd},"model":"chosen-model"}})
        };
        wire.lock().store.as_mut().unwrap().edit(|data| {
            let saved = data.conversations.get_mut(&tab).unwrap();
            assert_eq!(saved.thread(), Some(old));
            saved.draft = "edited during start".into();
            if case == "stale" { saved.session = Some(SessionId::Codex(other)); }
            Ok(())
        }).unwrap();
        peer.get_mut().write_all(format!("{reply}\n").as_bytes()).await.unwrap();
        peer
    };
    let (result, _peer) = tokio::join!(wire.open_thread("main", placement, row.clone(), rpc.clone(), op, confirmed), peer);
    let state = wire.lock();
    let data = state.store.as_ref().unwrap().view().unwrap();
    let saved = &data.conversations[&tab];
    assert_eq!(saved.draft, "edited during start");
    assert_eq!(saved.place, row.place);
    assert_eq!(saved.allocation, row.allocation);
    assert_eq!(saved.preferences.model, row.preferences.model);
    if matches!(case, "refused" | "stale") {
        assert!(result.is_err());
        assert_eq!(saved.thread(), Some(if case == "stale" { other } else { old }));
        assert!(!state.direct.live.contains_key(&tab));
    } else {
        let reply = result.unwrap();
        assert_eq!(reply["conversation"]["threadId"], expected.to_string());
        assert_eq!(reply.get("replacedThreadId").cloned(), fresh.then(|| json!(old)));
        assert_eq!(saved.thread(), Some(expected));
        assert_eq!(state.direct.live[&tab].reference.thread_id, expected.to_string());
    }
}

#[tokio::test]
async fn empty_rollout_a_new_number_keeps_the_untouched_or_removed_tabs_place_and_draft() {
    for case in ["untouched", "removed", "other"] { check_open(case, true).await; }
}

#[tokio::test]
async fn empty_rollout_ambiguous_or_unreadable_evidence_and_archives_still_resume() {
    for case in ["active", "different-day", "archived", "compressed", "compressed-archive", "duplicate", "unreadable",
                 "unavailable-home", "partial", "depth"] {
        check_open(case, false).await;
    }
}

#[tokio::test]
async fn empty_rollout_an_archive_appearing_after_display_prevents_a_new_start() {
    check_open("appears", false).await;
    check_open("appears-after-warning", false).await;
    check_open("removed-after-check", true).await;
}

#[tokio::test]
async fn empty_rollout_failed_or_stale_start_cannot_replace_a_number() {
    for case in ["refused", "stale"] { check_open(case, true).await; }
}

#[tokio::test]
async fn empty_rollout_legacy_conversations_stay_read_only_without_a_file() {
    let cwd = tempfile::tempdir().unwrap();
    let (_rt, wire, mut row, placement, rpc, op, _side) = opening_fixture(cwd.path());
    fs::create_dir_all(fixture_home(&wire)).unwrap();
    row.session = Some(SessionId::Codex(Uuid::new_v4()));
    row.codex_home = None;
    wire.lock().store.as_mut().unwrap().edit(|data| {
        data.conversations.insert(row.tab, row.clone());
        Ok(())
    }).unwrap();
    let tab = row.tab;
    assert_eq!(wire.open_thread("main", placement, row, rpc, op, None).await.unwrap_err(), "trial_legacy_codex");
    let status = wire.screen_conversation_status("main", placement, tab, None, false).await.unwrap();
    assert!(status.get("rolloutPending").is_none());
    assert!(status.get("legacyCodex").is_some());
    assert_ne!(status["reason"], "trial_codex_rollout_missing");
}

/// Six independent tabs in a 100-day tree. Use the same distribution as
/// rollouts::search_tests: 200 files/day, three quarters compressed except
/// for these six verified session headers.
#[tokio::test]
async fn empty_rollout_status_in_twenty_thousand_files_is_fast_for_one_and_five_tabs() {
    use chrono::{DateTime, Duration};
    let dir = tempfile::tempdir().unwrap();
    let (_rt, wire, row, placement, _rpc, _op, _side) = opening_fixture(dir.path());
    let home = fixture_home(&wire);
    let first = DateTime::parse_from_rfc3339("2025-03-01T12:00:00+09:00").unwrap();
    let mut tabs = Vec::new();
    for offset in 0..100 {
        let stamp = first + Duration::days(offset);
        let folder = home.join("sessions").join(stamp.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&folder).unwrap();
        let prefix = stamp.format("rollout-%Y-%m-%dT%H-%M-%S").to_string();
        for serial in 1u32..=200 {
            let mut bytes = [0u8; 16];
            bytes[..6].copy_from_slice(&stamp.timestamp_millis().to_be_bytes()[2..]);
            bytes[6] = 0x70;
            bytes[8] = 0x80;
            bytes[12..].copy_from_slice(&serial.to_be_bytes());
            let thread = Uuid::from_bytes(bytes);
            let path = folder.join(format!("{prefix}-{thread}.jsonl"));
            if (50..56).contains(&offset) && serial == 200 {
                let mut entry = row.clone();
                entry.tab = Uuid::new_v4();
                entry.allocation = Uuid::new_v4();
                entry.session = Some(SessionId::Codex(thread));
                entry.draft = "ready to edit".into();
                tabs.push(entry);
                let header = json!({"type":"session_meta","payload":{"id":thread}});
                fs::write(path, format!("{header}\n")).unwrap();
            } else if serial % 4 == 0 {
                fs::File::create(path).unwrap();
            } else {
                fs::File::create(path.with_extension("jsonl.zst")).unwrap();
            }
        }
    }
    {
        let mut state = wire.lock();
        state.direct.opening.clear();
        state.store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(None);
            data.conversations.remove(&row.tab);
            for entry in &tabs { data.conversations.insert(entry.tab, entry.clone()); }
            Ok(())
        }).unwrap();
    }
    for group in [&tabs[..1], &tabs[1..]] {
        let start = Instant::now();
        let mut work = tokio::task::JoinSet::new();
        for row in group {
            let first = wire.screen_conversation_status("main", placement, row.tab, None, false).await.unwrap();
            assert_eq!(first["rolloutPending"], true);
            assert_eq!(first["draft"], row.draft);
            assert_eq!(first["activity"], "stopped");
            let worker = wire.clone();
            let tab = row.tab;
            work.spawn(async move {
                let status = worker.screen_conversation_status("main", placement, tab, None, true).await.unwrap();
                assert!(status.get("rolloutPending").is_none() && status.get("reason").is_none());
            });
        }
        let editable = start.elapsed();
        while let Some(done) = work.join_next().await { done.unwrap(); }
        let checked = start.elapsed();
        let again = Instant::now();
        for row in group {
            let cached = wire.screen_conversation_status("main", placement, row.tab, None, false).await.unwrap();
            assert!(cached.get("rolloutPending").is_none() && cached.get("reason").is_none());
        }
        println!("rollout_status files=20000 tabs={} editable={editable:?} checked={checked:?} cached={:?}",
            group.len(), again.elapsed());
        let limit = if group.len() == 1 { 50 } else { 200 };
        assert!(checked <= std::time::Duration::from_millis(limit), "{checked:?} for {} tabs", group.len());
    }
}
