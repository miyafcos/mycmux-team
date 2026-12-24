//! How the conversation view starts an agent's child (DESIGN-C3 §3.4, C3g step 3): the real
//! executable, not a wrapper, with no console window, and the inherited environment without any name
//! that could carry an account, a key or mycmux's own state. Only what the port needs is added
//! (`CLAUDE_CODE_ENTRYPOINT=mycmux` and the like). The names removed are not loosened: the
//! conversation view does not use API keys (plan v2). Codex's shared app-server is built here too and
//! starts exactly as C2 started it. Gemini, Grok and Claude are built here from C3a and C3c.

use super::child_env;
use super::slots::AgentKind;
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::{Command, Stdio};

/// What a port asks for.
pub(super) struct Child<'a> {
    /// The port that starts the child: it decides which names may be added (review SA2-11).
    pub(super) agent: AgentKind,
    pub(super) image: &'a Path,
    pub(super) args: &'a [&'a str],
    pub(super) cwd: &'a Path,
    /// The search path the child runs with; `None` keeps the inherited one.
    pub(super) search: Option<OsString>,
    /// Set after the inherited names are removed, so a name the rules remove can be set by the port
    /// (the port decided its value). Only the port's own names (`added_names`) may be set; any other
    /// is refused (`trial_child_env_refused`): Codex's home goes through `codex_home`, and no port
    /// passes a key, an account or where its requests go (review SA-08, SA2-11).
    pub(super) added: &'a [(&'a str, &'a str)],
    /// On Unix, the child leads its own process group, so a stop can take what it started. Codex's
    /// shared app-server does not (C2 stops only its direct child).
    pub(super) group_leader: bool,
    /// Optional isolation for a Codex test process. Every production port passes None,
    /// so no account-home override survives from the parent (review SA2-11).
    pub(super) codex_home: Option<&'a Path>,
}

