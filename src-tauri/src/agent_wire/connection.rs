use super::{child_command, store, trial};
#[cfg(not(test))]
use crate::cli_accounts::CliProvider;
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) fn dedicated_home(directory: &Path) -> Result<PathBuf, &'static str> {
    let home = directory.join("codex-home");
    store::directory(directory).map_err(|_| "trial_home_unverified")?;
    store::directory(&home).map_err(|_| "trial_home_unverified")?;
    let home = dunce::canonicalize(home).map_err(|_| "trial_home_unverified")?;
    let global = super::default_account::terminal_home(directory)?;
    let mut roots = vec![global];
    #[cfg(not(test))]
    roots.extend(crate::agent_home_roots::all(CliProvider::Codex).into_iter().flat_map(|root| {
        let parent = root.path.parent().map(Path::to_path_buf);
        std::iter::once(root.path).chain(parent)
    }));
    for key in ["CODEX_HOME", "CODEX_SQLITE_HOME"] {
        if let Some(value) = std::env::var_os(key).filter(|value| !value.is_empty()) {
            roots.push(PathBuf::from(value));
        }
    }
    for old in roots {
        let old = resolve_boundary(&old).ok_or("trial_home_unverified")?;
        if contains(&old, &home) || contains(&home, &old) {
            return Err("trial_home_conflicts_with_terminal");
        }
    }
    Ok(home)
}

fn contains(parent: &Path, child: &Path) -> bool {
    #[cfg(windows)]
    {
        let mut child = child.components();
        parent.components().all(|part| {
            child.next().is_some_and(|other| {
                let left = part.as_os_str().to_string_lossy();
                let right = other.as_os_str().to_string_lossy();
                left.to_lowercase() == right.to_lowercase()
            })
        })
    }
    #[cfg(not(windows))]
    { child.starts_with(parent) }
}

fn resolve_boundary(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() { return None; }
    match std::fs::symlink_metadata(path) {
        Ok(_) => dunce::canonicalize(path).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Some(resolve_boundary(path.parent()?)?.join(path.file_name()?))
        }
        _ => None,
    }
}

/// The search path a child of the conversation view runs with: the pseudo terminal's on Windows, this
/// process's elsewhere. Gemini's and Grok's children use it too (`acp_child`).
pub(super) fn path() -> Option<OsString> {
    #[cfg(windows)]
    { portable_pty::CommandBuilder::new("codex").get_env("PATH").map(OsString::from) }
    #[cfg(not(windows))]
    { std::env::var_os("PATH") }
}

/// A file that is the program itself (an `.exe` on Windows, an executable binary elsewhere), not a
/// script or a wrapper. Gemini's and Grok's images pass the same check (`acp_child`).
pub(super) fn native_image(candidate: &Path) -> Option<PathBuf> {
    let path = dunce::canonicalize(candidate).ok()?;
    let mut file = trial::open_record(&path).ok()?;
    let mut header = [0; 4];
    file.read_exact(&mut header).ok()?;
    #[cfg(windows)]
    let executable = &header[..2] == b"MZ"
        && path.extension().is_some_and(|suffix| suffix.eq_ignore_ascii_case("exe"));
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        let magic = u32::from_be_bytes(header);
        file.metadata().ok()?.permissions().mode() & 0o111 != 0
            && matches!(magic, 0xfeedface | 0xcefaedfe | 0xfeedfacf | 0xcffaedfe
                | 0xcafebabe | 0xcafebabf | 0xbebafeca | 0x7f454c46)
    };
    executable.then_some(path)
}

