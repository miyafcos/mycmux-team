use super::*;
use serde_json::json;
use std::process::{Command, Stdio};

const START: u64 = 1_800_000_000;
const SHELL: u32 = 1;

/// A process table written by the test.
#[derive(Default)]
struct Table {
    running: HashMap<u32, u64>,
    below_shell: Vec<u32>,
    dirs: HashMap<u32, PathBuf>,
    usual: PathBuf,
    agent: Option<u32>,
    listings: usize,
    parents: HashMap<u32, u32>,
    commands: HashMap<u32, (&'static str, &'static [&'static str])>,
}

impl Processes for Table {
    fn started_at(&mut self, pid: u32) -> Option<u64> {
        self.running.get(&pid).copied()
    }
    fn refresh(&mut self) {
        self.listings += 1;
    }
    fn below(&self, _root: u32) -> Vec<u32> {
        self.below_shell.clone()
    }
    fn parent(&self, pid: u32) -> Option<u32> {
        self.parents.get(&pid).copied()
    }
    fn cli_command(&self, pid: u32) -> Option<(&'static str, Vec<String>)> {
        let (kind, args) = self.commands.get(&pid)?;
        Some((*kind, args.iter().map(|arg| arg.to_string()).collect()))
    }
    fn config_dirs(&mut self, pids: &[u32]) -> Vec<Vec<PathBuf>> {
        pids.iter()
            .map(|pid| vec![self.dirs.get(pid).unwrap_or(&self.usual).clone()])
            .collect()
    }
    fn agent_below(&self, _root: u32) -> Option<u32> {
        self.agent
    }
}

fn watch(home: &Path, processes: &[u32]) -> CliWatch<Table> {
    let mut table = Table { usual: home.to_path_buf(), ..Table::default() };
    table.below_shell = [&[SHELL], processes].concat();
    for pid in &table.below_shell {
        table.running.insert(*pid, START);
    }
    CliWatch::with(table)
}

fn tab(kind: &str) -> CliTarget {
    CliTarget { tab: "tab".into(), agent_kind: kind.into(), root_pid: Some(SHELL), hooked: None }
}

fn ticks(started_at: u64) -> String {
    ((started_at + 11_644_473_600) * 10_000_000).to_string()
}

fn write(home: &Path, pid: u32, started_at: u64, more: Value) {
    let mut file = json!({ "pid": pid, "sessionId": "first", "procStart": ticks(started_at), "version": "2.1.358" });
    for (key, value) in more.as_object().unwrap() {
        file[key] = value.clone();
    }
    std::fs::create_dir_all(home.join("sessions")).unwrap();
    std::fs::write(home.join("sessions").join(format!("{pid}.json")), file.to_string()).unwrap();
}

fn poll(watch: &mut CliWatch<Table>, target: &CliTarget, now: u64) -> Vec<CliChange> {
    watch.poll(std::slice::from_ref(target), now).into_iter().map(|(_, change)| change).collect()
}

fn started(pid: u32, started_at: u64) -> CliChange {
    CliChange::Process(Some(ProcessId { pid, started_at }))
}

const ENDED: CliChange = CliChange::Process(None);

fn report(pid: u32, session_id: &str, status: Option<&str>, waiting_for: Option<&str>) -> CliChange {
    CliChange::Report(Some(CliReport {
        process: ProcessId { pid, started_at: START },
        session_id: session_id.into(),
        status: status.map(str::to_string),
        waiting_for: waiting_for.map(str::to_string),
    }))
}

fn busy(pid: u32) -> CliChange {
    report(pid, "first", Some("busy"), None)
}

#[test]
fn a_tab_without_hooks_is_bound_to_the_nearest_process_that_writes_a_status_file() {
    let home = tempfile::tempdir().unwrap();
    // 2 is a wrapper without a file, 3 the CLI, 4 a CLI the CLI started itself.
    let mut watch = watch(home.path(), &[2, 3, 4]);
    write(home.path(), 3, START, json!({ "status": "busy" }));
    write(home.path(), 4, START, json!({ "status": "idle", "sessionId": "nested" }));
    assert_eq!(poll(&mut watch, &tab("claude"), 0), [started(3, START), busy(3)]);
    assert_eq!(poll(&mut watch, &tab("claude"), 500), []);
}

#[test]
fn the_hooks_process_comes_first_and_its_own_config_folder_is_read() {
    let home = tempfile::tempdir().unwrap();
    let account = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2, 3]);
    watch.processes.dirs.insert(3, account.path().to_path_buf());
    write(home.path(), 2, START, json!({ "status": "idle", "sessionId": "other" }));
    write(account.path(), 3, START, json!({ "status": "busy" }));
    let mut target = tab("claude-codex");
    target.hooked = Some(ProcessId { pid: 3, started_at: START });
    assert_eq!(poll(&mut watch, &target, 0), [started(3, START), busy(3)]);
    assert_eq!(watch.processes.listings, 0, "a known process needs no search");
}

