use super::{child_env, store, trial};
use crate::cli_accounts::CliProvider;
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub(super) fn dedicated_home(directory: &Path) -> Result<PathBuf, &'static str> {
    let home = directory.join("codex-home");
    store::directory(directory).map_err(|_| "trial_home_unverified")?;
    store::directory(&home).map_err(|_| "trial_home_unverified")?;
    let home = dunce::canonicalize(home).map_err(|_| "trial_home_unverified")?;
    let global = dirs::home_dir().ok_or("trial_home_unverified")?.join(".codex");
    let mut roots = vec![global];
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

/// Before the first shared app-server: make the dedicated home as a plain
/// directory inside the verified trial directory, then verify it as above.
/// An existing entry (also a link or a junction) is never replaced.
pub(super) fn create_dedicated_home(directory: &Path) -> Result<PathBuf, &'static str> {
    store::directory(directory).map_err(|_| "trial_home_unverified")?;
    match std::fs::create_dir(directory.join("codex-home")) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err("trial_home_unverified"),
    }
    dedicated_home(directory)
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

fn path() -> Option<OsString> {
    #[cfg(windows)]
    { portable_pty::CommandBuilder::new("codex").get_env("PATH").map(OsString::from) }
    #[cfg(not(windows))]
    { std::env::var_os("PATH") }
}

fn native_image(candidate: &Path) -> Option<PathBuf> {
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

fn private_environment(name: &std::ffi::OsStr) -> bool {
    let key = name.to_string_lossy().to_ascii_uppercase();
    key == "CLAUDECODE"
        || ["MYCMUX_", "__CMUX_", "CLAUDE_CODE_", "CODEX_", "GROK_", "OPENAI_", "ANTHROPIC_", "GOOGLE_", "GEMINI_"]
            .iter().any(|prefix| key.starts_with(prefix))
        || ["API_KEY", "ACCESS_TOKEN", "AUTH_TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "PRIVATE_KEY"]
            .iter().any(|word| key.contains(word))
        || key.ends_with("_TOKEN")
}

pub(super) fn command(home: &Path, cwd: &Path) -> Result<tokio::process::Command, &'static str> {
    let search = path().ok_or("trial_cli_path_unavailable")?;
    let image = find_codex(&search).ok_or("trial_cli_not_found")?;
    let mut command = Command::new(image);
    command.current_dir(cwd)
        .args(["app-server", "--listen", "stdio://"])
        .env("PATH", search)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    for name in std::env::vars_os().map(|(key, _)| key) {
        if private_environment(&name) { command.env_remove(name); }
    }
    child_env::prepare(
        &mut command, std::env::vars_os().map(|(key, _)| key), true, Some(home),
    )?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    Ok(command.into())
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
    fn c2i_the_first_start_makes_the_dedicated_home_and_keeps_an_existing_entry() {
        let runtime = tempfile::tempdir().unwrap();
        let directory = runtime.path().join("v1");
        std::fs::create_dir(&directory).unwrap();
        assert_eq!(dedicated_home(&directory), Err("trial_home_unverified"), "nothing makes it before the first start");
        let home = create_dedicated_home(&directory).expect("a plain directory inside the trial directory");
        assert_eq!(home, dunce::canonicalize(directory.join("codex-home")).unwrap());
        std::fs::write(home.join("config.toml"), "# kept
").unwrap();
        assert_eq!(create_dedicated_home(&directory), Ok(home.clone()), "an existing home is reused as it is");
        assert_eq!(std::fs::read_to_string(home.join("config.toml")).unwrap(), "# kept
");
        let other = runtime.path().join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("codex-home"), "not a directory").unwrap();
        assert_eq!(create_dedicated_home(&other), Err("trial_home_unverified"));
        assert_eq!(create_dedicated_home(&runtime.path().join("missing")), Err("trial_home_unverified"));
        #[cfg(unix)]
        {
            let linked = runtime.path().join("linked");
            std::fs::create_dir(&linked).unwrap();
            std::os::unix::fs::symlink(&home, linked.join("codex-home")).unwrap();
            assert_eq!(create_dedicated_home(&linked), Err("trial_home_unverified"), "a link is not followed");
        }
    }

    #[test]
    fn child_excludes_terminal_selectors_credentials_and_variable_case_aliases() {
        for name in ["mYcMuX_Example", "__cmux_example", "CoDeX_SQLite_HOME",
            "claudecode", "claude_code_other", "openai_auth_token", "other_api_key", "other_TOKEN"] {
            assert!(private_environment(OsStr::new(name)), "{name}");
        }
        for name in ["HOME", "PATH", "HTTP_PROXY", "TERM"] {
            assert!(!private_environment(OsStr::new(name)), "{name}");
        }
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