/// The command for `child`, from this process's environment. Every port talks over stdin and
/// stdout; stderr is not read (a port that reads it sets it on the command it gets). The environment
/// is final here: a caller does not change it on the command it gets (`tests/test_agent_wire_product.py`
/// checks every caller, review SA2-11).
pub(super) fn command(child: Child<'_>) -> Result<tokio::process::Command, &'static str> {
    command_from(child, std::env::vars_os().map(|(name, _)| name).collect())
}

fn command_from(child: Child<'_>, inherited: Vec<OsString>) -> Result<tokio::process::Command, &'static str> {
    if child.added.iter().any(|(name, _)| refused_to_add(child.agent, OsStr::new(name)))
        || child.codex_home.is_some() && child.agent != AgentKind::Codex
    {
        return Err("trial_child_env_refused");
    }
    let mut command = Command::new(child.image);
    command.current_dir(child.cwd)
        .args(child.args)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    if let Some(search) = child.search {
        command.env("PATH", search);
    }
    for name in &inherited {
        if private_environment(name) { command.env_remove(name); }
    }
    child_env::prepare(&mut command, &inherited, child.codex_home.is_some(), child.codex_home)?;
    for (name, value) in child.added {
        command.env(name, value);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    if child.group_leader {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = child.group_leader;
    Ok(command.into())
}

/// The names removed from what a child inherits (DESIGN-C3 §3.4, R3-021): mycmux's own and the
/// terminal's selectors, every agent's and provider's variables (AWS's too: Claude Code's Bedrock key
/// is one), and anything named like a key, a token, a secret or a connection string (review SA-08).
/// `CLAUDE_CONFIG_DIR` chooses Claude's home and sign-in, so the parent's choice does not reach a child
/// (review SA2-10). Values are never read, so a password inside another name's URL is not seen.
pub(super) fn private_environment(name: &OsStr) -> bool {
    let key = name.to_string_lossy().to_ascii_uppercase();
    key == "CLAUDECODE" || key == "CLAUDE_CONFIG_DIR"
        || ["MYCMUX_", "__CMUX_", "CLAUDE_CODE_", "CODEX_", "GROK_", "OPENAI_", "ANTHROPIC_", "GOOGLE_", "GEMINI_", "AWS_"]
            .iter().any(|prefix| key.starts_with(prefix))
        || ["API_KEY", "APIKEY", "ACCESS_TOKEN", "AUTH_TOKEN", "ACCESS_KEY", "BEARER", "SECRET", "PASSWORD", "CREDENTIAL",
            "PRIVATE_KEY", "DATABASE_URL", "CONNECTION_STRING"]
            .iter().any(|word| key.contains(word))
        || ["_TOKEN", "_KEY", "_PAT", "_DSN"].iter().any(|end| key.ends_with(end))
}

/// The names each port may set, by name (review SA-08, SA2-11). Any other name is refused: an account
/// home or selector, a key, a switch of where requests go or who pays for them (`ANTHROPIC_BASE_URL`,
/// `CLAUDE_CODE_USE_BEDROCK` and the like), and another port's name. C3a and C3c add their names here.
fn added_names(agent: AgentKind) -> &'static [&'static str] {
    match agent {
        // Claude's port (C3c): Claude Code is told mycmux started it. No colours in what is read as text.
        AgentKind::Claude => &["CLAUDE_CODE_ENTRYPOINT", "NO_COLOR"],
        // claude-codex's launcher closes a `-p` run's stdin unless told to keep it. Where its requests go
        // and its sign-in stay the launcher's own.
        AgentKind::ClaudeCodex => &["CLAUDE_CODE_ENTRYPOINT", "NO_COLOR", "CLAUDE_CODEX_KEEP_STDIN"],
        // Gemini's port (C3a): the CLI does not start itself again with other options, and agy does not
        // update itself while mycmux talks to it (the first check §5).
        AgentKind::Gemini => &["GEMINI_CLI_NO_RELAUNCH", "AGY_CLI_DISABLE_AUTO_UPDATE", "NO_COLOR"],
        AgentKind::Codex | AgentKind::Grok => &["NO_COLOR"],
    }
}

fn refused_to_add(agent: AgentKind, name: &OsStr) -> bool {
    !added_names(agent).iter().any(|allowed| OsStr::new(allowed) == name)
}

/// The names of this process's environment that a child does not get, sorted. Only names are read,
/// never values: for the record of each port's first check (C3a, C3c; DESIGN-C3 §3.4).
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn removed_names() -> Vec<String> {
    removed_from(std::env::vars_os().map(|(name, _)| name))
}

fn removed_from(names: impl IntoIterator<Item = OsString>) -> Vec<String> {
    let mut removed: Vec<String> = names.into_iter()
        .filter(|name| private_environment(name) || child_env::removed(name))
        .map(|name| name.to_string_lossy().into_owned())
        .collect();
    removed.sort();
    removed.dedup();
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn envs(command: &tokio::process::Command) -> BTreeMap<String, Option<String>> {
        command.as_std().get_envs()
            .map(|(name, value)| (name.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
            .collect()
    }

    fn names(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn child_excludes_terminal_selectors_credentials_and_variable_case_aliases() {
        // Moved from connection.rs with the rule (C3g step 3).
        for name in ["mYcMuX_Example", "__cmux_example", "CoDeX_SQLite_HOME",
            "claudecode", "claude_code_other", "openai_auth_token", "other_api_key", "other_TOKEN"] {
            assert!(private_environment(OsStr::new(name)), "{name}");
        }
        for name in ["HOME", "PATH", "HTTP_PROXY", "TERM"] {
            assert!(!private_environment(OsStr::new(name)), "{name}");
        }
    }

    #[test]
    fn c3g_every_kind_of_private_name_is_removed_and_the_port_s_own_are_set() {
        let folder = tempfile::tempdir().unwrap();
        // The three kinds of DESIGN-C3 §3.4 (R3-021): prefixes, words inside, the `_TOKEN` ending.
        let private = [
            "GEMINI_SAMPLE", "GOOGLE_SAMPLE", "ANTHROPIC_SAMPLE", "GROK_SAMPLE", "CODEX_SAMPLE", "OPENAI_SAMPLE",
            "MYCMUX_SAMPLE", "__CMUX_SAMPLE", "CLAUDE_CODE_SAMPLE",
            "SAMPLE_API_KEY", "SAMPLE_SECRET_VALUE", "SAMPLE_CREDENTIAL_FILE", "SAMPLE_ACCESS_TOKEN",
            "SAMPLE_AUTH_TOKEN", "SAMPLE_PASSWORD", "SAMPLE_PRIVATE_KEY", "SLACK_TOKEN", "CLAUDECODE",
            // Review SA-08.
            "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "SAMPLE_APIKEY", "SAMPLE_PAT", "SAMPLE_KEY", "SAMPLE_DSN",
            "DATABASE_URL", "SAMPLE_CONNECTION_STRING", "SAMPLE_BEARER",
        ];
        let kept = ["PATH", "HOME", "LANG", "HTTP_PROXY"];
        // Windows Command records a single removal for names that differ only in case.
        // Test each spelling on its own there, and both together on case-sensitive systems.
        #[cfg(windows)]
        let config_dirs: &[&[&str]] = &[&["CLAUDE_CONFIG_DIR"], &["claude_config_dir"]];
        #[cfg(not(windows))]
        let config_dirs: &[&[&str]] = &[&["CLAUDE_CONFIG_DIR", "claude_config_dir"]];
        for &dirs in config_dirs {
            let inherited = names(&[&private[..], &["CLAUDE_CODE_ENTRYPOINT"], dirs, &kept[..]].concat());
            let command = command_from(Child {
                agent: AgentKind::Claude, image: Path::new("agent"), args: &["--sample"], cwd: folder.path(), search: None,
                added: &[("CLAUDE_CODE_ENTRYPOINT", "mycmux")], group_leader: false, codex_home: None,
            }, inherited).unwrap();
            let envs = envs(&command);
            for name in private.into_iter().chain(dirs.iter().copied()) {
                assert_eq!(envs.get(name), Some(&None), "{name} is removed");
            }
            assert_eq!(envs.get("CLAUDE_CODE_ENTRYPOINT"), Some(&Some("mycmux".to_owned())), "the port's value replaces the inherited one");
            for name in kept {
                assert_eq!(envs.get(name), None, "{name} is inherited as it is");
            }
            assert!(!envs.keys().any(|name| name.eq_ignore_ascii_case("CODEX_HOME") && envs[name].is_some()), "only Codex gets a home");
            assert_eq!(command.as_std().get_current_dir(), Some(folder.path()));
            assert_eq!(command.as_std().get_args().collect::<Vec<_>>(), [OsStr::new("--sample")]);
            assert_eq!(command.as_std().get_program(), OsStr::new("agent"));
        }
    }

    #[test]
    fn c3g_a_port_s_search_path_and_codex_s_home_are_set() {
        let folder = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let command = command_from(Child {
            agent: AgentKind::Codex, image: Path::new("codex"), args: &[], cwd: folder.path(),
            search: Some(OsString::from("sample-search")), added: &[], group_leader: false, codex_home: Some(home.path()),
        }, names(&["CODEX_HOME", "PATH"])).unwrap();
        let envs = envs(&command);
        assert_eq!(envs.get("PATH"), Some(&Some("sample-search".to_owned())));
        assert_eq!(envs.get("CODEX_HOME"), Some(&Some(home.path().to_string_lossy().into_owned())));
    }

    #[test]
    fn c3g_a_port_may_not_set_an_account_selector_or_a_credential() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["CODEX_HOME", "codex_home", "GROK_HOME", "MYCMUX_LAUNCH_ACCOUNT", "CLAUDE_CODE_OAUTH_TOKEN",
            "OPENAI_API_KEY", "GEMINI_API_KEY", "SAMPLE_SECRET", "SAMPLE_PASSWORD", "SAMPLE_CREDENTIAL", "SLACK_TOKEN",
            // Review SA-08: where requests go and who pays for them, and any name not listed.
            "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "OPENAI_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI",
            "SAMPLE_UNLISTED", "claude_code_entrypoint"] {
            let added = [(name, "sample")];
            for agent in AgentKind::ALL {
                let refused = command_from(Child {
                    agent, image: Path::new("agent"), args: &[], cwd: folder.path(), search: None,
                    added: &added, group_leader: false, codex_home: None,
                }, Vec::new());
                assert_eq!(refused.err(), Some("trial_child_env_refused"), "{name} ({agent:?})");
            }
        }
        // Review SA2-11: each port sets only its own names.
        let own = [
            (AgentKind::Claude, "CLAUDE_CODE_ENTRYPOINT"), (AgentKind::Gemini, "GEMINI_CLI_NO_RELAUNCH"),
            // C3a step 4: agy is told not to update itself (first check §5).
            (AgentKind::Gemini, "AGY_CLI_DISABLE_AUTO_UPDATE"),
            (AgentKind::ClaudeCodex, "CLAUDE_CODE_ENTRYPOINT"), (AgentKind::ClaudeCodex, "CLAUDE_CODEX_KEEP_STDIN"),
        ];
        for agent in AgentKind::ALL {
            for name in ["CLAUDE_CODE_ENTRYPOINT", "GEMINI_CLI_NO_RELAUNCH", "AGY_CLI_DISABLE_AUTO_UPDATE", "NO_COLOR",
                "CLAUDE_CODEX_KEEP_STDIN"] {
                let added = [(name, "sample")];
                let built = command_from(Child {
                    agent, image: Path::new("agent"), args: &[], cwd: folder.path(), search: None,
                    added: &added, group_leader: false, codex_home: None,
                }, Vec::new());
                let allowed = name == "NO_COLOR" || own.contains(&(agent, name));
                assert_eq!(built.is_ok(), allowed, "{name} by {agent:?}");
                if !allowed { assert_eq!(built.err(), Some("trial_child_env_refused")); }
            }
        }
    }

    #[test]
    fn c3g_review_r2_only_codex_s_port_has_a_home() {
        // Review SA2-11: a home asked for by another port is refused; Codex's is set.
        let folder = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        for agent in AgentKind::ALL {
            let built = command_from(Child {
                agent, image: Path::new("agent"), args: &[], cwd: folder.path(), search: None,
                added: &[], group_leader: false, codex_home: Some(home.path()),
            }, Vec::new());
            if agent == AgentKind::Codex {
                assert!(built.is_ok());
            } else {
                assert_eq!(built.err(), Some("trial_child_env_refused"), "{agent:?}");
            }
        }
    }

    #[test]
    fn c3g_the_removed_names_are_names_only_sorted_once() {
        let removed = removed_from(names(&["PATH", "SLACK_TOKEN", "GEMINI_SAMPLE", "CLAUDECODE", "HOME", "GEMINI_SAMPLE", "CODEX_HOME"]));
        assert_eq!(removed, ["CLAUDECODE", "CODEX_HOME", "GEMINI_SAMPLE", "SLACK_TOKEN"]);
    }

    /// Set by the test below on the process it starts; the probe does nothing without it.
    const PROBE: &str = "MYCMUX_C3G_CHILD_COMMAND_PROBE";
    const PRIVATE: [&str; 6] = ["C3G_SAMPLE_API_KEY", "GEMINI_C3G_SAMPLE", "C3G_SAMPLE_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CONFIG_DIR"];

    #[test]
    fn c3g_a_child_does_not_get_what_this_process_inherited_privately() {
        // The test binary is started again with the names set, so this process's environment is
        // never changed (no set_var: other tests run beside it).
        let mut probe = std::process::Command::new(std::env::current_exe().unwrap());
        probe.args(["--exact", "agent_wire::child_command::tests::probe_inside_a_parent_with_private_names",
            "--ignored", "--nocapture", "--test-threads=1"])
            .env(PROBE, "1").env("C3G_SAMPLE_KEPT", "kept")
            .stdin(std::process::Stdio::null());
        for name in PRIVATE {
            probe.env(name, if name == "CLAUDE_CODE_ENTRYPOINT" { "cli" } else { "sample-value" });
        }
        let output = probe.output().unwrap();
        let out = format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        assert!(output.status.success(), "{out}");
        assert!(out.contains("probe checked the children") && out.contains("1 passed"), "{out}");
    }

    #[tokio::test]
    #[ignore = "started by c3g_a_child_does_not_get_what_this_process_inherited_privately"]
    async fn probe_inside_a_parent_with_private_names() {
        if std::env::var_os(PROBE).is_none() { return; }
        for name in PRIVATE.into_iter().chain(["C3G_SAMPLE_KEPT"]) {
            assert!(std::env::var_os(name).is_some(), "{name} is set by the parent");
        }
        let removed = removed_names();
        for name in PRIVATE {
            assert!(removed.iter().any(|removed| removed == name), "{name} is listed as removed");
        }
        assert!(!removed.iter().any(|name| name == "C3G_SAMPLE_KEPT" || name == "PATH"));
        assert!(!removed.iter().any(|name| name.contains("sample-value")), "names only");
        let folder = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let (image, args) = (std::path::PathBuf::from("/usr/bin/env"), Vec::<&str>::new());
        #[cfg(windows)]
        let (image, args) = (std::env::var_os("ComSpec").map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe")), vec!["/d", "/c", "set"]);
        let seen = |agent: AgentKind, added: &'static [(&'static str, &'static str)], codex_home: Option<&Path>| {
            let mut built = command(Child {
                agent, image: &image, args: &args, cwd: folder.path(), search: None, added, group_leader: false, codex_home,
            }).unwrap();
            async move {
                let output = built.output().await.unwrap();
                assert!(output.status.success());
                String::from_utf8_lossy(&output.stdout).lines()
                    .filter_map(|line| line.split_once('=').map(|(name, value)| (name.to_owned(), value.trim_end().to_owned())))
                    .collect::<BTreeMap<_, _>>()
            }
        };
        let port = seen(AgentKind::Claude, &[("CLAUDE_CODE_ENTRYPOINT", "mycmux")], None).await;
        for name in PRIVATE.iter().filter(|name| **name != "CLAUDE_CODE_ENTRYPOINT") {
            assert!(!port.contains_key(*name), "{name} does not reach the child");
        }
        assert_eq!(port.get("CLAUDE_CODE_ENTRYPOINT").map(String::as_str), Some("mycmux"));
        assert_eq!(port.get("C3G_SAMPLE_KEPT").map(String::as_str), Some("kept"));
        assert!(port.keys().any(|name| name.eq_ignore_ascii_case("PATH")));
        assert!(!port.contains_key(PROBE), "mycmux's own names do not reach the child");
        let codex = seen(AgentKind::Codex, &[], Some(home.path())).await;
        for name in PRIVATE {
            assert!(!codex.contains_key(name), "{name} does not reach Codex");
        }
        assert_eq!(codex.get("CODEX_HOME").map(String::as_str), Some(&*home.path().to_string_lossy()));
        println!("probe checked the children");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn c3g_a_child_asked_to_lead_its_group_leads_it() {
        let folder = tempfile::tempdir().unwrap();
        let own = unsafe { libc::getpgid(0) };
        for leader in [true, false] {
            let mut child = command(Child {
                agent: AgentKind::Grok, image: Path::new("/bin/sh"), args: &["-c", "sleep 30"], cwd: folder.path(), search: None,
                added: &[], group_leader: leader, codex_home: None,
            }).unwrap()
                .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                .spawn().unwrap();
            let pid = child.id().unwrap() as libc::pid_t;
            let group = unsafe { libc::getpgid(pid) };
            child.kill().await.unwrap();
            if leader {
                assert_eq!(group, pid, "the child leads its own group");
            } else {
                assert_eq!(group, own, "the child stays in mycmux's group");
            }
        }
    }
}