#[test]
fn a_status_without_a_conversation_never_identifies_the_cli() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    for (i, id) in ["", "  "].into_iter().enumerate() {
        write(home.path(), 2, START, json!({ "status": "waiting", "sessionId": id }));
        assert!(poll(&mut watch, &tab("claude"), i as u64 * 2_000).is_empty());
    }
}

#[test]
fn a_file_left_by_another_process_with_the_same_number_is_not_used() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    write(home.path(), 2, START - 100, json!({ "status": "busy" }));
    assert_eq!(poll(&mut watch, &tab("claude"), 0), []);
    // A start time in another form: the file has to be newer than the process.
    let other_form = |written: u64| json!({ "status": "busy", "procStart": "Thu Jan 14 08:00:00 2027", "startedAt": written * 1_000 });
    write(home.path(), 2, START, other_form(START - 1));
    assert_eq!(poll(&mut watch, &tab("claude"), 2_000), []);
    write(home.path(), 2, START, other_form(START + 2));
    assert_eq!(poll(&mut watch, &tab("claude"), 4_000), [started(2, START), busy(2)]);
}

#[test]
fn values_are_passed_on_as_written_and_unknown_ones_are_noted_once() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    // No status yet, as in the first seconds of a CLI.
    write(home.path(), 2, START, json!({}));
    assert_eq!(
        poll(&mut watch, &tab("claude"), 0),
        [started(2, START), report(2, "first", None, None)]
    );
    let cases = [
        ("busy", None),
        ("shell", None),
        ("idle", None),
        ("waiting", Some("permission prompt")),
        ("waiting", Some("dialog open")),
        ("waiting", Some("something newer")),
        ("compacting", None),
        ("idle", None),
        ("compacting", None),
    ];
    for (status, waiting_for) in cases {
        let mut more = json!({ "status": status });
        if let Some(reason) = waiting_for {
            more["waitingFor"] = json!(reason);
        }
        write(home.path(), 2, START, more);
        assert_eq!(
            poll(&mut watch, &tab("claude"), 500),
            [report(2, "first", Some(status), waiting_for)]
        );
    }
    let mut noted: Vec<_> = watch.logged.iter().map(String::as_str).collect();
    noted.sort_unstable();
    assert_eq!(
        noted,
        ["status=compacting version=2.1.358", "waitingFor=something newer version=2.1.358"]
    );
    // `/clear` and `--resume` move the same process to another conversation.
    write(home.path(), 2, START, json!({ "status": "idle", "sessionId": "second-conversation" }));
    assert_eq!(
        poll(&mut watch, &tab("claude"), 1_000),
        [report(2, "second-conversation", Some("idle"), None)]
    );
}

