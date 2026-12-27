use super::super::{
    agent_session_id_exclusions_for_pane, codex_pane_conversation, find_codex_record, late_codex_search,
    mapped_agent_session_owners, new_metadata_store, sole_conversation, AgentSessionMapping,
    ConversationOwnershipHistory, SuccessorWatch,
};
use super::*;
use crate::agent_home_roots::Origin;
use crate::pty::session::{CodexSubmission, PtySession};
use serde_json::{json, Value};

const CWD: &str = "/same/work";
const ROOT: u32 = 1_900_000_001;
const MINE: u32 = ROOT + 3;
const OTHER: u32 = ROOT + 4;
const TAIL: u32 = ROOT + 5;

struct Fixture {
    dir: tempfile::TempDir,
    roots: [RecordRoot; 1],
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let roots = [RecordRoot { path: dir.path().to_owned(), origin: Origin::Global }];
        Self { dir, roots }
    }

    fn write(&self, id: &str, source: Value, seconds: u32, text: &str) -> PathBuf {
        let path = self.dir.path().join(format!("rollout-{id}.jsonl"));
        let at = format!("1970-01-01T00:00:{seconds:02}Z");
        let header =
            json!({"type":"session_meta", "timestamp":at, "payload":{"id":id, "cwd":CWD, "source":source}});
        let row =
            json!({"type":"event_msg", "timestamp":at, "payload":{"type":"user_message","message":text}});
        std::fs::write(&path, format!("{header}\n{row}\n")).unwrap();
        path
    }

    fn scan(&self, open: &[(PathBuf, u32)]) -> Ownership {
        self.scan_for(None, open)
    }

    fn scan_for(&self, current: Option<&str>, open: &[(PathBuf, u32)]) -> Ownership {
        self.scan_as(ROOT + 1, current, open)
    }

    fn scan_as(&self, agent: u32, current: Option<&str>, open: &[(PathBuf, u32)]) -> Ownership {
        let mut children =
            HashMap::from_iter((ROOT..MINE).map(|pid| (Pid::from_u32(pid), vec![Pid::from_u32(pid + 1)])));
        let shell = Pid::from_u32(ROOT);
        children.get_mut(&shell).unwrap().push(Pid::from_u32(TAIL));
        identify(
            &self.roots,
            &normalize_cwd_key(CWD),
            SystemTime::UNIX_EPOCH,
            &owner_pids(shell, &children, |p| p.as_u32() == agent || p.as_u32() == MINE, |_| false),
            current,
            None,
            |path, probe| {
                Some(open.iter().filter(|(file, _)| probe && path == file).map(|(_, pid)| *pid).collect())
            },
        )
    }

    fn before(&self, sent: CodexSubmission, excluded: &HashSet<String>) -> Option<String> {
        find_codex_record(&self.roots, CWD, None, true, excluded, Some(sent))
    }
}

#[test]
fn approval_down_enter_after_the_launch_prompt_keeps_the_open_conversation() {
    let f = Fixture::new();
    let mine = f.write("mine", json!("cli"), 11, "handoff");
    let peer = f.write("peer", json!("cli"), 12, "another");
    let sent = CodexSubmission::from_input(20_000, b"\x1b[B\r");
    assert!(sent.edited());
    let args = ["codex".into(), "handoff".into()];
    assert!(super::super::codex_input_matches(&mine, None, &args));
    assert_eq!(f.before(sent, &HashSet::new()), None);
    let records = f.scan(&[(mine, MINE), (peer, OTHER)]);
    assert_eq!(records.choose(None, None).as_deref(), Some("mine"));
    assert!(records.blocked.contains("peer"));
}

