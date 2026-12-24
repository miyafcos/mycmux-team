//! Checks for Claude's first response and its working directory.
use super::{claude_wire::{read_frame, read_line}, AgentKind};
use serde_json::Value;
use std::{path::Path, time::Duration};
use tokio::{
    io::AsyncBufRead,
    time::{timeout_at, Instant},
};

const IDLE: Duration = Duration::from_secs(90);
const LIMIT: Duration = Duration::from_secs(5 * 60);
const TIMEOUT: &str = "trial_claude_initialize_timeout";
/// How much a launcher may say before the first reply.
const NOTE_LINES: usize = 64;
const NOTE_BYTES: usize = 64 * 1024;

struct StartupWindow {
    deadline: Instant,
    limit: Instant,
}

impl StartupWindow {
    fn new(start: Instant) -> Self {
        Self { deadline: start + IDLE, limit: start + LIMIT }
    }

    // Return true for notifications that can precede the reply.
    fn observe(&mut self, frame: &Value, now: Instant) -> Result<bool, &'static str> {
        // A ready read can win over an expired timer in a steady stream of hooks.
        if now >= self.deadline {
            return Err(TIMEOUT);
        }
        if frame["type"] != "system" {
            return Ok(false);
        }
        match frame["subtype"].as_str() {
            Some("hook_started" | "hook_progress" | "hook_response") => {
                self.deadline = self.limit.min(now + IDLE);
                Ok(true)
            }
            Some("status") => Ok(true),
            _ => Ok(false),
        }
    }
}

/// claude-codex may start through its PowerShell script, whose warnings go to the same output as the
/// replies, in the PC's own encoding. Until the first reply only, a line that is not an object is one of them.
async fn frame_after_notes<R: AsyncBufRead + Unpin>(input: &mut R) -> Result<Value, &'static str> {
    let (mut lines, mut bytes) = (0, 0);
    loop {
        let line = read_line(input).await?;
        if line.trim_ascii_start().first() == Some(&b'{') {
            return serde_json::from_slice(&line).map_err(|_| "trial_claude_invalid_frame");
        }
        lines += 1;
        bytes += line.len();
        if lines > NOTE_LINES || bytes > NOTE_BYTES {
            return Err("trial_claude_invalid_frame");
        }
    }
}

pub(super) async fn initial_response<R: AsyncBufRead + Unpin>(
    input: &mut R, agent: AgentKind,
) -> Result<Value, &'static str> {
    let mut wait = StartupWindow::new(Instant::now());
    loop {
        let next = async {
            if agent == AgentKind::ClaudeCodex { frame_after_notes(input).await } else { read_frame(input).await }
        };
        let frame = timeout_at(wait.deadline, next).await.map_err(|_| TIMEOUT)??;
        if !wait.observe(&frame, Instant::now())? {
            return Ok(frame);
        }
    }
}

pub(super) fn check_mode(data: &Value, expected: &str) -> Result<(), &'static str> {
    match data.get("current_permission_mode") {
        None if data.is_object() => Err("trial_claude_update_required"),
        Some(mode) if mode == expected => Ok(()),
        _ => Err("trial_claude_permission_mode"),
    }
}

pub(super) fn same_cwd(expected: &Path, reported: &Path) -> bool {
    // Virtual drives can have a valid working folder but no canonical path.
    expected.is_absolute()
        && reported.is_absolute()
        && (same_spelling(expected, reported) || same_directory(expected, reported))
}

#[cfg(not(windows))]
fn same_spelling(left: &Path, right: &Path) -> bool {
    left == right
}

