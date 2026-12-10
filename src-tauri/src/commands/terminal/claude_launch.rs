use super::command_leaf;
use crate::claude_launch::{self, Profile, FRESH_KEY, PROFILE_KEY, RECORD_KEY};
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

fn option(args: &[String], names: &[&str]) -> Option<String> {
    let mut flags = args.iter().take_while(|arg| arg.as_str() != "--");
    while let Some(arg) = flags.next() {
        for name in names {
            if arg == name { return flags.next().filter(|value| !value.starts_with('-')).cloned(); }
            if let Some(value) = arg.strip_prefix(name).and_then(|rest| rest.strip_prefix('=')) {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn uuid(value: &str) -> Option<String> {
    (value.len() == 36).then(|| Uuid::parse_str(value).ok()).flatten().map(|id| id.to_string())
}

/// Start the launcher before any user shell initialization. Its interactive
/// successor receives the environment left after the profile was consumed.
pub(super) fn isolated_launcher(command: &str, args: &mut Vec<String>, runtime: &Path) -> Result<String, String> {
    let lower = command.to_ascii_lowercase();
    let leaf = command_leaf(&lower);
    if matches!(leaf, "cmd" | "powershell" | "pwsh") {
        let shell = if leaf == "cmd" { "powershell.exe" } else { command };
        *args = ["-NoLogo", "-NoProfile", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command",
            "$f=Join-Path $env:MYCMUX_RUNTIME_DIR 'bin/launcher.ps1'; if (!(Test-Path -LiteralPath $f)) { Write-Error 'Claude launcher is missing'; exit 1 }; . $f"]
            .map(str::to_owned).to_vec();
        return Ok(shell.to_owned());
    }
    let shell = match leaf {
        "bash" => command.to_owned(),
        "sh" if cfg!(windows) => Path::new(command).with_file_name("bash.exe").to_string_lossy().into_owned(),
        "sh" | "zsh" | "fish" => "/bin/bash".to_owned(),
        _ => return Err(format!("Unsupported shell for Claude launch profile: {command}")),
    };
    let script = runtime.join("bin/launcher.sh").to_string_lossy().replace('\\', "/");
    *args = ["--noprofile", "--norc", "-i", "-c",
        r#"if [[ ! -r "$1" ]]; then printf '%s\n' 'Claude launcher is missing' >&2; exit 1; fi; source "$1"; exec "${SHELL:-$BASH}" -i"#,
        "mycmux", &script].map(str::to_owned).to_vec();
    Ok(shell)
}

fn new_id() -> String { Uuid::new_v4().to_string() }

fn id_in_use(runtime: &Path, id: &str) -> Result<bool, String> {
    for directory in [claude_launch::SESSIONS, claude_launch::REQUIRED, claude_launch::CLAIMS] {
        if runtime.join(directory).join(id).try_exists().map_err(|e| e.to_string())? { return Ok(true); }
    }
    let mut roots = vec![runtime.join("transcripts/claude/projects")];
    if let Some(projects) = crate::test_profile::agent_projects_dir("claude") { roots.push(projects); }
    for projects in roots {
        let entries = match std::fs::read_dir(projects) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_dir()
                && entry.path().join(format!("{id}.jsonl")).try_exists().map_err(|e| e.to_string())? { return Ok(true); }
        }
    }
    Ok(false)
}

fn claim_new_id(runtime: &Path, id: &str, pending: &mut claude_launch::PendingConversation) -> Result<bool, String> {
    let claims = runtime.join(claude_launch::CLAIMS);
    std::fs::create_dir_all(&claims).map_err(|e| e.to_string())?;
    match std::fs::OpenOptions::new().write(true).create_new(true).open(claims.join(id)) {
        Ok(file) => { pending.own(claims.join(id), file); Ok(true) }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(format!("Could not reserve Claude conversation {id}: {error}")),
    }
}

/// Resolve the UUID and profile before either launcher can start Claude.
pub(super) fn prepare_pending(
    runtime: &Path, command: &str, args: &mut Vec<String>, env: &mut HashMap<String, String>,
    recovered: Option<Option<Profile>>, pending: &mut claude_launch::PendingConversation,
) -> Result<Option<String>, String> {
    let recovered_launch = recovered.is_some();
    let selection = Profile::take_selection(env)?;
    let target = env.get("MYCMUX_LAUNCH_TARGET").map(String::as_str);
    let handoff = env.get("MYCMUX_HANDOFF").map(String::as_str);
    let resume = env.get("MYCMUX_RESUME").map(String::as_str);
    let kind = handoff.or(resume).or(target);
    let direct = command_leaf(&command.to_ascii_lowercase()) == "claude";
    if target == Some("shell") || kind.is_some_and(|value| !matches!(value, "claude" | "claude-resume"))
        || (kind.is_none() && !direct)
    {
        return Ok(None);
    }
    let direct_resume = direct.then(|| option(args, &["--resume", "-r"])).flatten();
    let continue_or_picker = direct && args.iter().take_while(|arg| arg.as_str() != "--")
        .any(|arg| matches!(arg.as_str(), "--continue" | "-c" | "--resume" | "-r") || arg.starts_with("--resume=") || arg.starts_with("-r="));
    let parent = if handoff.is_some() {
        None
    } else if direct {
        direct_resume.as_deref().and_then(uuid)
    } else if resume == Some("claude") || target == Some("claude-resume") {
        env.get("MYCMUX_SESSION_ID").and_then(|id| uuid(id))
    } else {
        None
    };
    if parent.is_none() && !recovered_launch && (continue_or_picker || target == Some("claude-resume")) {
        return Ok(None);
    }

    let fork = parent.is_some() && direct
        && args.iter().take_while(|arg| arg.as_str() != "--").any(|arg| arg == "--fork-session");
    let handoff_source = env.get("MYCMUX_HANDOFF_FROM_SESSION").filter(|_| {
        handoff == Some("claude") && env.get("MYCMUX_HANDOFF_LAUNCH_KIND").is_some_and(|kind| kind == "handoff")
            && env.get("MYCMUX_HANDOFF_FROM").is_none_or(|kind| kind == "claude")
    });
    let profile = if let Some(profile) = recovered {
        profile
    } else if let Some(parent) = &parent {
        claude_launch::read_session(runtime, parent)?
    } else if selection.is_some() {
        selection
    } else {
        handoff_source.map(|id| claude_launch::read_session(runtime, id)).transpose()?.flatten()
    };
    let supplied = direct.then(|| option(args, &["--session-id"])).flatten();
    let fresh = parent.is_none() || fork;
    if fresh {
        if let Some(value) = &supplied {
            let id = uuid(value).ok_or("Invalid Claude conversation UUID")?;
            if id_in_use(runtime, &id)? { return Err(format!("Claude conversation UUID is already in use: {id}")); }
        }
    }
    let prepared = match profile.as_ref().map(|value| value.prepare(runtime)).transpose() {
        Ok(prepared) => prepared.flatten(),
        Err(error) if parent.is_some() && !fork => {
            return Ok(Some(format!("Claude launch profile is unavailable: {error}")));
        }
        Err(error) => return Err(format!("Could not prepare the Claude launch profile: {error}")),
    };
    let needs_new_id = fork || (parent.is_none() && (prepared.is_some() || recovered_launch));
    if direct && fresh && (needs_new_id || supplied.is_some()) {
        let id = match supplied.as_deref() {
            Some(value) => {
                let id = uuid(value).ok_or("Invalid Claude conversation UUID")?;
                if !claim_new_id(runtime, &id, pending)? { return Err(format!("Claude conversation UUID is already in use: {id}")); }
                id
            },
            None => loop {
                let id = new_id();
                if !id_in_use(runtime, &id)? && claim_new_id(runtime, &id, pending)? { break id; }
            },
        };
        if let Some(profile) = &profile {
            claude_launch::publish_pending_record(runtime, &id, profile, pending)?;
        }
        if supplied.is_none() { args.splice(0..0, ["--session-id".into(), id]); }
    } else if !direct && needs_new_id && recovered_launch {
        env.insert(FRESH_KEY.into(), "1".into());
    }
    if let Some(prepared) = prepared {
        if direct {
            let mut flags = vec!["--settings".into(), prepared.settings.to_string_lossy().into_owned()];
            if !prepared.prompt_text.is_empty() { flags.extend(["--append-system-prompt".into(), prepared.prompt_text]); }
            args.splice(0..0, flags);
        } else {
            env.insert(PROFILE_KEY.into(), prepared.name);
            env.insert(RECORD_KEY.into(), prepared.record);
        }
        env.extend(prepared.env);
    }
    Ok(None)
}

#[cfg(test)]
pub(in crate::commands) fn prepare(
    runtime: &Path, command: &str, args: &mut Vec<String>, env: &mut HashMap<String, String>,
    recovered: Option<Option<Profile>>,
) -> Result<Option<String>, String> {
    let mut pending = claude_launch::PendingConversation::default();
    let result = prepare_pending(runtime, command, args, env, recovered, &mut pending);
    pending.finish(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARENT: &str = "01234567-89ab-4cde-8123-456789abcdef";

    #[test]
    fn selected_profile_bypasses_user_startup_and_persistent_cmd_parents() {
        let runtime = tempfile::tempdir().unwrap();
        let mut args = vec!["/k".into(), "user init".into()];
        assert_eq!(isolated_launcher("cmd.exe", &mut args, runtime.path()).unwrap(), "powershell.exe");
        assert!(args.contains(&"-NoProfile".into()) && !args.contains(&"/k".into()));
        for shell in ["fish", "zsh", "bash"] {
            let executable = isolated_launcher(shell, &mut args, runtime.path()).unwrap();
            assert!(executable.ends_with("bash"));
            assert_eq!(&args[..4], ["--noprofile","--norc","-i","-c"]);
            assert!(args[4].find("source").unwrap() < args[4].find("exec").unwrap());
        }
    }

    #[test]
    fn bash_startup_children_and_the_shell_after_launch_see_no_profile() {
        use std::{fs, process::{Command, Stdio}};
        let bash = if cfg!(windows) { r"C:\Program Files\Git\bin\bash.exe" } else { "/bin/bash" };
        if !Path::new(bash).is_file() { return; }
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("bin")).unwrap();
        fs::write(root.path().join("bin/launcher.sh"),
            "printf '%s\\n' \"$MYCMUX_LAUNCH_PROFILE\" > \"$HOME/received\"; unset MYCMUX_LAUNCH_PROFILE MYCMUX_COLLAB").unwrap();
        fs::write(root.path().join(".bashrc"),
            r#"env | grep -E '^(MYCMUX_LAUNCH_PROFILE|MYCMUX_COLLAB)=' >> "$HOME/startup"; echo initialized >> "$HOME/startup""#).unwrap();
        let mut args = vec![];
        let shell = isolated_launcher(bash, &mut args, root.path()).unwrap();
        let home = root.path().to_string_lossy().replace('\\', "/");
        let output = Command::new(shell).args(args).env("HOME", &home).env("SHELL", bash)
            .env_remove("BASH_ENV").env_remove("ENV").env("MYCMUX_LAUNCH_PROFILE","selected")
            .env("MYCMUX_COLLAB","agy").stdin(Stdio::null()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(fs::read_to_string(root.path().join("received")).unwrap().trim(), "selected");
        assert_eq!(fs::read_to_string(root.path().join("startup")).unwrap().trim(), "initialized");
    }

    #[test]
    fn launcher_resolves_profiles_and_preserves_conversation_choices() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path();
        let both: Profile = serde_json::from_str(r#"{"collab":{"agy":{},"codex":{}}}"#).unwrap();
        claude_launch::record(runtime, PARENT, &both).unwrap();
        let vars = [
            ("MYCMUX_LAUNCH_TARGET", "claude"), ("MYCMUX_RESUME", "claude"), ("MYCMUX_SESSION_ID", PARENT),
            ("MYCMUX_LAUNCH_COLLAB", "agy"),
        ];
        let mut env: HashMap<String, String> = vars.map(|(key, value)| (key.into(), value.into())).into();
        let mut args = Vec::new();
        prepare(runtime, "powershell", &mut args, &mut env, None).unwrap();
        assert_eq!(env["MYCMUX_COLLAB"], "codex,agy");
        assert_eq!(serde_json::from_str::<Profile>(&env[RECORD_KEY]).unwrap(), both);
        assert!(args.is_empty());
        assert_eq!(claude_launch::for_session(runtime, PARENT), Some(both.clone()));

        let mut env = HashMap::from([("MYCMUX_LAUNCH_TARGET".into(), "claude".into())]);
        prepare(runtime, "bash", &mut args, &mut env, Some(Some(both.clone()))).unwrap();
        assert_eq!(env[FRESH_KEY], "1");
        assert_eq!(env["MYCMUX_COLLAB"], "codex,agy");

        let handoff = HashMap::from([
            ("MYCMUX_HANDOFF".into(), "claude".into()),
            ("MYCMUX_HANDOFF_FROM_SESSION".into(), PARENT.into()),
            ("MYCMUX_HANDOFF_LAUNCH_KIND".into(), "handoff".into()),
        ]);
        let mut env = handoff.clone();
        prepare(runtime, "bash", &mut args, &mut env, None).unwrap();
        assert_eq!(env["MYCMUX_COLLAB"], "codex,agy");
        let mut env = handoff.clone();
        env.insert("MYCMUX_LAUNCH_COLLAB".into(), "none".into());
        prepare(runtime, "bash", &mut args, &mut env, None).unwrap();
        assert!(!env.contains_key(PROFILE_KEY));
        let mut env = handoff;
        env.insert("MYCMUX_HANDOFF_LAUNCH_KIND".into(), "new".into());
        prepare(runtime, "bash", &mut args, &mut env, None).unwrap();
        assert!(!env.contains_key(PROFILE_KEY));

        let mut args = vec!["--resume".into(), PARENT.into(), "--fork-session".into()];
        prepare(runtime, "claude.cmd", &mut args, &mut HashMap::new(), None).unwrap();
        let child = option(&args, &["--session-id"]).unwrap();
        assert_ne!(child, PARENT);
        assert_eq!(claude_launch::for_session(runtime, &child), Some(both));
        assert!(args.contains(&"--settings".to_string()));
    }

    #[test]
    fn corrupt_resume_record_returns_its_uuid_and_does_not_downgrade() {
        let root = tempfile::tempdir().unwrap();
        let record = claude_launch::session_path(root.path(), PARENT).unwrap();
        std::fs::create_dir_all(record.parent().unwrap()).unwrap();
        std::fs::write(&record, "{").unwrap();
        let mut args = vec!["--resume".into(),PARENT.into()];
        assert!(prepare(root.path(),"claude",&mut args,&mut HashMap::new(),None).unwrap_err().contains(PARENT));
        assert_eq!(args, ["--resume",PARENT]);
    }

    #[test]
    fn two_requests_for_one_free_explicit_uuid_have_only_one_winner() {
        for (first, second) in [("none", "none"), ("agy", "none"), ("agy", "agy")] {
            let temp = tempfile::tempdir().unwrap();
            let runtime = temp.path();
            let barrier = std::sync::Barrier::new(2);
            let results = std::thread::scope(|scope| {
                let start = |collab: &'static str| {
                    let barrier = &barrier;
                    scope.spawn(move || {
                        assert!(!id_in_use(runtime, PARENT).unwrap());
                        barrier.wait();
                        let mut args = vec!["--session-id".to_string(), PARENT.to_string()];
                        let mut env = HashMap::from([("MYCMUX_LAUNCH_COLLAB".into(), collab.into())]);
                        (collab, prepare(runtime, "claude", &mut args, &mut env, None))
                    })
                };
                let a = start(first);
                let b = start(second);
                [a.join().unwrap(), b.join().unwrap()]
            });
            let winners: Vec<_> = results.iter().filter(|(_, result)| result.is_ok()).collect();
            assert_eq!(winners.len(), 1, "{results:?}");
            assert!(results.iter().any(|(_, r)| r.as_ref().is_err_and(|e| e.contains(PARENT))));
            assert_eq!(claude_launch::read_session(runtime, PARENT).unwrap().is_some(), winners[0].0 == "agy");
        }
    }

    #[test]
    fn pty_spawn_failure_releases_only_this_requests_files_and_allows_same_uuid_retry() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        for selected in ["none", "agy"] {
            let root = tempfile::tempdir().unwrap();
            let runtime = root.path();
            let start = || {
                let mut request = claude_launch::PendingConversation::default();
                let mut args = vec!["--session-id".into(), PARENT.into()];
                let mut env = HashMap::from([("MYCMUX_LAUNCH_COLLAB".into(), selected.into())]);
                prepare_pending(runtime, "claude", &mut args, &mut env, None, &mut request).unwrap();
                request
            };
            let pair = native_pty_system().openpty(PtySize { rows: 12, cols: 40, pixel_width: 0, pixel_height: 0 }).unwrap();
            let request = start();
            assert!(runtime.join(claude_launch::CLAIMS).join(PARENT).is_file());
            let missing = runtime.join("missing").join("claude");
            assert!(request.finish(pair.slave.spawn_command(CommandBuilder::new(missing))).is_err());
            for directory in [claude_launch::CLAIMS, claude_launch::SESSIONS, claude_launch::REQUIRED] {
                assert!(!runtime.join(directory).join(PARENT).exists(), "{directory}");
            }
            let retry = start();
            let command = if cfg!(windows) {
                let mut shell = CommandBuilder::new("cmd.exe");
                shell.args(["/d", "/c", "exit", "0"]);
                shell
            } else { CommandBuilder::new("/usr/bin/true") };
            let mut child = retry.finish(pair.slave.spawn_command(command)).unwrap();
            assert!(child.wait().unwrap().success());
            assert!(runtime.join(claude_launch::CLAIMS).join(PARENT).is_file());
            assert_eq!(runtime.join(claude_launch::SESSIONS).join(PARENT).is_file(), selected == "agy");
        }
    }

    #[test]
    fn pre_spawn_failure_keeps_a_replacement_record_and_another_conversation() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path();
        let another = "31000000-0000-4000-8000-000000000002";
        let other = serde_json::from_str(r#"{"collab":{"agy":{}}}"#).unwrap();
        claude_launch::record(runtime, another, &other).unwrap();
        let mut args = vec!["--session-id".into(), PARENT.into()];
        let mut env = HashMap::from([("MYCMUX_LAUNCH_COLLAB".into(), "agy".into())]);
        let record = runtime.join(claude_launch::SESSIONS).join(PARENT);
        let mut prepare_and_fail = || -> Result<(), String> {
            let mut request = claude_launch::PendingConversation::default();
            prepare_pending(runtime, "claude", &mut args, &mut env, None, &mut request)?;
            std::fs::rename(&record, runtime.join("original")).unwrap();
            std::fs::write(&record, b"belongs to another writer").unwrap();
            // The same early-return boundary as a failed mapping or account setup.
            std::fs::File::open(runtime.join("missing-mapping")).map_err(|e| e.to_string())?;
            request.finish(Ok(()))
        };
        assert!(prepare_and_fail().is_err());
        assert_eq!(std::fs::read(&record).unwrap(), b"belongs to another writer");
        assert!(!runtime.join(claude_launch::CLAIMS).join(PARENT).exists());
        assert!(!runtime.join(claude_launch::REQUIRED).join(PARENT).exists());
        assert_eq!(claude_launch::read_session(runtime, another).unwrap(), Some(other));
    }

    #[test]
    fn explicit_fork_id_cannot_change_an_existing_unprofiled_conversation() {
        let root = tempfile::tempdir().unwrap();
        let id = "12000000-0000-4000-8000-000000000001";
        let dir = root.path().join("transcripts/claude/projects/other-project");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{id}.jsonl")), "{}").unwrap();
        let profile = serde_json::from_str(r#"{"collab":{"agy":{}}}"#).unwrap();
        claude_launch::record(root.path(), PARENT, &profile).unwrap();
        let mut args = ["--session-id",id,"--resume",PARENT,"--fork-session"].map(str::to_owned).to_vec();
        assert!(prepare(root.path(),"claude",&mut args,&mut HashMap::new(),None).unwrap_err().contains(id));
        assert!(claude_launch::read_session(root.path(),id).unwrap().is_none());
    }

    #[test]
    fn failed_new_profile_stops_and_failed_resume_warns() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path();
        std::fs::create_dir(runtime.join("claude-launch")).unwrap();
        std::fs::write(runtime.join("claude-launch/profiles"), "").unwrap();
        let mut env = HashMap::from([
            ("MYCMUX_LAUNCH_TARGET".into(), "claude".into()),
            ("MYCMUX_LAUNCH_COLLAB".into(), "agy".into()),
        ]);
        assert!(prepare(runtime, "bash", &mut vec![], &mut env, None).is_err());
        let profile = serde_json::from_str(r#"{"collab":{"agy":{}}}"#).unwrap();
        claude_launch::record(runtime, PARENT, &profile).unwrap();
        let mut args = vec!["--resume".into(), PARENT.into()];
        let warning = prepare(runtime, "claude", &mut args, &mut HashMap::new(), None).unwrap();
        assert!(warning.is_some());
        assert_eq!(args, ["--resume", PARENT]);
    }
}
