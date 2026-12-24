//! Shared by the helper processes mycmux starts: the flag that keeps their console hidden, and the
//! ways to stop one with the processes it started (`kill_tree`, `signal_group`, `KillOnCloseJob`).

/// Windows `CREATE_NO_WINDOW` creation flag.
///
/// Without it every short-lived console helper (git, crsm, taskkill, the
/// tailscale probe, the tab-sweep judge) flashes a console window on top of
/// the app. Pass it via `std::os::windows::process::CommandExt::creation_flags`.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Stop a process and the processes it started. Blocking (up to about 2 s on Windows): call it
/// from a blocking thread in async code.
///
/// Windows: `taskkill /T /F` follows the parent links, so the process must still be running (a
/// `Child` that has not been waited for keeps its pid). Unix: the whole process group is killed,
/// so the process must have been started as the leader of its own group (`process_group(0)`).
/// Moved here from `ai::presend` for the account question (C3g review R2-6).
pub fn kill_tree(pid: u32) {
    // 0 and 1 would name the caller's own group and every process (`kill(0)`, `kill(-1)`).
    if pid <= 1 {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::time::{Duration, Instant};
        let killer = std::process::Command::new("taskkill.exe")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(mut killer) = killer {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match killer.try_wait() {
                    Ok(Some(_)) | Err(_) => break,
                    Ok(None) if Instant::now() >= deadline => {
                        let _ = killer.kill();
                        let _ = killer.wait();
                        break;
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        }
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

/// A Windows job that ends every process in it when it is closed: when it is dropped, and when
/// mycmux itself ends, however it ends (C3g review R3-3; the form of `cli_accounts`' setup job).
/// A process put in it takes what it starts afterwards into it too.
#[cfg(windows)]
pub struct KillOnCloseJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl KillOnCloseJob {
    pub fn new() -> windows::core::Result<Self> {
        use std::os::windows::io::FromRawHandle;
        use windows::core::PCWSTR;
        use windows::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let handle = unsafe { CreateJobObjectW(None, PCWSTR::null())? };
        let job = Self(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle.0) });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(
                job.raw(), JobObjectExtendedLimitInformation, std::ptr::from_ref(&limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )?;
        }
        Ok(job)
    }

    /// Put a started process in the job.
    pub fn assign(&self, process: std::os::windows::io::RawHandle) -> windows::core::Result<()> {
        unsafe {
            windows::Win32::System::JobObjects::AssignProcessToJobObject(
                self.raw(), windows::Win32::Foundation::HANDLE(process),
            )
        }
    }

    fn raw(&self) -> windows::Win32::Foundation::HANDLE {
        use std::os::windows::io::AsRawHandle;
        windows::Win32::Foundation::HANDLE(self.0.as_raw_handle())
    }
}

/// Send `signal` to the process group led by `pid` (Unix). Like `kill_tree`, 0 and 1 are refused, and
/// so is a pid that is not a positive `pid_t` (C3g review SA2-02).
#[cfg(unix)]
pub fn signal_group(pid: u32, signal: i32) {
    let Some(id) = signal_id(pid) else { return; };
    // SAFETY: a plain signal to a checked group id.
    unsafe {
        libc::kill(-id, signal);
    }
}

/// `pid` as a `pid_t` a signal may name: positive and above 1 (0 and 1 name the caller's own group and
/// every process, and a value past `i32::MAX` would wrap). C3g review SA2-02.
#[cfg(unix)]
pub fn signal_id(pid: u32) -> Option<i32> {
    i32::try_from(pid).ok().filter(|id| *id > 1)
}