#[test]
fn tab_completion_after_a_rival_exits_gets_the_open_conversation() {
    let f = Fixture::new();
    let mine = f.write("mine", json!("cli"), 40, "read @example.md");
    let pty = PtySession::fixture_owner("pane", ROOT, Duration::ZERO, new_metadata_store());
    pty.watch_codex_input(Some((MINE, 1_000)));
    let at = |s| SystemTime::UNIX_EPOCH + Duration::from_secs(s);
    let mut watch = SuccessorWatch::default();
    late_codex_search(&mut watch, at(1), at(5), true, None);
    late_codex_search(&mut watch, at(1), at(10), false, None);
    pty.fixture_enter(b"\x1b[B\r", 20_000);
    pty.fixture_enter(b"read @ex\t\r", 40_000);
    let sent = pty.codex_submission((MINE, 1_000)).unwrap();
    assert!(sent.retry && !sent.edited() && watch.rival_until.is_some());
    assert_eq!(f.before(sent, &HashSet::new()), None);
    assert_eq!(f.scan(&[(mine, MINE)]).choose(None, None).as_deref(), Some("mine"));
}

#[test]
fn a_sibling_reader_cannot_move_a_resumed_pane_to_another_codex() {
    let f = Fixture::new();
    let peer = f.write("other", json!("cli"), 20, "another");
    let open = [(peer.clone(), TAIL), (peer, OTHER)];
    for agent in [ROOT + 1, ROOT + 2, MINE] {
        for holders in [&open[..1], &open[..], &open[1..]] {
            let files = f.scan_as(agent, Some("resumed"), holders);
            assert!(files.mine.is_none());
            assert!(files.blocked.contains("other"));
            assert_eq!(files.choose(Some("resumed".into()), None).as_deref(), Some("resumed"));
            assert_eq!(files.choose(None, Some("other".into())), None);
        }
    }
}

#[test]
fn a_command_that_a_resumed_codex_runs_cannot_move_the_pane_to_the_record_it_reads() {
    let f = Fixture::new();
    let pid = Pid::from_u32;
    let (launcher, shell, reader) = (ROOT + 1, MINE + 10, MINE + 11);
    let children = HashMap::from([
        (pid(ROOT), vec![pid(launcher)]),
        (pid(launcher), vec![pid(MINE)]),
        (pid(MINE), vec![pid(shell)]),
        (pid(shell), vec![pid(reader)]),
    ]);
    let tree = owner_pids(pid(ROOT), &children, |p| [launcher, MINE].contains(&p.as_u32()), |_| false);
    // The resumed record is older than the process, so it is not among the files.
    let scan = |open: &[(PathBuf, u32)]| {
        identify(
            &f.roots, &normalize_cwd_key(CWD), SystemTime::UNIX_EPOCH, &tree, Some("resumed"), None,
            |path, _| Some(open.iter().filter(|(file, _)| file == path).map(|(_, pid)| *pid).collect()),
        )
    };
    let peer = f.write("peer", json!("cli"), 20, "another");
    for readers in [&[reader][..], &[shell], &[OTHER, reader], &[reader, OTHER]] {
        let open: Vec<_> = readers.iter().map(|&pid| (peer.clone(), pid)).collect();
        let files = scan(&open);
        assert!(files.mine.is_none());
        assert!(files.blocked.contains("peer"));
        assert_eq!(files.choose(Some("resumed".into()), None).as_deref(), Some("resumed"));
        assert_eq!(files.choose(None, Some("peer".into())), None);
    }
    // After /new, Codex itself holds the new record, even while a command reads it.
    let next = f.write("next", json!("cli"), 30, "new");
    let files = scan(&[(peer, reader), (next.clone(), reader), (next, MINE)]);
    assert_eq!(files.mine.as_deref(), Some("next"));
    assert!(files.blocked.contains("peer"));
}

