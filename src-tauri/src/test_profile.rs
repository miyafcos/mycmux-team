use std::path::PathBuf;
use std::sync::OnceLock;

static PROFILE_NAME: OnceLock<Option<String>> = OnceLock::new();

fn parse_profile(args: impl IntoIterator<Item = String>) -> Result<Option<String>, String> {
    let mut args = args.into_iter();
    let _program = args.next();
    let mut profile = None;
    while let Some(arg) = args.next() {
        if arg != "--profile" {
            continue;
        }
        let value = args
            .next()
            .ok_or_else(|| "--profile requires a name".to_string())?;
        if value.is_empty()
            || value.len() > 64
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err("--profile accepts only letters, digits, '-' and '_' (1-64 chars)".into());
        }
        if profile.replace(value).is_some() {
            return Err("--profile may be specified only once".into());
        }
    }
    Ok(profile)
}

pub fn init_from_args() -> Result<(), String> {
    let profile = parse_profile(std::env::args())?;
    PROFILE_NAME
        .set(profile)
        .map_err(|_| "test profile was initialized more than once".to_string())
}

// Lives in this module rather than lib.rs: the command macro on a pub fn
// at the crate root collides with its own generated __cmd__ re-export (E0255).
#[tauri::command]
pub fn get_test_profile() -> Option<String> {
    name().map(str::to_string)
}

// A process-wide profile would redirect unrelated tests running in parallel.
#[cfg(test)]
thread_local! {
    static PREVIEW: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
#[must_use]
pub(crate) fn preview_for_test() -> impl Drop {
    struct Reset(std::marker::PhantomData<std::rc::Rc<()>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            PREVIEW.set(false);
        }
    }
    assert!(!PREVIEW.replace(true));
    Reset(std::marker::PhantomData)
}

pub fn name() -> Option<&'static str> {
    #[cfg(test)]
    if PREVIEW.get() {
        return Some("dev-preview");
    }
    PROFILE_NAME.get().and_then(|profile| profile.as_deref())
}

pub fn is_active() -> bool {
    name().is_some()
}

/// agy keeps one login for the whole PC, so on a test machine reading Gemini
/// usage, saving accounts and switching all touch the live login. They stay
/// off unless the test machine was started with MYCMUX_TEST_REAL_GEMINI=1.
pub fn blocks_real_gemini() -> bool {
    blocks_real_gemini_for(is_active(), std::env::var_os("MYCMUX_TEST_REAL_GEMINI").as_deref())
}

fn blocks_real_gemini_for(active: bool, opt_in: Option<&std::ffi::OsStr>) -> bool {
    active && opt_in != Some(std::ffi::OsStr::new("1"))
}

pub fn runtime_dir_from(home: PathBuf) -> PathBuf {
    runtime_dir_for(name(), home)
}

fn runtime_dir_for(profile: Option<&str>, home: PathBuf) -> PathBuf {
    match profile {
        Some(profile) => home.join(format!(".mycmux-{profile}")),
        None => home.join(".mycmux"),
    }
}

/// Profiles use only their own synthetic transcript tree. A trial opened with
/// MYCMUX_TEST_LIVE_RECORDS=1 finds the conversations it started where production
/// does; everything that looks there only reads.
pub(crate) fn has_own_records() -> bool {
    is_active() && !crate::livebrief::reads_live_records()
}

pub(crate) fn agent_projects_dir(kind: &str) -> Option<PathBuf> {
    if has_own_records() { return Some(runtime_dir().ok()?.join("transcripts").join(kind).join("projects")); }
    let home = dirs::home_dir()?;
    match kind {
        "claude" => Some(home.join(".claude").join("projects")),
        "claude-codex" => Some(home.join(".claude-codex").join("config").join("projects")),
        _ => None,
    }
}

pub fn runtime_dir() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "home directory is not available".to_string())?;
    Ok(runtime_dir_from(home))
}

pub fn app_data_dir_from(default_dir: PathBuf) -> PathBuf {
    app_data_dir_for(name(), default_dir)
}

