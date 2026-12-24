use std::ffi::OsStr;
use std::path::Path;
use std::process::Command;

// Matches the account-home exclusions at the existing terminal spawn
// boundary, including the Codex authentication aliases.
const REMOVED: &[&str] = &[
    "CODEX_HOME", "GROK_HOME", "CODEX_SQLITE_HOME", "GROK_AUTH_PATH", "GROK_LEADER_SOCKET",
    "MYCMUX_ACCOUNT_HOME_KIND", "MYCMUX_CLI_LOGIN_ID", "MYCMUX_LAUNCH_ACCOUNT",
    "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_AUTH_TOKEN",
];

pub(crate) fn prepare(
    command: &mut Command,
    inherited_names: impl IntoIterator<Item = impl AsRef<OsStr>>,
    isolated: bool,
    verified_home: Option<&Path>,
) -> Result<(), &'static str> {
    if (isolated && verified_home.is_none()) || verified_home.is_some_and(|home| home.as_os_str().is_empty()) {
        return Err("verified isolated Codex home required");
    }
    let overridden: Vec<_> = command.get_envs().filter_map(|(name, _)| {
        removed(name).then(|| name.to_owned())
    }).collect();
    for name in overridden {
        command.env_remove(name);
    }
    for name in inherited_names {
        let name = name.as_ref();
        if removed(name) {
            command.env_remove(name);
        }
    }
    for name in REMOVED {
        command.env_remove(name);
    }
    if let Some(home) = verified_home {
        command.env("CODEX_HOME", home);
    }
    Ok(())
}

pub(super) fn removed(name: &OsStr) -> bool {
    name.to_str().is_some_and(|name| REMOVED.iter().any(|key| name.eq_ignore_ascii_case(key)))
}
