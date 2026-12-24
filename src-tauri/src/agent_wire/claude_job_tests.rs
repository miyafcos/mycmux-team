//! Windows lifecycle tests for the shared, unsuspended launch path. Each actor re-enters
//! this test executable with a clean environment. A separate outer job is a cleanup guard
//! for the tests that deliberately create a grandchild outside the conversation job.
#![cfg(windows)]

use super::acp_child::{Job, Launch, Started};
use super::tree_stop::{self, Birth, Os, Processes, TreeStop, TREE_WAIT};
use crate::util::process::CREATE_NO_WINDOW;
use std::collections::HashSet;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::process::Command;
use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

const ROLE: &str = "MYCMUX_TEST_CLAUDE_JOB_ACTOR";
const ACTOR: &str = "agent_wire::claude_job_tests::fake_actor";

fn fake(dir: &Path, role: &str) -> Command {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", ACTOR, "--test-threads=1"])
        .current_dir(dir)
        .env_clear()
        .env(ROLE, role)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

fn wait_for(path: &Path) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Some(line) = text.strip_suffix('\n') {
                return line.to_owned();
            }
        }
        assert!(Instant::now() < deadline, "test actor did not reach the barrier");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn launch(dir: &Path, role: &str) -> (Started, Job) {
    let launch = Launch::real(fake(dir, role));
    let started = (launch.start)().unwrap();
    let job = (launch.enclose)(started.child.as_ref()).unwrap();
    (started, job)
}

#[tokio::test]
async fn fake_actor() {
    let dir = Path::new(".");
    match std::env::var(ROLE).as_deref() {
        Ok("owner") => {
            // The outer test has already put this actor inside the cleanup job.
            wait_for(&dir.join("launch"));
            let _conversation = launch(dir, "child");
            std::fs::write("create_leaf", b"go\n").unwrap();
            std::thread::sleep(Duration::from_secs(30));
        }
        Ok("child") => {
            wait_for(&dir.join("create_leaf"));
            let leaf = fake(dir, "ready_leaf").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
            std::fs::write("pair", format!("{} {}\n", std::process::id(), leaf.id().unwrap())).unwrap();
            std::thread::sleep(Duration::from_secs(30));
        }
        Ok("ready_leaf") => {
            // A valid handle alone can refer to an image still in the loader.
            // Do not let the owner's stdout pipe decide whether this leaf survives.
            std::fs::write("ready", format!("{}\n", std::process::id())).unwrap();
            std::thread::sleep(Duration::from_secs(30));
        }
        Ok("leaf") => std::thread::sleep(Duration::from_secs(30)),
        _ => {}
    }
}

// Only wait on the original process objects, even if Windows later recycles their ids.
fn watch(pid: u32) -> OwnedHandle {
    // SAFETY: the new wait-only handle has one owner.
    unsafe { OwnedHandle::from_raw_handle(OpenProcess(PROCESS_SYNCHRONIZE, false, pid).unwrap().0) }
}

fn ended(handle: &OwnedHandle, millis: u32) -> bool {
    // SAFETY: the owned handle stays live across this wait.
    match unsafe { WaitForSingleObject(HANDLE(handle.as_raw_handle()), millis) } {
        WAIT_OBJECT_0 => true,
        WAIT_TIMEOUT => false,
        other => panic!("process wait failed: {other:?}"),
    }
}

struct Pair {
    child_pid: u32,
    leaf_pid: u32,
    child: OwnedHandle,
    leaf: OwnedHandle,
}

fn pair(dir: &Path) -> Pair {
    let line = wait_for(&dir.join("pair"));
    let (a, b) = line.split_once(' ').unwrap();
    let (child_pid, leaf_pid) = (a.parse().unwrap(), b.parse().unwrap());
    assert_eq!(wait_for(&dir.join("ready")).parse::<u32>().unwrap(), leaf_pid);
    let (child, leaf) = (watch(child_pid), watch(leaf_pid));
    assert!(!ended(&child, 0) && !ended(&leaf, 0));
    Pair { child_pid, leaf_pid, child, leaf }
}

fn early_leaf(dir: &Path) -> (Started, Job, Pair, Job) {
    let launch = Launch::real(fake(dir, "child"));
    let started = (launch.start)().unwrap();
    let cleanup = (launch.enclose)(started.child.as_ref()).unwrap();
    std::fs::write(dir.join("create_leaf"), b"go\n").unwrap();
    let observed = pair(dir);
    assert_eq!(observed.child_pid, started.pid);
    let conversation = (launch.enclose)(started.child.as_ref()).unwrap();
    (started, cleanup, observed, conversation)
}

fn snapshot() -> System {
    let mut system = System::new();
    // No command lines, environments, working directories or user identifiers.
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    system
}

#[tokio::test]
async fn tree_stop_can_reach_an_early_grandchild_while_the_recorded_child_lives() {
    let dir = tempfile::tempdir().unwrap();
    // taskkill /T follows parent ids. Refuse the test if any older unrelated process
    // already referred to one of the two fixture pids as its parent before this run.
    let old = snapshot();
    assert!(!old.processes().is_empty());
    let (started, _cleanup, pair, _conversation) = early_leaf(dir.path());
    assert!(!old
        .processes()
        .values()
        .filter_map(|p| p.parent())
        .any(|parent| [pair.child_pid, pair.leaf_pid].contains(&parent.as_u32())));
    assert_eq!(Os.birth(started.pid), Birth::At(started.birth));
    let outcome = tree_stop::stop_recorded(&Os, started.pid, started.birth, TREE_WAIT);
    assert_eq!(outcome, TreeStop::Stopped);
    assert!(ended(&pair.child, 5_000));
    assert!(ended(&pair.leaf, 5_000));
}