#[test]
fn an_unreadable_file_keeps_the_last_reading_for_three_awake_seconds() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    let hour = 3_600_000_u64;
    let at = |updated: u64| json!({ "status": "busy", "statusUpdatedAt": updated });
    write(home.path(), 2, START, at(START * 1_000));
    assert_eq!(poll(&mut watch, &tab("claude"), 0), [started(2, START), busy(2)]);
    // The PC's clock set eight hours ahead, then one hour back, changes nothing.
    for updated in [START * 1_000 + 8 * hour, START * 1_000 - hour] {
        write(home.path(), 2, START, at(updated));
        assert_eq!(poll(&mut watch, &tab("claude"), 500), []);
    }
    std::fs::write(home.path().join("sessions/2.json"), "{\"pid\":2,").unwrap();
    assert_eq!(poll(&mut watch, &tab("claude"), 1_000), []);
    assert_eq!(poll(&mut watch, &tab("claude"), 3_999), []);
    assert_eq!(poll(&mut watch, &tab("claude"), 4_000), [CliChange::Report(None)]);
    write(home.path(), 2, START, json!({ "status": "busy" }));
    assert_eq!(poll(&mut watch, &tab("claude"), 6_000), [busy(2)]);
}

#[test]
fn an_ended_process_is_told_at_once_and_a_new_one_is_picked_up() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    write(home.path(), 2, START, json!({ "status": "busy" }));
    poll(&mut watch, &tab("claude"), 0);
    // Killed: the file stays behind.
    watch.processes.running.remove(&2);
    assert_eq!(poll(&mut watch, &tab("claude"), 500), [ENDED]);
    watch.processes.below_shell = vec![SHELL, 4];
    watch.processes.running.insert(4, START + 50);
    write(home.path(), 4, START + 50, json!({ "status": "idle" }));
    let idle = |started_at: u64| {
        CliChange::Report(Some(CliReport {
            process: ProcessId { pid: 4, started_at },
            session_id: "first".into(),
            status: Some("idle".into()),
            waiting_for: None,
        }))
    };
    assert_eq!(poll(&mut watch, &tab("claude"), 2_500), [started(4, START + 50), idle(START + 50)]);
    // Restarted between two polls, with the same number.
    watch.processes.running.insert(4, START + 90);
    write(home.path(), 4, START + 90, json!({ "status": "idle" }));
    assert_eq!(poll(&mut watch, &tab("claude"), 3_000), [ENDED]);
    assert_eq!(poll(&mut watch, &tab("claude"), 4_500), [started(4, START + 90), idle(START + 90)]);
    let seat = |started_at| ProcessId { pid: 4, started_at }.seat_process();
    assert_ne!(seat(START + 50).id, seat(START + 90).id);
    assert_eq!(seat(START).started_at, START as i64 * 1_000);
}

#[test]
fn a_terminal_that_is_gone_takes_its_cli_with_it() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    write(home.path(), 2, START, json!({ "status": "busy" }));
    let mut target = tab("claude");
    poll(&mut watch, &target, 0);
    target.root_pid = None;
    assert_eq!(poll(&mut watch, &target, 500), [ENDED]);
    assert_eq!(poll(&mut watch, &target, 3_000), []);
    assert_eq!(watch.poll(&[], 3_500), []);
    assert!(watch.tabs.is_empty());
}

#[test]
fn a_cli_without_status_files_is_still_followed_to_its_end() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    let target = tab("codex");
    for now in [0, 500, 1_500] {
        assert_eq!(poll(&mut watch, &target, now), []);
    }
    assert_eq!(watch.processes.listings, 1, "an empty terminal is not listed on every poll");
    watch.processes.agent = Some(2);
    assert_eq!(poll(&mut watch, &target, 2_000), [started(2, START)]);
    watch.processes.running.remove(&2);
    watch.processes.agent = None;
    assert_eq!(poll(&mut watch, &target, 2_500), [ENDED]);
}

#[test]
fn only_a_command_line_without_any_text_was_given_nothing_to_do() {
    let home = tempfile::tempdir().unwrap();
    let node: &[&str] = &["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\利用者\\npm\\codex.js", "--model", "some-model"];
    for (args, may) in [
        (&["codex", "-c", "tui.x=\"y\"", "--no-alt-screen"] as &[&str], false),
        (node, false),
        (&["codex.exe", "--model", "some-model", "fix the build"], true),
        (&["codex", "表を直して"], true),
    ] {
        let mut watch = watch(home.path(), &[2]);
        assert!(watch.may_have_prompt("tab"), "no CLI is known yet");
        watch.processes.agent = Some(2);
        poll(&mut watch, &tab("codex"), 0);
        assert!(watch.may_have_prompt("tab"), "its command line is not known");
        watch.processes.commands.insert(2, ("codex", args));
        assert_eq!(watch.may_have_prompt("tab"), may, "{args:?}");
    }
}

