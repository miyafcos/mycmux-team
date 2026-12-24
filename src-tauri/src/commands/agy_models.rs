//! The model chips the launcher offers for Gemini, read from the installed agy
//! (`agy models`). The read asks Google and can take well over a minute or
//! never finish, so the frontend keeps the last list and calls this behind it.

use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;

use super::claude_codex_models::{clean_label, ModelChoice};
use super::terminal::is_launch_spec_value;
use crate::cli_accounts::gemini::{credential_wanted, CREDENTIAL_LOCK};

/// Good reads took 13 to 82 seconds. Nobody waits on one, and it gives the
/// sign-in lock up as soon as somebody else wants it.
const TIMEOUT: Duration = Duration::from_secs(180);
/// A read that gave way starts again behind whoever it gave way to.
const ATTEMPTS: usize = 3;

/// One `<id><TAB><name>` row per model. Anything else, including a changed
/// format, is skipped, and no rows leaves the caller's own list in place.
fn choices_from_output(text: &str) -> Vec<ModelChoice> {
    let mut seen = HashSet::new();
    text.lines()
        .filter_map(|line| {
            let (value, name) = line.split_once('\t')?;
            let value = value.trim();
            if !is_launch_spec_value(value) || !seen.insert(value) {
                return None;
            }
            let label = clean_label(name);
            Some(ModelChoice {
                label: if label.is_empty() { value.to_string() } else { label },
                value: value.to_string(),
            })
        })
        .collect()
}

#[cfg(windows)]
fn program() -> Option<PathBuf> {
    use crate::usage::oauth_gemini::{Antigravity, Source};
    Antigravity.refresh_program()
}

#[cfg(not(windows))]
fn program() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let path = crate::commands::shell::cached_login_shell_path().map(std::ffi::OsString::from);
    #[cfg(not(target_os = "macos"))]
    let path = std::env::var_os("PATH");
    std::env::split_paths(&path?)
        .map(|directory| directory.join("agy"))
        .find(|candidate| candidate.is_absolute() && candidate.is_file())
}

/// The usage readout's check: agy is not started while there is no sign-in.
#[cfg(windows)]
fn signed_in() -> bool {
    use crate::usage::oauth_gemini::{Antigravity, Source};
    Antigravity.credentials().is_ok()
}

#[cfg(not(windows))]
fn signed_in() -> bool {
    true
}

fn models_command(program: PathBuf) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    command
        .arg("models")
        .current_dir(std::env::temp_dir())
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    command
}

/// `None` when `give_way` resolved first; agy has exited by the time it returns.
async fn read_models(
    command: std::process::Command,
    give_way: impl Future<Output = ()>,
) -> Option<Vec<ModelChoice>> {
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let Ok(mut child) = command.spawn() else { return Some(Vec::new()) };
    let Some(mut stdout) = child.stdout.take() else { return Some(Vec::new()) };
    let mut output = Vec::new();
    let finished = tokio::select! {
        finished = tokio::time::timeout(TIMEOUT, async {
            stdout.read_to_end(&mut output).await?;
            child.wait().await
        }) => Some(finished),
        () = give_way => None,
    };
    match finished {
        Some(Ok(Ok(status))) if status.success() => {
            Some(choices_from_output(&String::from_utf8_lossy(&output)))
        }
        Some(Ok(_)) => Some(Vec::new()),
        Some(Err(_)) => {
            let _ = child.kill().await;
            Some(Vec::new())
        }
        None => {
            let _ = child.kill().await;
            None
        }
    }
}

async fn somebody_wants_the_sign_in() {
    while !credential_wanted() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Empty when agy is absent or its list cannot be read.
#[tauri::command]
pub async fn agy_model_choices(_trusted: crate::ipc_caller::TrustedAppCaller) -> Vec<ModelChoice> {
    if crate::test_profile::blocks_real_gemini() {
        return Vec::new();
    }
    let Some(program) = program() else { return Vec::new() };
    for _ in 0..ATTEMPTS {
        // agy may refresh its sign-in while it runs, so a switch must not overlap it.
        let _credential = CREDENTIAL_LOCK.lock().await;
        if !signed_in() {
            break;
        }
        let command = models_command(program.clone());
        if let Some(choices) = read_models(command, somebody_wants_the_sign_in()).await {
            return choices;
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(value: &str, label: &str) -> ModelChoice {
        ModelChoice { value: value.to_string(), label: label.to_string() }
    }

    #[test]
    fn agy_models_rows_become_choices_and_other_lines_are_skipped() {
        let output = "Fetching available models...\n\
            gemini-4-neon-high\tGemini Neon (High)\r\n\
            gemini-4-neon-high\tagain\n\
            --flag\tNot a model\n\
            gemini-4-neon-low\t \n";
        assert_eq!(
            choices_from_output(output),
            vec![
                choice("gemini-4-neon-high", "Gemini Neon (High)"),
                choice("gemini-4-neon-low", "gemini-4-neon-low"),
            ],
        );
    }

    #[cfg(unix)]
    fn fake_agy(script: &str) -> std::process::Command {
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", script]).stdout(Stdio::piped());
        command
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_finished_agy_models_read_returns_its_rows() {
        let command = fake_agy("printf 'gemini-4-neon-high\\tGemini Neon (High)\\n'");
        assert_eq!(
            read_models(command, std::future::pending()).await,
            Some(vec![choice("gemini-4-neon-high", "Gemini Neon (High)")]),
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_queued_sign_in_user_ends_the_agy_models_read() {
        let held = CREDENTIAL_LOCK.lock().await;
        let waiter = tokio::spawn(async { drop(crate::cli_accounts::gemini::lock_credential().await) });
        let read = read_models(fake_agy("exec sleep 30"), somebody_wants_the_sign_in());
        assert_eq!(tokio::time::timeout(Duration::from_secs(10), read).await, Ok(None));
        drop(held);
        waiter.await.expect("the waiter gets the lock");
    }

    #[test]
    fn an_agy_models_output_in_another_shape_offers_nothing() {
        let output = "Available models:\n  gemini-4-neon-high   Gemini Neon (High)\n";
        assert!(choices_from_output(output).is_empty());
    }
}