#[tokio::test]
async fn closing_the_job_first_can_leave_an_early_grandchild_out_of_reach() {
    let dir = tempfile::tempdir().unwrap();
    let (started, cleanup, pair, conversation) = early_leaf(dir.path());
    // Force the order that is normally a race. The CLI already started a helper before
    // assignment, and is gone by the time the recorded pid is checked.
    drop(conversation);
    assert!(ended(&pair.child, 5_000));
    let outcome = tree_stop::stop_recorded(&Os, started.pid, started.birth, TREE_WAIT);
    let missed = !ended(&pair.leaf, 100);
    drop(cleanup);
    assert!(ended(&pair.leaf, 5_000), "the fixture's independent job must clean up the leaf");
    assert_eq!(outcome, TreeStop::Gone);
    assert!(missed, "the conversation job cannot acquire an earlier grandchild retroactively");
}

#[tokio::test]
async fn owner_death_kills_the_child_and_a_grandchild_born_after_assignment() {
    let dir = tempfile::tempdir().unwrap();
    let (mut owner, _cleanup) = launch(dir.path(), "owner");
    std::fs::write(dir.path().join("launch"), b"go\n").unwrap();
    let pair = pair(dir.path());
    // Terminate only our own recorded fake owner by handle. No Rust destructors run in it.
    // The outer cleanup job stays open until both assertions have completed.
    owner.child.as_mut().unwrap().kill().await.unwrap();
    assert!(ended(&pair.child, 5_000));
    assert!(ended(&pair.leaf, 5_000));
}

type Builds = HashSet<(u32, u64, u8)>;

fn builds() -> Option<Builds> {
    let system = snapshot();
    if system.processes().is_empty() {
        return None;
    }
    let mut builds = HashSet::new();
    for (pid, process) in system.processes() {
        let name = process.name().to_string_lossy();
        let kind = if name.eq_ignore_ascii_case("rustc.exe") {
            1
        } else if ["link.exe", "rust-lld.exe", "lld-link.exe"].iter().any(|s| name.eq_ignore_ascii_case(s)) {
            2
        } else {
            continue;
        };
        let birth = process.start_time();
        if birth == 0 {
            return None;
        }
        builds.insert((pid.as_u32(), birth, kind));
    }
    Some(builds)
}

// A process with the same id and birth on both sides spans the sample. Shorter builds may
// be missed. Only the kind is reported. No snapshot work is included in the measurement.
fn overlap(before: Option<Builds>, after: Option<Builds>) -> &'static str {
    let (Some(a), Some(b)) = (before, after) else { return "?" };
    match a.intersection(&b).fold(0, |bits, entry| bits | entry.2) {
        1 => "R",
        2 => "L",
        3 => "B",
        _ => "-",
    }
}

// The kernel creation stamp is a second observation. It is not the instant
// the first application instruction was executed. Read it after both timers.
fn creation_us(child: &tokio::process::Child) -> i128 {
    use windows::Win32::{Foundation::FILETIME, System::Threading::GetProcessTimes};
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the test owns the open process and all four result pointers.
    unsafe {
        GetProcessTimes(HANDLE(child.raw_handle().unwrap()), &mut created, &mut exited, &mut kernel, &mut user).unwrap()
    };
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    i128::from(ticks / 10) - 11_644_473_600_000_000
}

#[tokio::test]
#[ignore = "manual Windows measurement, 100 separate fake child launches"]
async fn measure_spawn_to_job_100() {
    let dir = tempfile::tempdir().unwrap();
    let mut samples = Vec::with_capacity(100);
    let mut startup = Vec::with_capacity(100);
    let mut ages = Vec::with_capacity(100);
    let mut load = Vec::with_capacity(100);
    for _ in 0..100 {
        let launch = Launch::real(fake(dir.path(), "leaf"));
        let before = builds();
        let at = Instant::now();
        let mut started = (launch.start)().unwrap();
        let returned = at.elapsed().as_micros();
        let job = (launch.enclose)(started.child.as_ref()).unwrap();
        let elapsed = at.elapsed().as_micros();
        let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as i128;
        ages.push((wall - creation_us(started.child.as_ref().unwrap())).to_string());
        startup.push(returned.to_string());
        let after = builds();
        let handle = watch(started.pid);
        assert!(!ended(&handle, 0));
        drop(job);
        assert!(ended(&handle, 5_000));
        started.child.as_mut().unwrap().wait().await.unwrap();
        samples.push(elapsed.to_string());
        load.push(overlap(before, after));
    }
    println!("\nCLAUDE_JOB_US,{}", samples.join(","));
    println!("CLAUDE_JOB_BUILD,{}", load.join(","));
    println!("CLAUDE_START_US,{}", startup.join(","));
    println!("CLAUDE_CREATED_TO_JOB_US,{}", ages.join(","));
}