#[test]
fn option_values_are_not_prompts_but_text_after_them_is() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    watch.processes.agent = Some(2);
    poll(&mut watch, &tab("codex"), 0);
    for (kind, args, may) in [
        ("codex", &["codex", "--no-alt-screen", "--cd", "D:/作業"] as &[&str], false),
        ("codex", &["codex", "--cd=D:/作業", "-c", "x=two words", "-p", "日本語"], false),
        ("codex", &["codex", "-C", "D:/foo bar", "--image", "図.png", "--add-dir", "資料"], false),
        ("codex", &["codex", "--config", "x=two words", "-m", "モデル", "直して"], true),
        ("claude", &["claude", "--settings", "a b.json", "-n", "新しい会話"], false),
        ("claude", &["claude", "--add-dir", "作業", "追加", "--append-system-prompt=two words"], false),
        ("claude", &["claude", "--system-prompt", "説明", "--", "fix the build"], true),
        ("claude", &["claude", "-c", "続きを"], true),
        ("claude", &["claude", "-p", "続きを"], true),
    ] {
        watch.processes.commands.insert(2, (kind, args));
        assert_eq!(watch.may_have_prompt("tab"), may, "{args:?}");
    }
}

#[test]
fn a_one_shot_run_after_the_cli_ended_is_not_taken_for_it() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2]);
    write(home.path(), 2, START, json!({ "status": "idle" }));
    watch.processes.commands.insert(2, ("claude", &["claude"]));
    poll(&mut watch, &tab("claude"), 0);
    watch.processes.running.remove(&2);
    assert_eq!(poll(&mut watch, &tab("claude"), 500), [ENDED]);
    // A script starts `claude -p`, which starts a tool that runs a CLI of its own.
    watch.processes.below_shell = vec![SHELL, 3, 4, 5];
    watch.processes.parents = HashMap::from([(3, SHELL), (4, 3), (5, 4)]);
    watch.processes.commands.insert(4, ("claude", &["claude", "-p", "question"]));
    watch.processes.commands.insert(5, ("claude", &["claude"]));
    for pid in [3, 4, 5] {
        watch.processes.running.insert(pid, START + 50);
    }
    for pid in [4, 5] {
        write(home.path(), pid, START + 50, json!({ "status": "busy", "sessionId": "job" }));
    }
    // The process monitor's rule names the job as well.
    for agent in [4, 5] {
        watch.processes.agent = Some(agent);
        assert_eq!(poll(&mut watch, &tab("claude"), 2_000 * u64::from(agent)), []);
    }
}

#[test]
fn tabs_whose_clis_ended_at_different_times_share_one_listing() {
    let home = tempfile::tempdir().unwrap();
    let mut watch = watch(home.path(), &[2, 3, 4, 5]);
    let targets: Vec<CliTarget> = [2, 3, 4, 5]
        .map(|pid| {
            write(home.path(), pid, START, json!({ "status": "idle" }));
            let hooked = Some(ProcessId { pid, started_at: START });
            CliTarget { tab: format!("tab-{pid}"), hooked, ..tab("claude") }
        })
        .into();
    watch.poll(&targets, 0);
    watch.processes.below_shell = vec![SHELL];
    assert_eq!(watch.processes.listings, 0);
    for (now, ended) in [(2_000, 2), (2_500, 3), (3_000, 4), (3_500, 5)] {
        watch.processes.running.remove(&ended);
        assert_eq!(watch.poll(&targets, now), [(format!("tab-{ended}"), ENDED)]);
    }
    assert_eq!(watch.processes.listings, 1);
    watch.poll(&targets, 4_000);
    assert_eq!(watch.processes.listings, 2);
}