fn find_codex(search: &OsString) -> Option<PathBuf> {
    for dir in std::env::split_paths(search).filter(|dir| dir.is_absolute()) {
        #[cfg(windows)]
        {
            let (arch, triple) = if cfg!(target_arch = "aarch64") {
                ("arm64", "aarch64-pc-windows-msvc")
            } else {
                ("x64", "x86_64-pc-windows-msvc")
            };
            let suffix = Path::new("vendor").join(triple).join("bin/codex.exe");
            let package = format!("codex-win32-{arch}");
            for candidate in [
                dir.join("node_modules/@openai/codex/node_modules/@openai").join(&package).join(&suffix),
                dir.join("node_modules/@openai").join(&package).join(&suffix),
                dir.join("node_modules/@openai/codex").join(&suffix),
                dir.join("codex.exe"),
            ] {
                if let Some(image) = native_image(&candidate) { return Some(image); }
            }
        }
        #[cfg(not(windows))]
        if let Some(image) = native_image(&dir.join("codex")) { return Some(image); }
    }
    None
}

/// What the shared app-server is started with. By default Codex keeps a thread loaded 30–60 s after
/// `thread/unsubscribe`, and a close waits until the thread is unloaded (`unload_close_targets`), so
/// the last window's X took about a minute. With no grace the thread unloads at once (C3 R0 design
/// §2.2 no. 3, the test machine 12/5: 60.9 s from agreeing to exit with the default grace; 4.9 s with
/// this argument and no such line in the home's `config.toml`. The rollout was the same, and a later
/// `thread/resume` brought the turn back). Only a close unsubscribes. T3 Code starts Codex the same
/// way. Codex 0.172.0 logs a setting it does not know and starts as before. A later Codex that refused
/// the value would not start, and nothing starts it again without it (review Q-11, kept as known).
pub(super) const APP_SERVER_ARGS: [&str; 5] = ["-c", "thread_unload_delay_secs=0", "app-server", "--listen", "stdio://"];

/// Where Codex was found, and the search path it runs with.
struct Located {
    image: PathBuf,
    search: OsString,
}

fn locate() -> Result<Located, &'static str> {
    let search = path().ok_or("trial_cli_path_unavailable")?;
    let image = find_codex(&search).ok_or("trial_cli_not_found")?;
    Ok(Located { image, search })
}

pub(super) fn command(cwd: &Path) -> Result<tokio::process::Command, &'static str> {
    app_server_command(locate()?, cwd)
}

fn app_server_command(codex: Located, cwd: &Path) -> Result<tokio::process::Command, &'static str> {
    codex_command(codex, cwd, &APP_SERVER_ARGS)
}

// The shared builder also removes inherited account-home and terminal hook variables.
fn codex_command(codex: Located, cwd: &Path, args: &[&str]) -> Result<tokio::process::Command, &'static str> {
    child_command::command(child_command::Child {
        agent: super::slots::AgentKind::Codex, image: &codex.image, args, cwd, search: Some(codex.search), added: &[],
        group_leader: false, codex_home: None,
    })
}