#[test]
fn another_codex_in_the_same_shell_can_take_over_from_a_resumed_job() {
    let f = Fixture::new();
    let pid = Pid::from_u32;
    let children = HashMap::from([
        (pid(ROOT), vec![pid(MINE), pid(OTHER), pid(TAIL)]),
        (pid(OTHER), vec![pid(OTHER + 10)]),
        (pid(TAIL), vec![pid(TAIL + 10)]),
    ]);
    let scan = |current: &str, open: &[(PathBuf, u32)], stopped: Option<u32>| {
        // The second job is a launcher and its native process.
        let tree = owner_pids(
            pid(ROOT), &children,
            |p| [MINE, OTHER, OTHER + 10].contains(&p.as_u32()),
            |p| stopped == Some(p.as_u32()),
        );
        identify(
            &f.roots, &normalize_cwd_key(CWD), SystemTime::UNIX_EPOCH, &tree, Some(current), None,
            |path, _| Some(open.iter().filter(|(file, _)| file == path).map(|(_, pid)| *pid).collect()),
        )
    };
    let old = f.write("a-old", json!("cli"), 10, "first");
    // Yesterday's resumed record is outside the scan window.
    let new = f.write("b-new", json!("cli"), 20, "second");
    for holder in [OTHER, OTHER + 10] {
        let files = scan("yesterday", &[(new.clone(), holder)], None);
        assert_eq!(files.choose(Some("yesterday".into()), None).as_deref(), Some("b-new"));
        assert!(!files.blocked.contains("b-new"));
    }
    let newest = f.write("c-peer", json!("cli"), 30, "other tab");
    let open = [(old, MINE), (new, OTHER), (newest, TAIL + 10)];
    let files = scan("a-old", &open, None);
    assert_eq!(files.mine.as_deref(), Some("b-new"));
    assert!(files.blocked.contains("c-peer"));
    assert_eq!(scan("b-new", &open, Some(MINE)).mine.as_deref(), Some("b-new"));
    assert_eq!(scan("a-old", &open, Some(OTHER)).mine.as_deref(), Some("a-old"));
}

#[test]
fn the_native_holder_counts_through_wrappers_and_after_a_broken_parent_link() {
    let f = Fixture::new();
    let open = [(f.write("mine", json!("cli"), 20, "request"), MINE)];
    // cmd, node, the native process, and a launcher no longer linked to the shell.
    for agent in [ROOT + 1, ROOT + 2, MINE, TAIL + 1] {
        assert_eq!(f.scan_as(agent, None, &open).mine.as_deref(), Some("mine"));
    }
}

#[test]
fn an_external_codex_cannot_be_claimed_by_a_menu_enter_at_the_same_time() {
    let f = Fixture::new();
    let other = f.write("other", json!("cli"), 20, "another");
    let sent = CodexSubmission::from_input(20_000, b"\x1b[B\r");
    let timed = f.before(sent, &HashSet::new());
    assert_eq!(timed.as_deref(), Some("other"));
    let records = f.scan(&[(other.clone(), std::process::id()), (other, OTHER)]);
    assert!(records.matching(None, &HashSet::new(), Some(sent)).is_empty());
    assert_eq!(records.choose(None, timed), None);
    assert_eq!(records.choose(None, None), None);
}

#[test]
fn another_panes_launcher_guess_cannot_exclude_my_open_record() {
    let f = Fixture::new();
    let mine = f.write("mine", json!("cli"), 20, "request");
    let mappings = HashMap::from([(
        "peer".to_owned(),
        AgentSessionMapping {
            agent_kind: Some("codex".into()),
            session_id: "mine".into(),
            hook_confirmed: false,
        },
    )]);
    let owners = mapped_agent_session_owners(&mappings);
    let mut history = ConversationOwnershipHistory::default();
    history.remember("mine", "peer");
    let mut excluded =
        agent_session_id_exclusions_for_pane(&HashSet::new(), &HashMap::new(), &owners, "pane");
    excluded.extend(history.exclusions("pane"));
    let sent = CodexSubmission::from_input(20_000, b"request\r");
    assert_eq!(f.before(sent, &excluded), None);
    let choice = f.scan(&[(mine, MINE)]).choose(None, None);
    let id = codex_pane_conversation(
        None,
        &mappings,
        &HashMap::new(),
        "pane",
        Pid::from_u32(MINE),
        &excluded,
        choice,
    );
    assert_eq!(id.as_deref(), Some("mine"));
}