fn app_data_dir_for(profile: Option<&str>, default_dir: PathBuf) -> PathBuf {
    match profile {
        Some(profile) => default_dir.join("profiles").join(profile),
        None => default_dir,
    }
}

// The pre-distribution candidate starts directly via WMI. Only its generated
// names opt into archiving here. Other launchers already own their directories.
#[cfg(any(windows, test))]
fn is_direct_trial(name: &str) -> bool {
    let Some((version, nonce)) = name.strip_prefix("trial-").and_then(|s| s.split_once('-')) else {
        return false;
    };
    (4..=8).contains(&version.len()) && version.bytes().all(|b| b.is_ascii_digit())
        && nonce.len() == 16 && nonce.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(any(windows, test))]
fn prepare_trial_folders(
    name: &str,
    roaming: &std::path::Path,
    local: &std::path::Path,
) -> std::io::Result<PathBuf> {
    use std::fs;
    use std::io::{ErrorKind, Write};

    fn create_directory(path: &std::path::Path) -> std::io::Result<bool> {
        match fs::create_dir(path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(path)?;
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    // Windows junctions are reparse points but may look like directories.
                    if meta.file_attributes() & 0x400 != 0 {
                        return Err(e);
                    }
                }
                if meta.is_dir() { Ok(false) } else { Err(e) }
            }
            Err(e) => Err(e),
        }
    }

    for root in [roaming, local] {
        create_directory(root)?;
        create_directory(&root.join("profiles"))?;
    }
    let webview = local.join(format!("EBWebView-{name}"));
    let owner = std::process::id().to_string();
    for folder in [roaming.join("profiles").join(name), local.join("profiles").join(name), webview.clone()] {
        if create_directory(&folder)? {
            let mut marker = fs::File::create_new(folder.join(".mycmux-test-v1"))?;
            marker.write_all(owner.as_bytes())?;
        }
    }
    Ok(webview)
}

