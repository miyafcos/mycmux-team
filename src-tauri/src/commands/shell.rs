#[derive(serde::Serialize)]
pub struct DefaultShellInfo {
    pub command: String,
    pub args: Vec<String>,
}

fn is_bash_like_shell_path(path: &str) -> bool {
    // Split on both separators rather than through `Path`: the value comes from
    // SHELL and can be a Windows path, which a non-Windows `Path` treats as one
    // long file name.
    let leaf = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    matches!(leaf.as_str(), "bash" | "bash.exe" | "sh" | "sh.exe")
}

/// Git's `usr\bin\bash.exe` started directly skips the `bin\bash.exe` wrapper
/// that prepends `mingw64\bin` and `usr\bin` to PATH. Without that prepend,
/// `#!/usr/bin/env bash` shebangs inside the pane resolve through the plain
/// Windows PATH and can land on the WindowsApps WSL stub ("no distributions
/// installed"). SHELL can arrive as the direct path when mycmux is restarted
/// from another tool's environment (2026-07-12: Codex-driven deploy restart
/// exported SHELL=C:\Program Files\Git\usr\bin\bash.exe), so rewrite it to
/// the sibling wrapper when one exists.
#[cfg(any(target_os = "windows", test))]
fn prefer_wrapper_bash(shell: &str) -> String {
    let path = std::path::Path::new(shell);
    let in_usr_bin = path
        .parent()
        .and_then(|bin| {
            let bin_name = bin.file_name()?;
            let usr_name = bin.parent()?.file_name()?;
            Some(bin_name.eq_ignore_ascii_case("bin") && usr_name.eq_ignore_ascii_case("usr"))
        })
        .unwrap_or(false);
    if !in_usr_bin {
        return shell.to_string();
    }
    let wrapper = match (
        path.file_name(),
        path.parent().and_then(|bin| bin.parent()).and_then(|usr| usr.parent()),
    ) {
        (Some(leaf), Some(root)) => root.join("bin").join(leaf),
        _ => return shell.to_string(),
    };
    if wrapper.exists() {
        wrapper.to_string_lossy().into_owned()
    } else {
        shell.to_string()
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::confirm_login_path;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::{mpsc, LazyLock, Mutex, Once, OnceLock};
    use std::time::{Duration, Instant};

    const PANE_WAIT: Duration = Duration::from_secs(8);
    const SHELL_LIMIT: Duration = Duration::from_secs(30);
    const RETRY_AFTER: Duration = Duration::from_secs(60);
    static LOGIN_PATH: LazyLock<LoginPath> = LazyLock::new(LoginPath::default);

    type Notify = Box<dyn FnOnce() + Send>;

    #[derive(Default)]
    struct Probe {
        waiters: Vec<mpsc::Sender<bool>>,
        started_at: Option<Instant>,
        failed_at: Option<Instant>,
        notify: Option<Notify>,
    }

    #[derive(Default)]
    struct LoginPath {
        confirmed: OnceLock<String>,
        probe: Mutex<Probe>,
    }

    impl LoginPath {
        fn cached(&self) -> Option<&str> {
            self.confirmed.get().map(String::as_str)
        }

        fn pane_override(&self, inherited: &str) -> Option<&str> {
            self.cached().filter(|path| *path != inherited)
        }

        // All panes share one deadline. Settings can still use a late answer.
        fn wait_for_pane(&self, notify: Notify, start: impl FnOnce()) {
            let reply = self.request(false, Some(notify), start);
            let started = self.probe.lock().unwrap_or_else(|e| e.into_inner()).started_at;
            if let Some(at) = started {
                let _ = reply.recv_timeout(PANE_WAIT.saturating_sub(at.elapsed()));
            }
        }

        fn request(
            &self,
            retry: bool,
            notify: Option<Notify>,
            start: impl FnOnce(),
        ) -> mpsc::Receiver<bool> {
            let (send, receive) = mpsc::channel();
            let mut probe = self.probe.lock().unwrap_or_else(|e| e.into_inner());
            if self.cached().is_some() {
                drop(probe);
                if let Some(notify) = notify {
                    notify();
                }
                let _ = send.send(true);
            } else if !retry && probe.failed_at.is_some_and(|at| at.elapsed() < RETRY_AFTER) {
                let _ = send.send(false);
            } else {
                probe.failed_at = None;
                if probe.notify.is_none() {
                    probe.notify = notify;
                }
                let first = probe.started_at.is_none();
                if first {
                    probe.started_at = Some(Instant::now());
                }
                probe.waiters.push(send);
                drop(probe);
                if first {
                    start();
                }
            }
            receive
        }

        fn finish(&self, reported: Option<String>) {
            let mut probe = self.probe.lock().unwrap_or_else(|e| e.into_inner());
            let mut notify = None;
            if let Some(path) = reported {
                confirm_login_path(&self.confirmed, &path, || notify = probe.notify.take());
            }
            let ready = self.cached().is_some();
            if !ready {
                probe.failed_at = Some(Instant::now());
                probe.notify = None;
            }
            probe.started_at = None;
            let waiters = std::mem::take(&mut probe.waiters);
            drop(probe);
            for waiter in waiters {
                let _ = waiter.send(ready);
            }
            if let Some(notify) = notify {
                notify();
            }
        }
    }

    fn spawn_shell(mut shell: Command) -> std::io::Result<tokio::process::Child> {
        // Interactive zsh can stop in a background group on the parent's terminal.
        // setsid also creates a private group for timeout cleanup.
        unsafe {
            shell.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        shell
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        tokio::process::Command::from(shell).kill_on_drop(true).spawn()
    }

    async fn read_path(child: &mut tokio::process::Child, limit: Duration) -> Option<String> {
        use tokio::io::AsyncReadExt;
        let mut stdout = child.stdout.take()?;
        let mut output = String::new();
        let result = tokio::time::timeout(limit, async {
            stdout.read_to_string(&mut output).await?;
            child.wait().await
        })
        .await;
        if let Ok(Ok(status)) = result {
            return status.success().then_some(output);
        }
        if let Some(pid) = child.id() {
            // The child is still unreaped, so its private group id cannot be reused.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        None
    }

    async fn resolve_login_shell_path() -> Option<String> {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        if !std::path::Path::new(&shell).exists() {
            return None;
        }
        // Finder inherits launchd's PATH. Interactive mode also loads .zshrc.
        let mut command = Command::new(shell);
        command.args(["-l", "-i", "-c", "printf %s \"$PATH\""]);
        let mut child = spawn_shell(command).ok()?;
        read_path(&mut child, SHELL_LIMIT).await
    }

    fn start_probe() {
        tauri::async_runtime::spawn(async {
            let started = Instant::now();
            let reported = resolve_login_shell_path().await;
            let elapsed = started.elapsed().as_millis();
            LOGIN_PATH.finish(reported);
            let ready = LOGIN_PATH.cached().is_some();
            crate::diag::warn("shell", &format!("login PATH probe: {elapsed} ms, ready={ready}"));
        });
    }

    pub(crate) fn cached_login_shell_path() -> Option<&'static str> {
        LOGIN_PATH.cached()
    }

    pub(crate) fn login_shell_path(app: &tauri::AppHandle) -> Option<&'static str> {
        use tauri::Emitter;
        // Only a pane request should trigger persistence of startup defaults.
        static ANNOUNCED: Once = Once::new();
        let app = app.clone();
        let notify = Box::new(move || {
            ANNOUNCED.call_once(|| {
                let _ = app.emit("agent-service-path-ready", ());
            });
        });
        LOGIN_PATH.wait_for_pane(notify, start_probe);
        LOGIN_PATH.pane_override(&std::env::var("PATH").unwrap_or_default())
    }

    pub(super) fn ensure_path(retry: bool) -> bool {
        LOGIN_PATH
            .request(retry, None, start_probe)
            .recv()
            .unwrap_or(false)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::mpsc::TryRecvError;

        #[test]
        fn viewing_settings_confirms_path_without_initializing_defaults() {
            let path = LoginPath::default();
            let view = path.request(false, None, || {});
            assert_eq!(view.try_recv(), Err(TryRecvError::Empty));
            path.finish(Some("/opt/homebrew/bin:/usr/bin".into()));
            assert_eq!(view.try_recv(), Ok(true));
            assert_eq!(path.cached(), Some("/opt/homebrew/bin:/usr/bin"));

            let (send, signal) = mpsc::channel();
            let pane = path.request(false, Some(Box::new(move || send.send(()).unwrap())), || panic!());
            assert_eq!(pane.try_recv(), Ok(true));
            assert_eq!(signal.try_recv(), Ok(()));
        }

        #[test]
        fn identical_path_is_ready_without_a_pane_override_or_second_shell() {
            let path = LoginPath::default();
            let first = path.request(false, None, || {});
            path.finish(Some("/usr/bin:/bin".into()));
            assert_eq!(first.try_recv(), Ok(true));
            assert_eq!(path.pane_override("/usr/bin:/bin"), None);
            assert_eq!(path.pane_override("/bin"), Some("/usr/bin:/bin"));
            assert_eq!(path.request(true, None, || panic!()).try_recv(), Ok(true));
        }

        #[test]
        fn manual_retry_bypasses_a_recent_failure_but_automatic_requests_do_not() {
            let path = LoginPath::default();
            let first = path.request(false, None, || {});
            path.finish(Some("invalid".into()));
            assert_eq!(first.try_recv(), Ok(false));
            assert_eq!(path.request(false, None, || panic!()).try_recv(), Ok(false));

            let retry = path.request(true, None, || {});
            path.finish(Some("/bin".into()));
            assert_eq!(retry.try_recv(), Ok(true));
        }

        #[tokio::test]
        async fn probe_leads_its_own_session_and_process_group() {
            let mut shell = Command::new("/bin/sleep");
            shell.arg("60");
            let mut child = spawn_shell(shell).unwrap();
            let pid = child.id().unwrap() as libc::pid_t;
            let session = unsafe { libc::getsid(pid) };
            let group = unsafe { libc::getpgid(pid) };
            child.kill().await.unwrap();
            assert_eq!(session, pid);
            assert_eq!(group, pid);
        }

        #[tokio::test]
        async fn interactive_zsh_answers_from_a_terminal_launch() {
            use portable_pty::{native_pty_system, CommandBuilder, PtySize};
            const IN_PTY: &str = "MYCMUX_TEST_ZSH_IN_PTY";
            if std::env::var_os(IN_PTY).is_some() {
                assert_eq!(unsafe { libc::tcgetpgrp(0) }, unsafe { libc::getpgrp() });
                assert_eq!(std::env::var("SHELL").unwrap(), "/bin/zsh");
                let reported = tokio::time::timeout(PANE_WAIT, resolve_login_shell_path())
                    .await
                    .unwrap()
                    .unwrap();
                assert!(super::super::usable_login_path(&reported, "").is_some());
                return;
            }

            // Give the probe's parent a controlling terminal even on headless builders.
            let home = tempfile::tempdir().unwrap();
            std::fs::write(home.path().join(".zshrc"), r#": > "$ZDOTDIR/probed""#).unwrap();
            let pair = native_pty_system().openpty(PtySize::default()).unwrap();
            let mut command = CommandBuilder::new(std::env::current_exe().unwrap());
            command.arg("interactive_zsh_answers_from_a_terminal_launch");
            command.env(IN_PTY, "1");
            command.env("RUST_BACKTRACE", "0");
            command.env("SHELL", "/bin/zsh");
            command.env("HOME", home.path());
            command.env("ZDOTDIR", home.path());
            let mut child = pair.slave.spawn_command(command).unwrap();
            drop(pair.slave);
            assert!(child.wait().unwrap().success());
            assert!(home.path().join("probed").is_file());
        }

        #[test]
        fn a_second_pane_after_ten_seconds_does_not_restart_the_wait() {
            let path = LoginPath::default();
            let view = path.request(false, None, || {});
            let first = path.request(false, Some(Box::new(|| {})), || panic!());
            let started = path.probe.lock().unwrap().started_at.unwrap();
            path.probe.lock().unwrap().started_at = Some(started - Duration::from_secs(10));
            drop(first);

            let before = Instant::now();
            path.wait_for_pane(Box::new(|| {}), || panic!("duplicate shell"));
            assert!(before.elapsed() < Duration::from_secs(1));
            assert_eq!(view.try_recv(), Err(TryRecvError::Empty));
            path.finish(Some("/opt/homebrew/bin".into()));
            assert_eq!(view.try_recv(), Ok(true));
            assert_eq!(path.cached(), Some("/opt/homebrew/bin"));
        }

        #[tokio::test]
        async fn a_slow_shell_is_shared_and_publishes_after_the_pane_deadline() {
            let path = LoginPath::default();
            let (send, signal) = mpsc::channel();
            let view = path.request(false, None, || {});
            let pane = path.request(false, Some(Box::new(move || send.send(()).unwrap())), || panic!());
            let mut shell = Command::new("/bin/sh");
            shell.args(["-c", "/bin/sleep 10; printf /opt/homebrew/bin"]);
            let mut child = spawn_shell(shell).unwrap();
            let result = read_path(&mut child, SHELL_LIMIT);
            tokio::pin!(result);
            assert!(tokio::time::timeout(PANE_WAIT, &mut result).await.is_err());
            drop(pane);
            let retries = [(); 3].map(|_| path.request(true, None, || panic!("duplicate shell")));
            assert_eq!(signal.try_recv(), Err(TryRecvError::Empty));
            path.finish(result.await);
            assert_eq!(signal.try_recv(), Ok(()));
            assert_eq!(view.try_recv(), Ok(true));
            for retry in retries {
                assert_eq!(retry.try_recv(), Ok(true));
            }
            assert_eq!(path.cached(), Some("/opt/homebrew/bin"));
        }

        #[tokio::test]
        async fn a_stuck_shell_is_killed_and_reaped_before_retry() {
            assert_eq!(SHELL_LIMIT, Duration::from_secs(30));
            for _ in 0..3 {
                let mut shell = Command::new("/bin/sh");
                shell.args(["-c", "exec /bin/sleep 60"]);
                let mut child = spawn_shell(shell).unwrap();
                assert!(read_path(&mut child, Duration::from_millis(100)).await.is_none());
                assert!(child.id().is_none());
                assert!(!child.try_wait().unwrap().unwrap().success());
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use macos::{cached_login_shell_path, login_shell_path};

#[tauri::command]
pub async fn ensure_agent_service_path(retry: bool) -> bool {
    #[cfg(target_os = "macos")]
    {
        crate::util::task::run_blocking_value("ensure_agent_service_path", move || {
            macos::ensure_path(retry)
        }).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = retry;
        true
    }
}

// Publish readiness only after a validated PATH is visible to file-only readers,
// including when it matches the inherited PATH and panes need no override.
#[cfg(any(target_os = "macos", test))]
fn confirm_login_path(cache: &std::sync::OnceLock<String>, reported: &str, notify: impl FnOnce()) {
    if let Some(confirmed) = usable_login_path(reported, "") {
        if cache.set(confirmed).is_ok() { notify(); }
    }
}

/// Whether a shell's reported PATH is worth handing to a pane.
///
/// Split out from the shell call so the rules are testable: reject what is not
/// a PATH at all, and reject one that matches what the process already has,
/// since overriding with an identical value only hides where a pane's PATH
/// came from.
#[cfg(any(target_os = "macos", test))]
fn usable_login_path(reported: &str, current: &str) -> Option<String> {
    let path = reported.trim();
    if path.is_empty() || !path.contains('/') {
        return None;
    }
    if path == current {
        return None;
    }
    Some(path.to_string())
}

#[tauri::command(async)]
pub async fn get_default_shell() -> DefaultShellInfo {
    crate::util::task::run_blocking_value("get_default_shell", move || {
        #[cfg(target_os = "windows")]
        {
            let pwsh = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
            // Exercise the no-Git-Bash launcher on a Windows test machine that has Git.
            #[cfg(feature = "e2e")]
            if crate::test_profile::is_active() && std::env::var("MYCMUX_E2E_DEFAULT_SHELL").as_deref() == Ok("powershell") {
                return DefaultShellInfo { command: pwsh.into(), args: vec![] };
            }
            if let Ok(shell) = std::env::var("SHELL") {
                if std::path::Path::new(&shell).exists() && is_bash_like_shell_path(&shell) {
                    let shell = prefer_wrapper_bash(&shell);
                    let args = if shell.to_ascii_lowercase().ends_with("bash.exe") {
                        vec!["-i".to_string()]
                    } else {
                        vec![]
                    };
                    return DefaultShellInfo {
                        command: shell,
                        args,
                    };
                }
            }
            // Git Bash
            let git_bash = "C:\\Program Files\\Git\\bin\\bash.exe";
            if std::path::Path::new(git_bash).exists() {
                return DefaultShellInfo {
                    command: git_bash.to_string(),
                    args: vec!["-i".to_string()],
                };
            }
            // PowerShell
            if std::path::Path::new(pwsh).exists() {
                return DefaultShellInfo {
                    command: pwsh.to_string(),
                    args: vec![],
                };
            }
            // cmd.exe fallback
            DefaultShellInfo {
                command: std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string()),
                args: vec![],
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(shell) = std::env::var("SHELL") {
                if std::path::Path::new(&shell).exists() {
                    return DefaultShellInfo {
                        command: shell,
                        args: vec![],
                    };
                }
            }

            DefaultShellInfo {
                command: "/bin/bash".to_string(),
                args: vec![],
            }
        }
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_path_readiness_is_published_once_after_a_valid_value_is_cached() {
        let cache = std::sync::OnceLock::new();
        let notifications = std::cell::Cell::new(0);
        confirm_login_path(&cache, "invalid", || panic!("invalid PATH must not signal readiness"));
        assert!(cache.get().is_none());
        let path = "/usr/bin:/bin";
        assert_eq!(usable_login_path(path, path), None);
        confirm_login_path(&cache, path, || {
            assert_eq!(cache.get().map(String::as_str), Some(path));
            notifications.set(notifications.get() + 1);
        });
        confirm_login_path(&cache, "/other/bin", || panic!("readiness must not repeat"));
        assert_eq!(notifications.get(), 1);
        assert_eq!(cache.get().map(String::as_str), Some(path));
    }

    #[test]
    fn login_path_is_taken_when_it_differs_from_the_process_path() {
        let launchd = "/usr/bin:/bin:/usr/sbin:/sbin";
        let from_shell = "/Users/x/.local/bin:/opt/homebrew/bin:/usr/bin:/bin\n";

        assert_eq!(
            usable_login_path(from_shell, launchd).as_deref(),
            Some("/Users/x/.local/bin:/opt/homebrew/bin:/usr/bin:/bin"),
        );
    }

    #[test]
    fn login_path_is_ignored_when_it_adds_nothing_or_is_not_a_path() {
        let launchd = "/usr/bin:/bin:/usr/sbin:/sbin";

        assert_eq!(usable_login_path(launchd, launchd), None);
        assert_eq!(usable_login_path("  ", launchd), None);
        // A shell that printed an error or a bare word instead of a PATH.
        assert_eq!(usable_login_path("command not found", launchd), None);
    }

    #[test]
    fn default_shell_detection_accepts_only_bash_like_shell_env() {
        assert!(is_bash_like_shell_path(
            r"C:\Program Files\Git\bin\bash.exe"
        ));
        assert!(is_bash_like_shell_path("/bin/sh"));
        assert!(!is_bash_like_shell_path(
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        ));
    }

    #[test]
    fn prefer_wrapper_bash_rewrites_git_usr_bin_to_wrapper() {
        let tmp = std::env::temp_dir().join(format!("mycmux-shell-test-{}", std::process::id()));
        let usr_bin = tmp.join("usr").join("bin");
        let bin = tmp.join("bin");
        std::fs::create_dir_all(&usr_bin).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        let direct = usr_bin.join("bash.exe");
        let wrapper = bin.join("bash.exe");
        std::fs::write(&direct, b"").unwrap();
        std::fs::write(&wrapper, b"").unwrap();

        let rewritten = prefer_wrapper_bash(direct.to_str().unwrap());
        assert_eq!(rewritten, wrapper.to_string_lossy());

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn prefer_wrapper_bash_leaves_non_usr_bin_paths_alone() {
        assert_eq!(
            prefer_wrapper_bash(r"C:\Program Files\Git\bin\bash.exe"),
            r"C:\Program Files\Git\bin\bash.exe"
        );
        assert_eq!(prefer_wrapper_bash("/bin/sh"), "/bin/sh");
    }
}