#[test]
fn a_provisional_time_binding_yields_the_reader_and_completion_to_the_owner() {
    use super::super::CodexRolloutDetector;
    use crate::session_state::{AttentionKind, EvidenceSignal};
    let f = Fixture::new();
    let now = chrono::Utc::now();
    let at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let process =
        CodexProcessIdentity { pid: MINE, started_at: now.timestamp_millis() as u64, session_epoch: 1 };
    let peer = CodexProcessIdentity { pid: OTHER, ..process };
    let path = f.dir.path().join("rollout-mine.jsonl");
    let header =
        json!({"type":"session_meta","timestamp":at,"payload":{"id":"mine","cwd":CWD,"source":"cli"}});
    let done = json!({"type":"event_msg","timestamp":at,"payload":{"type":"task_complete","turn_id":"t"}});
    std::fs::write(&path, format!("{header}\n{done}\n")).unwrap();
    let mut reader = CodexRolloutDetector::with_sessions_root(f.dir.path().to_owned());
    reader.poll("peer", peer, None);
    assert_eq!(reader.conversation("peer"), Some("mine"));
    let mine = f.scan(&[(path.clone(), MINE)]);
    let result = reader.poll_observed("pane", process, mine.mine.as_deref(), Some(&mine));
    assert_eq!(reader.conversation("pane"), Some("mine"));
    assert_eq!(reader.conversation("peer"), None);
    assert!(result
        .iter()
        .any(|e| matches!(e.signal, EvidenceSignal::Hook { attention: AttentionKind::Done, .. })));
    reader.remove("pane");
    let foreign = f.scan(&[(path, OTHER)]);
    assert!(reader.poll_observed("peer", peer, None, Some(&foreign)).is_empty());
    assert_eq!(reader.conversation("peer"), None);
}

#[test]
fn new_holds_the_old_number_until_the_next_open_cli_record_even_beside_a_rival() {
    let f = Fixture::new();
    let old = f.write("a-old", json!("cli"), 12, "first");
    let peer = f.write("b-peer", json!("cli"), 13, "peer");
    let current = || Some("a-old".to_owned());
    let gap = f.scan_for(Some("a-old"), &[(peer.clone(), OTHER)]);
    assert_eq!(gap.choose(current(), None), current());
    let next = f.write("c-new", json!("cli"), 20, "second");
    let both = f.scan_for(Some("a-old"), &[(old.clone(), MINE), (next.clone(), MINE - 1)]);
    assert_eq!(both.choose(current(), None), current());
    let records = f.scan_for(Some("a-old"), &[(peer, OTHER), (old, MINE), (next, MINE)]);
    assert_eq!(records.choose(current(), None).as_deref(), Some("c-new"));
}

fn watch(number: Option<&str>, entered: Option<u64>) -> Watch {
    Watch {
        process: CodexProcessIdentity { pid: MINE, started_at: 1_000, session_epoch: 1 },
        folder: normalize_cwd_key(CWD),
        number: number.map(str::to_owned),
        entered,
        search_since: None,
        checked: None,
        left: HashSet::new(),
        result: Ownership::default(),
    }
}

#[test]
fn a_just_imported_fork_source_is_neither_a_holder_nor_a_time_match() {
    let f = Fixture::new();
    let copy = "24680000-0000-4000-8000-000000000001";
    let path = f.write(copy, json!("cli"), 10, "copied");
    let args = ["codex", "-c", "key=value", "fork", "--no-alt-screen", copy].map(str::to_owned);
    let source = super::super::codex_fork_source(&args);
    assert_eq!(source, Some(copy));
    assert_eq!(super::super::session_id_from_args(&args, true), None);
    for open in [false, true] {
        let files = identify(
            &f.roots, &normalize_cwd_key(CWD), SystemTime::UNIX_EPOCH,
            &HashMap::from([(MINE, Pid::from_u32(MINE))]), None, source,
            |file, _| Some(if open && file == path.as_path() { vec![MINE] } else { vec![] }),
        );
        assert_eq!(files.mine, None);
        assert!(!files.allows(copy));
        assert!(files.matching(None, &HashSet::new(), None).is_empty());
    }
}