#[test]
fn only_a_hooks_identity_names_the_process_without_a_search() {
    let identity = |from_hook| TrustedAgentIdentity {
        session_epoch: 1,
        kind: "claude".into(),
        session_id: "first".into(),
        agent_pid: 2,
        agent_started_at: START,
        from_hook,
    };
    assert_eq!(hooked_process(Some(identity(true))), Some(ProcessId { pid: 2, started_at: START }));
    assert_eq!(hooked_process(Some(identity(false))), None);
}

/// A script that sets the folder and then becomes the CLI keeps its number.
/// Windows has no such thing.
#[cfg(unix)]
#[test]
fn a_folder_set_just_before_the_cli_took_over_is_seen() {
    use std::io::Write;
    let home = tempfile::tempdir().unwrap();
    let mut child = Command::new("/bin/sh")
        .args(["-c", r#"read go; export CLAUDE_CONFIG_DIR="$1"; exec "$2" --exact session_state::cli_status::tests::stands_in_for_a_cli --ignored"#, "sh"])
        .arg(home.path())
        .arg(std::env::current_exe().unwrap())
        .env_remove("CLAUDE_CONFIG_DIR")
        .env("MYCMUX_TEST_STAND_IN", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut processes = OsProcesses::default();
    let wanted = vec![vec![home.path().to_path_buf()]];
    let before = processes.config_dirs(&[child.id()]);
    child.stdin.take().unwrap().write_all(b"go\n").unwrap();
    let mut after = processes.config_dirs(&[child.id()]);
    for _ in 0..100 {
        if after == wanted {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        after = processes.config_dirs(&[child.id()]);
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert_ne!(before, wanted);
    assert_eq!(after, wanted);
}

#[test]
fn only_the_config_folder_is_taken_from_an_environment() {
    let environ = |entries: &[&str]| entries.iter().map(OsString::from).collect::<Vec<_>>();
    assert_eq!(
        config_dir_in(&environ(&["OTHER=1", "Claude_Config_Dir=/somewhere/config"])),
        Some(PathBuf::from("/somewhere/config"))
    );
    assert_eq!(config_dir_in(&environ(&["CLAUDE_CONFIG_DIR=", "OTHER=2"])), None);
}

/// Not a test: the process the next test starts and ends.
#[test]
#[ignore = "helper process for a_real_cli_process_is_found_read_and_seen_to_end"]
fn stands_in_for_a_cli() {
    if std::env::var_os("MYCMUX_TEST_STAND_IN").is_some() {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}

#[test]
fn a_real_cli_process_is_found_read_and_seen_to_end() {
    let home = tempfile::tempdir().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session_state::cli_status::tests::stands_in_for_a_cli", "--ignored"])
        .env("MYCMUX_TEST_STAND_IN", "1")
        .env("CLAUDE_CONFIG_DIR", home.path())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut processes = OsProcesses::default();
    let started_at = processes.started_at(child.id());
    let written = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as u64;
    write(home.path(), child.id(), 0, json!({ "status": "busy", "procStart": null, "startedAt": written }));
    processes.refresh();
    let listed = processes.below(std::process::id()).contains(&child.id());
    let mut watch = CliWatch::<OsProcesses>::default();
    let target = CliTarget { root_pid: Some(child.id()), ..tab("claude") };
    let found = watch.poll(std::slice::from_ref(&target), 0);
    child.kill().unwrap();
    child.wait().unwrap();
    let ended = watch.poll(std::slice::from_ref(&target), 500);

    let id = ProcessId { pid: child.id(), started_at: started_at.expect("a running process has a start time") };
    let said = CliReport { process: id, session_id: "first".into(), status: Some("busy".into()), waiting_for: None };
    assert!(listed);
    assert_eq!(
        found,
        [
            ("tab".to_string(), CliChange::Process(Some(id))),
            ("tab".to_string(), CliChange::Report(Some(said))),
        ]
    );
    assert_eq!(processes.started_at(child.id()), None);
    assert_eq!(ended, [("tab".to_string(), ENDED)]);
}