#[cfg(not(windows))]
fn same_directory(left: &Path, right: &Path) -> bool {
    matches!((dunce::canonicalize(left), dunce::canonicalize(right)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(windows)]
fn same_spelling(left: &Path, right: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn CompareStringOrdinal(a: *const u16, na: i32, b: *const u16, nb: i32, ignore_case: i32) -> i32;
    }

    fn normalized(path: &Path) -> Vec<u16> {
        let mut units: Vec<_> =
            path.as_os_str().encode_wide().map(|c| if c == b'/' as u16 { b'\\' as u16 } else { c }).collect();
        while units.last() == Some(&(b'\\' as u16)) {
            units.pop();
        }
        units
    }

    let a = normalized(left);
    let b = normalized(right);
    let Ok(len) = i32::try_from(a.len()) else { return false };
    // Ordinal Windows case comparison avoids locale rules and lossy UTF-8 conversion.
    a.len() == b.len() && unsafe { CompareStringOrdinal(a.as_ptr(), len, b.as_ptr(), len, 1) == 2 }
}

#[cfg(windows)]
fn same_directory(left: &Path, right: &Path) -> bool {
    use crate::util::windows_file_information::{FileInformation, GetFileInformationByHandle};
    use std::{
        fs::File,
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    };

    fn open(path: &Path) -> std::io::Result<File> {
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        File::options().access_mode(0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)
    }

    fn identity(file: &File) -> Option<(u32, u32, u32)> {
        let mut info = FileInformation::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0
            || info.volume == 0
            || (info.index_high == 0 && info.index_low == 0)
            || !file.metadata().ok()?.is_dir()
        {
            return None;
        }
        Some((info.volume, info.index_high, info.index_low))
    }

    // Follow junctions and SUBST mappings. Hold both handles to prevent file ID reuse.
    let (Ok(a), Ok(b)) = (open(left), open(right)) else { return false };
    matches!((identity(&a), identity(&b)), (Some(x), Some(y)) if x == y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_mode_is_distinct_from_an_explicit_mismatch() {
        assert_eq!(check_mode(&json!({"models":[]}), "default"), Err("trial_claude_update_required"));
        for mode in [json!("plan"), Value::Null, json!(false)] {
            assert_eq!(
                check_mode(&json!({"current_permission_mode":mode}), "default"),
                Err("trial_claude_permission_mode")
            );
        }
        assert_eq!(check_mode(&json!({"current_permission_mode":"default"}), "default"), Ok(()));
    }

    #[test]
    fn initialize_allows_ninety_seconds_and_status_does_not_extend_it() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut wait = StartupWindow::new(start);
        let status = json!({"type":"system","subtype":"status"});
        assert_eq!(wait.observe(&status, at(89)), Ok(true));
        assert_eq!(wait.deadline, at(90));
        let response = json!({"type":"control_response"});
        assert_eq!(wait.observe(&response, at(89)), Ok(false));
        assert_eq!(wait.observe(&response, at(90)), Err("trial_claude_initialize_timeout"));
    }

    #[test]
    fn hook_notifications_extend_the_idle_wait_but_never_past_five_minutes() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut wait = StartupWindow::new(start);
        for (seconds, kind, end) in [
            (80, "hook_started", 170),
            (160, "hook_progress", 250),
            (240, "hook_response", 300),
            (299, "hook_started", 300),
        ] {
            let frame = json!({"type":"system","subtype":kind});
            assert_eq!(wait.observe(&frame, at(seconds)), Ok(true));
            assert_eq!(wait.deadline, at(end));
        }
        let late = json!({"type":"system","subtype":"hook_progress"});
        assert_eq!(wait.observe(&late, at(300)), Err("trial_claude_initialize_timeout"));
    }

    #[tokio::test]
    async fn initialize_stops_on_the_first_response_and_propagates_framing_errors() {
        let input = concat!(
            "{\"type\":\"system\",\"subtype\":\"hook_started\"}\n",
            "{\"type\":\"system\",\"subtype\":\"status\"}\n",
            "{\"type\":\"control_response\",\"subtype\":\"hook_progress\"}\n",
            "bad json\n",
        );
        let mut bytes = input.as_bytes();
        assert_eq!(initial_response(&mut bytes, AgentKind::Claude).await.unwrap()["type"], "control_response");
        assert_eq!(initial_response(&mut bytes, AgentKind::Claude).await, Err("trial_claude_invalid_frame"));
        assert_eq!(initial_response(&mut bytes, AgentKind::Claude).await, Err("trial_claude_disconnected"));
    }

    #[tokio::test]
    async fn only_claude_codex_may_say_something_else_before_its_first_reply() {
        // The script's warning as PowerShell 5.1 writes it on a Japanese PC: code page 932, not UTF-8.
        let mut warned = b"\x8cx\x8d\x90: CLAUDE.md is an independent stale copy.\r\n\r\n".to_vec();
        warned.extend_from_slice(b"{\"type\":\"system\",\"subtype\":\"status\"}\nWARNING: again\r\n{\"type\":\"control_response\"}\nlater\n");
        let mut bytes = warned.as_slice();
        assert_eq!(initial_response(&mut bytes, AgentKind::ClaudeCodex).await.unwrap()["type"], "control_response");
        // After the reply every line is read as a frame again.
        assert_eq!(read_frame(&mut bytes).await, Err("trial_claude_invalid_frame"));
        assert_eq!(initial_response(&mut warned.as_slice(), AgentKind::Claude).await, Err("trial_claude_invalid_frame"));
        // A broken object is not a note, and neither is an endless one.
        assert_eq!(initial_response(&mut b"{broken\n".as_slice(), AgentKind::ClaudeCodex).await, Err("trial_claude_invalid_frame"));
        for endless in [b"note\n".repeat(NOTE_LINES + 1), [vec![b'x'; NOTE_BYTES], b"\n".to_vec()].concat()] {
            assert_eq!(initial_response(&mut endless.as_slice(), AgentKind::ClaudeCodex).await, Err("trial_claude_invalid_frame"));
        }
    }

    #[test]
    fn same_cwd_requires_absolute_paths_and_rejects_unrelated_folders() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        assert!(!same_cwd(Path::new("inner"), Path::new("inner")));
        assert!(!same_cwd(dir.path(), &inner));
        assert!(!same_cwd(&dir.path().join("not-here"), &dir.path().join("also-missing")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_preserves_case_and_resolves_links_when_the_spelling_differs() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        let link = dir.path().join("link");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(same_cwd(&link, &real));
        assert!(!same_cwd(&dir.path().join("Missing"), &dir.path().join("missing")));
    }

    #[cfg(windows)]
    mod windows {
        use super::*;
        use std::{
            ffi::OsStr,
            os::windows::{ffi::OsStrExt, process::CommandExt},
            path::PathBuf,
            process::Command,
        };

        #[test]
        fn virtual_drive_spelling_does_not_require_a_resolvable_path() {
            assert!(same_spelling(Path::new(r"X:\Work\Folder"), Path::new("x:/work/folder/")));
            assert!(same_spelling(Path::new(r"G:\One\Two"), Path::new("g:/one/two")));
            assert!(same_spelling(Path::new("X:/\u{00c4}"), Path::new("x:/\u{00e4}")));
            assert!(!same_spelling(Path::new(r"X:\Work"), Path::new(r"G:\Work")));
            let dir = tempfile::tempdir().unwrap();
            let missing = dir.path().join("NotCreated");
            let other = missing.to_str().unwrap().replace('\\', "/").to_ascii_lowercase();
            assert!(same_cwd(&missing, Path::new(&other)));
        }

        fn system_command(name: &str) -> Command {
            let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
            let mut cmd = Command::new(system.join(name));
            cmd.creation_flags(crate::util::process::CREATE_NO_WINDOW);
            cmd
        }

        #[test]
        fn junction_and_its_destination_match() {
            let dir = tempfile::tempdir().unwrap();
            let real = dir.path().join("real");
            std::fs::create_dir(&real).unwrap();
            assert!(system_command("cmd.exe")
                .current_dir(dir.path())
                .args(["/D", "/C", "mklink", "/J", "alias", "real"])
                .output()
                .unwrap()
                .status
                .success());
            let alias = dir.path().join("alias");
            assert!(same_cwd(&real, &alias));
            assert!(same_cwd(&alias, &real));
            assert!(!same_cwd(&alias, dir.path()));
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn QueryDosDeviceW(name: *const u16, target: *mut u16, len: u32) -> u32;
            fn DefineDosDeviceW(flags: u32, name: *const u16, target: *const u16) -> i32;
        }

        fn wide(value: &OsStr) -> Vec<u16> {
            value.encode_wide().chain(Some(0)).collect()
        }

        fn unused(drive: &[u16]) -> bool {
            // Only ERROR_FILE_NOT_FOUND permits a test mapping.
            let mut target = [0u16; 256];
            let count = unsafe { QueryDosDeviceW(drive.as_ptr(), target.as_mut_ptr(), target.len() as u32) };
            count == 0 && std::io::Error::last_os_error().raw_os_error() == Some(2)
        }

        struct Subst {
            drive: Vec<u16>,
            target: Vec<u16>,
        }

        impl Drop for Subst {
            fn drop(&mut self) {
                // Only our private target may be removed, even if the drive was reassigned.
                const REMOVE: u32 = 0x2;
                const EXACT_MATCH: u32 = 0x4;
                let ok = unsafe { DefineDosDeviceW(REMOVE | EXACT_MATCH, self.drive.as_ptr(), self.target.as_ptr()) };
                if ok == 0 && !std::thread::panicking() {
                    panic!("failed to release test drive: {}", std::io::Error::last_os_error());
                }
            }
        }

        #[test]
        fn subst_and_its_destination_match() {
            let dir = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(dir.path()).unwrap();
            let real = root.join("real");
            std::fs::create_dir(&real).unwrap();
            let name = "ZYWVUTSRQPONMLKJIHFE"
                .chars()
                .map(|letter| format!("{letter}:"))
                .find(|name| unused(&wide(OsStr::new(name))))
                .expect("no unused test drive letter");
            let drive = wide(OsStr::new(&name));
            let target = wide(root.as_os_str());
            assert!(system_command("subst.exe").arg(&name).arg(&root).output().unwrap().status.success());
            let mapping = Subst { drive, target };
            let alias = PathBuf::from(format!(r"{name}\real"));
            assert!(same_cwd(&real, &alias));
            assert!(same_cwd(&alias, &real));
            assert!(!same_cwd(&alias, &root));
            drop(mapping);
            assert!(unused(&wide(OsStr::new(&name))));
        }
    }
}