#[test]
fn codex_fork_picks_up_the_new_record_without_another_enter() {
    let f = Fixture::new();
    let source = "24680000-0000-4000-8000-000000000001";
    let args = ["codex", "fork", source, "summarize"].map(str::to_owned);
    let exact = super::super::session_id_from_args(&args, true);
    let entered = Some(10_000);
    let mut watch = watch(exact.as_deref(), entered);
    assert!(watch.due(entered, 10_000, exact.is_none()));
    watch.complete(f.scan(&[]), entered, 10_000);
    assert_eq!(watch.result.choose(exact, None), None);
    let forked = "24680000-0000-4000-8000-000000000002";
    let path = f.dir.path().join(format!("rollout-{forked}.jsonl"));
    let header = json!({"type":"session_meta", "payload":{
        "source":"cli", "id":forked, "forked_from_id":source, "cwd":CWD
    }});
    std::fs::write(&path, format!("{header}\n")).unwrap();
    assert!(watch.due(entered, 20_000, false));
    watch.complete(f.scan(&[(path, MINE)]), entered, 20_000);
    assert_eq!(watch.result.choose(None, None).as_deref(), Some(forked));
}

#[test]
fn a_late_rollout_after_new_is_checked_again_without_another_enter() {
    let f = Fixture::new();
    let old = f.write("a-old", json!("cli"), 10, "first");
    let peer = f.write("b-peer", json!("cli"), 13, "peer");
    let mut watch = watch(None, None);
    let mut open = vec![(old, MINE), (peer, OTHER)];
    watch.complete(f.scan(&open), Some(10_000), 11_000);
    let entered = Some(20_000);
    assert!(!watch.due(entered, 20_000, false));
    watch.checked = None;
    assert!(watch.due(entered, 20_000, false));
    // The new file does not exist yet. The cached PID of the old one still lives.
    watch.complete(f.scan(&open), entered, 20_000);
    assert_eq!(watch.number.as_deref(), Some("a-old"));
    watch.checked = None;
    assert!(watch.due(entered, 32_000, false));
    open.push((f.write("c-late", json!("cli"), 32, "next"), MINE));
    watch.complete(f.scan(&open), entered, 32_000);
    assert_eq!(watch.number.as_deref(), Some("c-late"));
    watch.checked = None;
    assert!(!watch.due(entered, 32_000, false));
    watch.move_to("resumed", entered);
    watch.complete(f.scan(&open), Some(40_000), 40_000);
    assert_eq!(watch.number.as_deref(), Some("resumed"));
    assert!(watch.result.mine.is_none());
}

#[test]
fn a_numbered_pane_searches_after_an_enter_and_then_less_often() {
    // However long it has been silent, a restored pane has nothing to look for.
    assert!(!watch(Some("resumed"), None).due(None, 9_000_000, true));
    let mut watch = watch(Some("resumed"), Some(10_000));
    assert!(!watch.due(Some(10_000), 9_000_000, true));
    let status = Some(100_000);
    watch.checked = Some(99_000);
    assert!(!watch.due(status, 100_000, false));
    for (rest, now, due) in [
        (9, 110_000, false),
        (11, 112_000, true),
        (11, 159_000, true),
        (11, 160_000, false),
        (59, 9_000_000, false),
        (61, 9_000_000, true),
    ] {
        watch.checked = Some(now - rest * 1_000);
        assert_eq!(watch.due(status, now, false), due, "{rest} s of rest at {now}");
    }
    watch.number = None;
    watch.checked = Some(9_000_000 - 11_000);
    assert!(watch.due(status, 9_000_000, false));
}