pub(super) fn birth(pid: u32) -> Option<u64> {
    let mut system = sysinfo::System::new();
    let pid = sysinfo::Pid::from_u32(pid);
    system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
    system.process(pid).map(sysinfo::Process::start_time).filter(|value| *value != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn reading_legacy_history_never_creates_or_replaces_the_dedicated_home() {
        let runtime = tempfile::tempdir().unwrap();
        let directory = runtime.path().join("v1");
        std::fs::create_dir(&directory).unwrap();
        assert_eq!(dedicated_home(&directory), Err("trial_home_unverified"), "nothing makes it before the first start");
        assert!(!directory.join("codex-home").exists());
        std::fs::create_dir(directory.join("codex-home")).unwrap();
        let home = dedicated_home(&directory).unwrap();
        assert_eq!(home, dunce::canonicalize(directory.join("codex-home")).unwrap());
        std::fs::write(home.join("config.toml"), "# kept
").unwrap();
        assert_eq!(dedicated_home(&directory), Ok(home.clone()), "an existing home is reused as it is");
        assert_eq!(std::fs::read_to_string(home.join("config.toml")).unwrap(), "# kept
");
        let other = runtime.path().join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("codex-home"), "not a directory").unwrap();
        assert_eq!(dedicated_home(&other), Err("trial_home_unverified"));
        assert_eq!(dedicated_home(&runtime.path().join("missing")), Err("trial_home_unverified"));
        #[cfg(unix)]
        {
            let linked = runtime.path().join("linked");
            std::fs::create_dir(&linked).unwrap();
            std::os::unix::fs::symlink(&home, linked.join("codex-home")).unwrap();
            assert_eq!(dedicated_home(&linked), Err("trial_home_unverified"), "a link is not followed");
        }
    }

    #[test]
    fn c3_the_shared_app_server_unloads_a_closed_conversation_at_once() {
        // The override is a global option, so it comes before the subcommand (C3 R0 design §2.2 no. 3).
        assert_eq!(APP_SERVER_ARGS, ["-c", "thread_unload_delay_secs=0", "app-server", "--listen", "stdio://"]);
    }

    fn arguments(command: &tokio::process::Command) -> Vec<String> {
        command.as_std().get_args().map(|value| value.to_string_lossy().into_owned()).collect()
    }

    fn sample_codex() -> Located {
        Located { image: PathBuf::from("codex"), search: OsString::from("") }
    }

    #[test]
    fn samehome3_app_server_removes_codex_home_even_if_the_parent_set_it() {
        let folder = tempfile::tempdir().unwrap();
        let command = app_server_command(sample_codex(), folder.path()).unwrap();
        for key in ["CODEX_HOME", "CODEX_SQLITE_HOME"] {
            let entry = command.as_std().get_envs().find(|(name, _)| name.eq_ignore_ascii_case(key));
            assert!(matches!(entry, Some((_, None))), "{key} must be explicitly removed");
        }
        assert_eq!(arguments(&command), ["-c", "thread_unload_delay_secs=0", "app-server", "--listen", "stdio://"]);
    }

    #[test]
    fn c3_the_shared_app_server_starts_with_its_arguments_in_the_conversation_folder() {
        // Review Q-12: the constant alone did not show that the start uses it.
        let folder = tempfile::tempdir().unwrap();
        let command = app_server_command(sample_codex(), folder.path()).unwrap();
        assert_eq!(arguments(&command), APP_SERVER_ARGS);
        assert_eq!(command.as_std().get_current_dir(), Some(folder.path()));
        let codex_home = command.as_std().get_envs().find(|(name, _)| name.eq_ignore_ascii_case("CODEX_HOME")).and_then(|(_, value)| value);
        assert_eq!(codex_home, None);
    }

    #[test]
    fn child_excludes_terminal_selectors_credentials_and_variable_case_aliases() {
        for name in ["mYcMuX_Example", "__cmux_example", "CoDeX_SQLite_HOME",
            "claudecode", "claude_code_other", "openai_auth_token", "other_api_key", "other_TOKEN"] {
            assert!(child_command::private_environment(OsStr::new(name)), "{name}");
        }
        for name in ["HOME", "PATH", "HTTP_PROXY", "TERM"] {
            assert!(!child_command::private_environment(OsStr::new(name)), "{name}");
        }
        // The rule reaches Codex's child: no name it covers is passed on, whatever this process inherited.
        let folder = tempfile::tempdir().unwrap();
        let command = codex_command(sample_codex(), folder.path(), &APP_SERVER_ARGS).unwrap();
        for (name, _) in std::env::vars_os().filter(|(name, _)| child_command::private_environment(name)) {
            let entry = command.as_std().get_envs().find(|(key, _)| key.eq_ignore_ascii_case(&name));
            assert!(matches!(entry, Some((_, None))), "{} must be removed", name.to_string_lossy());
        }
    }

    #[test]
    fn codex_uses_the_terminal_environment_exclusions_and_preserves_the_shared_builder() {
        let folder = tempfile::tempdir().unwrap();
        let search = OsString::from("sample-search");
        let codex = Located { image: PathBuf::from("codex"), search: search.clone() };
        let built = codex_command(codex, folder.path(), &APP_SERVER_ARGS).unwrap();
        let mut before = std::process::Command::new("codex");
        before.current_dir(folder.path()).args(APP_SERVER_ARGS).env("PATH", &search);
        for name in std::env::vars_os().map(|(key, _)| key) {
            if child_command::private_environment(&name) { before.env_remove(name); }
        }
        super::super::child_env::prepare(&mut before, std::env::vars_os().map(|(key, _)| key), false, None).unwrap();
        let envs = |command: &std::process::Command| command.get_envs()
            .map(|(name, value)| (name.to_os_string(), value.map(OsStr::to_os_string))).collect::<Vec<_>>();
        let built = built.as_std();
        assert_eq!(built.get_program(), before.get_program());
        assert_eq!(built.get_args().collect::<Vec<_>>(), before.get_args().collect::<Vec<_>>());
        assert_eq!(built.get_current_dir(), before.get_current_dir());
        assert_eq!(envs(built), envs(&before));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn c3g_codex_s_child_stays_in_mycmux_s_process_group() {
        let folder = tempfile::tempdir().unwrap();
        let codex = Located { image: PathBuf::from("/bin/sh"), search: std::env::var_os("PATH").unwrap_or_default() };
        let mut child = codex_command(codex, folder.path(), &["-c", "sleep 30"]).unwrap()
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let group = unsafe { libc::getpgid(child.id().unwrap() as libc::pid_t) };
        child.kill().await.unwrap();
        assert_eq!(group, unsafe { libc::getpgid(0) });
    }
}


pub(super) fn os_boot() -> Option<uuid::Uuid> {
    #[cfg(target_os = "macos")]
    {
        let mut buffer = [0u8; 64];
        let mut len = buffer.len();
        let key = b"kern.bootsessionuuid\0";
        // This read names a fixed sysctl and the buffer/length remain valid.
        let result = unsafe {
            libc::sysctlbyname(key.as_ptr().cast(), buffer.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0)
        };
        if result != 0 || !(2..=buffer.len()).contains(&len) || buffer[len - 1] != 0 { return None; }
        uuid::Uuid::parse_str(std::str::from_utf8(&buffer[..len-1]).ok()?).ok()
    }
    #[cfg(windows)]
    {
        // Windows has no boot session identifier. The boot instant is the
        // clock minus the uptime, so it is compared with a margin (`rebooted`).
        let boot = sysinfo::System::boot_time();
        (boot != 0).then(|| uuid::Uuid::from_u64_pair(WINDOWS_BOOT_TAG, boot))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    { None }
}

/// Marks a boot identity made from the Windows boot instant (seconds).
const WINDOWS_BOOT_TAG: u64 = 0x6d79_636d_7578_b007;
/// Clock corrections move the computed boot instant; a smaller difference is
/// treated as the same boot (the record keeps its hold).
const WINDOWS_BOOT_MARGIN_SECONDS: u64 = 300;

/// The OS was started again since `before` was recorded, so every process of
/// the earlier boot has ended.
pub(super) fn rebooted(before: uuid::Uuid, after: uuid::Uuid) -> bool {
    match (before.as_u64_pair(), after.as_u64_pair()) {
        ((WINDOWS_BOOT_TAG, earlier), (WINDOWS_BOOT_TAG, later)) => earlier.abs_diff(later) > WINDOWS_BOOT_MARGIN_SECONDS,
        _ => before != after,
    }
}

#[cfg(test)]
mod boot_tests {
    use super::*;

    #[test]
    fn c2i_windows_boot_identity_needs_a_clear_difference_to_count_as_a_new_boot() {
        let at = |seconds| uuid::Uuid::from_u64_pair(WINDOWS_BOOT_TAG, seconds);
        assert!(!rebooted(at(1_800_000_000), at(1_800_000_000)));
        assert!(!rebooted(at(1_800_000_000), at(1_800_000_120)), "a clock correction is the same boot");
        assert!(rebooted(at(1_800_000_000), at(1_800_003_600)));
        let session = uuid::Uuid::new_v4();
        assert!(!rebooted(session, session));
        assert!(rebooted(session, uuid::Uuid::new_v4()));
        if cfg!(windows) {
            let now = os_boot().expect("Windows boot identity");
            assert!(!rebooted(now, os_boot().unwrap()));
        }
    }
}