#[cfg(windows)]
pub(crate) fn prepare_direct_trial(name: &str) -> std::io::Result<()> {
    use crate::db::storage::APP_LAYOUT_DIR_PREFIX;
    use std::io::ErrorKind;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    if !is_direct_trial(name) {
        return Ok(());
    }
    let roaming = dirs::data_dir().ok_or(ErrorKind::NotFound)?;
    let local = dirs::data_local_dir().ok_or(ErrorKind::NotFound)?;
    let webview = prepare_trial_folders(
        name,
        &roaming.join(APP_LAYOUT_DIR_PREFIX),
        &local.join(APP_LAYOUT_DIR_PREFIX),
    )?;
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", webview);

    // The standalone exe has no adjacent scripts. Run the same cleanup as the
    // launcher, from this build, without any file lookup in the trial directory.
    let shell = PathBuf::from(std::env::var_os("SystemRoot").ok_or(ErrorKind::NotFound)?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let script = include_str!("../../scripts/test-profile.ps1");
    let command = format!("& {{\n{script}\n}} -AfterExit {}", std::process::id());
    if let Err(error) = Command::new(shell)
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"])
        .arg(command)
        .env("APPDATA", roaming)
        .env("LOCALAPPDATA", local)
        .creation_flags(crate::util::process::CREATE_NO_WINDOW)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn()
    {
        crate::diag_warn!("profile", "failed to start profile cleanup: {:?}", error.kind());
    }
    Ok(())
}

/// Filename the window-state plugin saves the main window's geometry under,
/// relative to Tauri's app config dir. The plugin resolves that dir itself, so
/// it never saw the profile redirection: a test profile restored the live
/// window's geometry at launch and overwrote `.window-state.json` on a graceful
/// exit (2026-09-25, a perf test machine rewrote the production file).
pub fn window_state_filename() -> String {
    window_state_filename_for(name())
}

fn window_state_filename_for(profile: Option<&str>) -> String {
    match profile {
        Some(profile) => format!("profiles/{profile}/{}", tauri_plugin_window_state::DEFAULT_FILENAME),
        None => tauri_plugin_window_state::DEFAULT_FILENAME.to_string(),
    }
}

/// The directory `window_state_filename` lives in, which the plugin does not
/// create (it only creates the app config dir itself).
pub fn window_state_dir(app_config_dir: &std::path::Path) -> Option<PathBuf> {
    name().map(|profile| app_config_dir.join("profiles").join(profile))
}

/// macOS only: an automated harness driving a `--profile` build on a Mac
/// someone is working on can ask the app not to take the screen. tao activates
/// the app on launch even under `open -g`, so the policy has to be lowered
/// before the run loop starts. Ignored without a profile.
#[cfg(target_os = "macos")]
pub fn activation_policy_override() -> Option<tauri::ActivationPolicy> {
    if !is_active() {
        return None;
    }
    activation_policy_for(std::env::var("MYCMUX_PROFILE_ACTIVATION").ok().as_deref())
}

#[cfg(target_os = "macos")]
fn activation_policy_for(value: Option<&str>) -> Option<tauri::ActivationPolicy> {
    match value.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("accessory") => Some(tauri::ActivationPolicy::Accessory),
        Some("prohibited") => Some(tauri::ActivationPolicy::Prohibited),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_gemini_is_blocked_on_a_test_machine_unless_opted_in() {
        use std::ffi::OsStr;
        assert!(!blocks_real_gemini_for(false, None));
        assert!(blocks_real_gemini_for(true, None));
        assert!(blocks_real_gemini_for(true, Some(OsStr::new("0"))));
        assert!(blocks_real_gemini_for(true, Some(OsStr::new("true"))));
        assert!(!blocks_real_gemini_for(true, Some(OsStr::new("1"))));
    }

    #[test]
    fn direct_trial_marks_only_its_new_folders_before_webview_creation() {
        let root = tempfile::tempdir().unwrap();
        let roaming = root.path().join("roaming");
        let local = root.path().join("local");
        let name = "trial-0915-0123456789abcdef";
        for other in ["dev-preview", "trial-1234", "trial-private-0123456789abcdef", "trial-0915-0123456789abcdeZ"] {
            assert!(!is_direct_trial(other));
        }
        assert!(is_direct_trial(name));
        let webview = prepare_trial_folders(name, &roaming, &local).unwrap();
        assert_eq!(webview, local.join(format!("EBWebView-{name}")));
        for dir in [roaming.join("profiles").join(name), local.join("profiles").join(name), webview] {
            assert_eq!(std::fs::read_to_string(dir.join(".mycmux-test-v1")).unwrap(), std::process::id().to_string());
        }
        let legacy = "trial-0915-0123456789abcdea";
        let existing = roaming.join("profiles").join(legacy);
        std::fs::create_dir_all(&existing).unwrap();
        prepare_trial_folders(legacy, &roaming, &local).unwrap();
        assert!(!existing.join(".mycmux-test-v1").exists());
    }

    #[test]
    fn window_state_file_stays_under_the_profile_dir() {
        assert_eq!(window_state_filename_for(None), ".window-state.json");
        assert_eq!(window_state_filename_for(Some("perf3")), "profiles/perf3/.window-state.json");
        assert_eq!(
            PathBuf::from("C:/AppData/com.miyazaki.mycmux").join(window_state_filename_for(Some("perf3"))),
            app_data_dir_for(Some("perf3"), PathBuf::from("C:/AppData/com.miyazaki.mycmux")).join(".window-state.json")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn activation_policy_override_only_accepts_the_two_background_policies() {
        assert!(matches!(activation_policy_for(Some("accessory")), Some(tauri::ActivationPolicy::Accessory)));
        assert!(matches!(activation_policy_for(Some(" Prohibited ")), Some(tauri::ActivationPolicy::Prohibited)));
        assert!(activation_policy_for(Some("regular")).is_none());
        assert!(activation_policy_for(None).is_none());
    }

    #[test]
    fn profile_name_is_strictly_safe_for_a_directory_component() {
        assert_eq!(parse_profile(["mycmux".into(), "--profile".into(), "rc_1".into()]).unwrap(), Some("rc_1".into()));
        for invalid in ["", "../prod", "a/b", "a b", "日本語"] {
            assert!(parse_profile(["mycmux".into(), "--profile".into(), invalid.into()]).is_err());
        }
    }

    #[test]
    fn default_paths_remain_the_legacy_paths() {
        let home = PathBuf::from("C:/Users/example");
        let app_data = PathBuf::from("C:/AppData/com.miyazaki.mycmux");
        assert_eq!(runtime_dir_for(None, home), PathBuf::from("C:/Users/example/.mycmux"));
        assert_eq!(app_data_dir_for(None, app_data), PathBuf::from("C:/AppData/com.miyazaki.mycmux"));
    }

    #[test]
    fn preview_scope_does_not_redirect_other_tests() {
        assert!(!is_active());
        {
            let _profile = preview_for_test();
            assert_eq!(name(), Some("dev-preview"));
            assert!(!std::thread::spawn(is_active).join().unwrap());
        }
        assert!(!is_active());
    }

    #[test]
    fn only_a_trial_with_live_records_reads_where_production_does() {
        let production = agent_projects_dir("claude").unwrap();
        let _profile = preview_for_test();
        assert!(has_own_records());
        assert!(agent_projects_dir("claude").unwrap().ends_with(".mycmux-dev-preview/transcripts/claude/projects"));

        crate::livebrief::LIVE_FOR_TEST.set(true);
        let (own, live) = (has_own_records(), agent_projects_dir("claude").unwrap());
        // The installed app can have the same conversation open.
        let listed = crate::commands::terminal::check_list_session(
            "claude", "11111111-1111-4111-8111-111111111111", "C:/work", None,
        );
        crate::livebrief::LIVE_FOR_TEST.set(false);
        assert!(!own);
        assert_eq!(live, production);
        assert!(matches!(listed, Err(crate::session_list::OpenCheck::MissingRecord)));
        assert!(runtime_dir().unwrap().ends_with(".mycmux-dev-preview"));
    }

    #[test]
    fn profile_paths_are_separate_from_the_legacy_paths() {
        assert_eq!(runtime_dir_for(Some("rc-1"), PathBuf::from("C:/Users/example")), PathBuf::from("C:/Users/example/.mycmux-rc-1"));
        assert_eq!(app_data_dir_for(Some("rc-1"), PathBuf::from("C:/AppData/com.miyazaki.mycmux")), PathBuf::from("C:/AppData/com.miyazaki.mycmux/profiles/rc-1"));
    }

    #[test]
    fn profile_runtime_children_stay_under_the_profile_root() {
        let runtime = runtime_dir_for(Some("rc-1"), PathBuf::from("C:/Users/example"));

        for child in [
            "pane-sessions",
            "mycmux.port",
            "mycmux.token",
            "savepoint.json",
            "savepoints",
        ] {
            assert_eq!(runtime.join(child), PathBuf::from(format!("C:/Users/example/.mycmux-rc-1/{child}")));
        }
    }
}

#[cfg(test)]
mod unit_root_safety_tests {
    #[test]
    fn unit_test_runtime_root_never_uses_the_platform_profile() {
        let raw = crate::raw_test_platform_dirs::home_dir(); // Path computation only; never read/write this tree.
        let resolved = dirs::home_dir().expect("owned test home");
        assert_ne!(Some(&resolved), raw.as_ref(), "test HOME must not be the raw platform profile");
        println!("UNIT_TEST_ROOT={}", resolved.display());
        assert!(resolved.is_absolute());
        assert!(resolved.join("unit-test-home").is_file());
        let runtime = crate::test_profile::runtime_dir().unwrap();
        assert!(runtime.starts_with(&resolved));
        for root in [dirs::config_dir(), dirs::data_dir(), dirs::data_local_dir(), dirs::cache_dir(), dirs::runtime_dir()] {
            assert!(root.unwrap().starts_with(&resolved), "every mutable dirs root must be owned by the test process");
        }
    }
}