#[test]
fn advancing_the_wall_clock_eight_hours_does_not_delay_the_first_rescan() {
    let mut watch = watch(Some("old"), None);
    let entered = Some(100_000);
    let seen = 100_000 + 8 * 60 * 60 * 1_000;
    watch.checked = Some(seen);
    assert!(!watch.due(entered, seen, false));
    assert!(!watch.due(entered, seen + 9_999, false));
    assert!(watch.due(entered, seen + 10_000, false));
}

#[test]
fn setting_the_wall_clock_back_eight_hours_does_not_extend_fast_rescans() {
    let mut watch = watch(Some("old"), None);
    let seen = 100_000;
    let entered = Some(seen + 8 * 60 * 60 * 1_000);
    watch.checked = Some(seen);
    assert!(!watch.due(entered, seen, false));
    watch.checked = Some(seen + 49_000);
    assert!(watch.due(entered, seen + 59_999, false));
    assert!(!watch.due(entered, seen + 60_000, false));
    // A new Enter can have an earlier timestamp than the previous one.
    assert!(watch.due(Some(90_000), seen + 60_001, false));
}

#[test]
fn a_hook_keeps_its_number_across_an_empty_scan_and_a_late_previous_holder() {
    let f = Fixture::new();
    let old = f.write("old", json!("cli"), 10, "first");
    let mut owners = CodexOwners::default();
    let process = CodexProcessIdentity { pid: MINE, started_at: 1_000, session_epoch: 1 };
    let entered = Some(20_000);
    let observe = |owners: &mut CodexOwners, hook: &str, entered| {
        let current = super::super::current_codex_conversation(
            Some(hook.to_owned()),
            Some("old".into()),
            Some("old".into()),
            &ConversationOwnershipHistory::default(),
            "pane",
        );
        // With no CWD, only the fixture below supplies file observations.
        let files = owners.check(
            "pane", process, "", Pid::from_u32(ROOT), &HashMap::new(), &System::new(), None,
            current.as_deref(), entered, false,
        );
        files.choose(current, Some("old".into()))
    };
    assert_eq!(observe(&mut owners, "old", None).as_deref(), Some("old"));
    let watch = owners.watches.get_mut("pane").unwrap();
    assert!(watch.due(entered, 20_000, false));
    watch.complete(Ownership { pending: true, ..Ownership::default() }, entered, 20_000);
    assert_eq!(observe(&mut owners, "new", entered).as_deref(), Some("new"));
    for files in [f.scan(&[]), f.scan(&[(old, MINE)])] {
        let watch = owners.watches.get_mut("pane").unwrap();
        watch.complete(files, entered, 30_000);
        assert!(!watch.due(entered, 100_000, false));
        assert_eq!(watch.number.as_deref(), Some("new"));
        assert_eq!(observe(&mut owners, "new", entered).as_deref(), Some("new"));
    }
    let watch = owners.watches.get_mut("pane").unwrap();
    assert!(watch.due(Some(110_000), 110_000, false));
    owners.continued("pane", 110_000);
    assert!(!owners.watches.get_mut("pane").unwrap().due(Some(110_000), 180_000, false));
}

#[test]
fn ownership_advances_an_old_confirmed_mapping_but_not_a_more_recent_hook() {
    use crate::commands::session_mapping::{read_session_mapping_files_for_ids, write_hook_session_mapping};
    let dir = tempfile::tempdir().unwrap();
    let read = || read_session_mapping_files_for_ids(dir.path(), ["pane"]);
    write_hook_session_mapping(dir.path(), "pane", "codex", "first", None).unwrap();
    let old = read();
    save_mapping(dir.path(), "pane", "second", old.get("pane"));
    let confirmed = read();
    assert!(confirmed["pane"].hook_confirmed);
    assert_eq!(confirmed["pane"].session_id, "second");
    write_hook_session_mapping(dir.path(), "pane", "codex", "third", None).unwrap();
    save_mapping(dir.path(), "pane", "second", confirmed.get("pane"));
    assert_eq!(read()["pane"].session_id, "third");
}

#[test]
fn child_exec_and_other_directories_do_not_compete_for_the_number() {
    let f = Fixture::new();
    let child = f.write("child", json!({"subagent":{"thread_spawn":{}}}), 16, "child");
    let exec = f.write("exec", json!("exec"), 17, "exec");
    let other = f.write("away", json!("cli"), 18, "away");
    let header = json!({"type":"session_meta","payload":{"source":"cli","id":"away","cwd":"/other"}});
    std::fs::write(&other, format!("{header}\n")).unwrap();
    let records = f.scan(&[(child, MINE), (exec, MINE), (other, MINE)]);
    assert!(records.files.is_empty());
    assert_eq!(records.choose(None, None), None);
    for id in ["child", "exec"] {
        assert!(records.blocked.contains(id));
        assert_eq!(records.choose(None, Some(id.into())), None);
    }
}

#[test]
fn an_unavailable_owner_or_a_self_read_keeps_the_existing_record_match() {
    let f = Fixture::new();
    let path = f.write("mine", json!("cli"), 20, "request");
    let sent = CodexSubmission::from_input(20_000, b"request\r");
    for open in [vec![], vec![(path, std::process::id())]] {
        let files = f.scan(&open);
        assert_eq!(files.mine, None);
        let found = sole_conversation(files.matching(None, &HashSet::new(), Some(sent)));
        assert_eq!(files.choose(None, found).as_deref(), Some("mine"));
    }
}

#[test]
fn only_the_newest_eight_cli_files_are_probed_and_live_pids_are_not_requeried() {
    let f = Fixture::new();
    for n in 0..12 {
        f.write(&format!("{n:02}"), json!("cli"), n, "prompt");
    }
    let mut probed = Vec::new();
    let files = identify(
        &f.roots,
        &normalize_cwd_key(CWD),
        SystemTime::UNIX_EPOCH,
        &HashMap::from([(ROOT, Pid::from_u32(ROOT))]),
        None,
        None,
        |path, probe| {
            if probe {
                probed.push(path.to_owned());
                return None;
            }
            Some(vec![])
        },
    );
    assert_eq!(probed.len(), 8);
    assert_eq!(probed[0].file_name().unwrap(), "rollout-11.jsonl");
    assert!(files.pending);
    assert_eq!(files.choose(None, Some("11".into())), None);
    let path = probed[0].clone();
    let mut cache = FileCache::default();
    cache.checked.insert(path.clone(), Sample { at: Instant::now(), processes: vec![(MINE, 1)] });
    cache.refresh(|_| Some(1));
    assert_eq!(cache.lookup(&path, true), Some(vec![MINE]));
    assert!(cache.queued.is_empty());
    cache.refresh(|_| Some(2));
    assert!(!cache.checked.contains_key(&path));
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn native_query_finds_both_the_reader_and_its_child() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::{Command, Stdio};
    const FILE: &str = "MYCMUX_TEST_OPEN_ROLLOUT";
    if let Some(path) = std::env::var_os(FILE) {
        let _held = std::fs::File::open(path).unwrap();
        println!("file-open");
        std::io::stdout().flush().unwrap();
        std::io::stdin().read_line(&mut String::new()).unwrap();
        return;
    }

    let file = tempfile::NamedTempFile::new().unwrap();
    let path = file.path().to_owned();
    let mut command = Command::new(std::env::current_exe().unwrap());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    let mut child = command
        .arg("native_query_finds_both_the_reader_and_its_child")
        .arg("--nocapture")
        .env(FILE, &path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let ready = output.by_ref().lines().map_while(Result::ok).any(|line| line.contains("file-open"));
    let pids = [std::process::id(), child.id()];
    let result = holders(std::slice::from_ref(&path), &pids);
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success() && ready);
    for pid in pids {
        assert!(result.get(&path).is_some_and(|found| found.contains(&pid)), "missing PID {pid}");
    }
}
