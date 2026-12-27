use std::collections::HashMap;
use std::io::ErrorKind;
use std::process::Command as StdCommand;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::Instant;

const JUDGE_TIMEOUT: Duration = Duration::from_secs(90);
const NAMING_TIMEOUT: Duration = Duration::from_secs(45);
const GROUPING_TIMEOUT: Duration = Duration::from_secs(300);

type JudgeAbortRegistry = Mutex<HashMap<String, oneshot::Sender<()>>>;

fn judge_abort_registry() -> &'static JudgeAbortRegistry {
    static REGISTRY: OnceLock<JudgeAbortRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSweepJudgeError {
    code: &'static str,
    detail: String,
}

impl TabSweepJudgeError {
    pub(crate) fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    fn internal(detail: impl Into<String>) -> Self {
        Self::new("internal", detail)
    }
}

pub(crate) struct JudgeRegistration {
    request_id: String,
}

impl JudgeRegistration {
    pub(crate) fn register(
        request_id: String,
        sender: oneshot::Sender<()>,
    ) -> Result<Self, TabSweepJudgeError> {
        if request_id.trim().is_empty() {
            return Err(TabSweepJudgeError::internal("judge request id is empty"));
        }
        let mut registry = judge_abort_registry()
            .lock()
            .map_err(|_| TabSweepJudgeError::internal("judge registry lock is poisoned"))?;
        if registry.contains_key(&request_id) {
            return Err(TabSweepJudgeError::internal(
                "judge request id is already active",
            ));
        }
        registry.insert(request_id.clone(), sender);
        Ok(Self { request_id })
    }
}

impl Drop for JudgeRegistration {
    fn drop(&mut self) {
        if let Ok(mut registry) = judge_abort_registry().lock() {
            registry.remove(&self.request_id);
        }
    }
}

#[cfg(windows)]
async fn terminate_child_tree(child: &mut Child) -> Result<(), String> {
    let tree_result = if let Some(pid) = child.id() {
        let mut taskkill = StdCommand::new("taskkill.exe");
        taskkill.args(["/PID", &pid.to_string(), "/T", "/F"]);
        {
            use std::os::windows::process::CommandExt;
            taskkill.creation_flags(crate::util::process::CREATE_NO_WINDOW);
        }
        let mut taskkill = Command::from(taskkill);
        taskkill.kill_on_drop(true);
        match tokio::time::timeout(Duration::from_secs(5), taskkill.status()).await {
            Ok(Ok(status)) if status.success() => Ok(()),
            Ok(Ok(status)) => Err(format!("taskkill exited with {status}")),
            Ok(Err(error)) => Err(format!("taskkill failed: {error}")),
            Err(_) => Err("taskkill timed out".to_string()),
        }
    } else {
        Ok(())
    };
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    tree_result
}

#[cfg(not(windows))]
async fn terminate_child_tree(child: &mut Child) -> Result<(), String> {
    child.kill().await.map_err(|error| error.to_string())?;
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    Ok(())
}

fn abort_output_tasks(
    stdout_task: &JoinHandle<Result<Vec<u8>, String>>,
    stderr_task: &JoinHandle<Result<Vec<u8>, String>>,
) {
    stdout_task.abort();
    stderr_task.abort();
}

async fn read_pipe<R>(mut pipe: R) -> Result<Vec<u8>, String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut output = Vec::new();
    pipe.read_to_end(&mut output)
        .await
        .map_err(|error| error.to_string())?;
    Ok(output)
}

#[tauri::command]
pub async fn abort_tab_sweep_judge(request_id: String) -> Result<bool, TabSweepJudgeError> {
    let sender = judge_abort_registry()
        .lock()
        .map_err(|_| TabSweepJudgeError::internal("judge registry lock is poisoned"))?
        .remove(&request_id);
    Ok(sender.is_some_and(|sender| sender.send(()).is_ok()))
}

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NamingPriority {
    #[default]
    Urgent,
    Suggestion,
    Background,
}

// A busy caller checks its window and memory before retrying in 1 or 2 seconds.
// Keep its place across that gap without keeping a prompt or blocking on a closed window.
#[derive(Default)]
struct NamingQueue {
    busy: bool,
    waiting: [Option<Instant>; 3],
}

impl NamingQueue {
    fn claim(&mut self, priority: NamingPriority, now: Instant) -> bool {
        let rank = priority as usize;
        if self.busy || self.waiting[..rank].iter().flatten().any(|until| *until > now) {
            self.waiting[rank] = Some(now + Duration::from_secs(3));
            return false;
        }
        self.waiting[rank] = None;
        self.busy = true;
        true
    }
}

static NAMING_QUEUE: Mutex<NamingQueue> = Mutex::new(NamingQueue {
    busy: false,
    waiting: [None; 3],
});

/// One naming call at a time across all windows, also while the role that makes
/// them moves. How long it took is logged, never what was in it.
struct NamingCall(Instant);

impl NamingCall {
    fn claim(priority: NamingPriority) -> Option<Self> {
        let now = Instant::now();
        NAMING_QUEUE.lock().ok()?.claim(priority, now).then(|| Self(now))
    }
}

impl Drop for NamingCall {
    fn drop(&mut self) {
        let took = format!("call took {} ms", self.0.elapsed().as_millis());
        crate::diag::log(&crate::diag::format_module_line("tab-names", &took));
        if let Ok(mut queue) = NAMING_QUEUE.lock() {
            queue.busy = false;
        }
    }
}

/// An empty folder, so that no project instructions are read into a naming call.
fn naming_dir() -> Result<std::path::PathBuf, TabSweepJudgeError> {
    let dir = crate::test_profile::runtime_dir()
        .map_err(|_| TabSweepJudgeError::internal("no folder for naming calls"))?
        .join("ai-cwd");
    std::fs::create_dir_all(&dir).map_err(|_| TabSweepJudgeError::internal("no folder for naming calls"))?;
    Ok(dir)
}

fn naming_command(
    cfg: &crate::ai::AiConfig,
    cwd: &std::path::Path,
    env: impl IntoIterator<Item = (String, String)>,
) -> Command {
    let mut args = crate::ai::naming_args(cfg);
    let program =
        crate::commands::terminal::prepare_spawn_command(cfg.provider.program(), &mut args);
    crate::ai::presend::command_inner(program, &args, cwd, env)
}

/// The set each kind of call runs on. An unknown mode is refused afterwards.
fn judge_feature(mode: Option<&str>) -> crate::ai::AiFeature {
    match mode {
        Some("naming") => crate::ai::AiFeature::TabNaming,
        Some("grouping") => crate::ai::AiFeature::TabRearrange,
        _ => crate::ai::AiFeature::TabSweep,
    }
}

#[tauri::command]
pub async fn run_tab_sweep_judge(
    app: tauri::AppHandle,
    prompt: String,
    request_id: String,
    mode: Option<String>,
    naming_priority: Option<NamingPriority>,
) -> Result<String, TabSweepJudgeError> {
    let Some(cfg) = crate::ai::resolve(&app, judge_feature(mode.as_deref())) else {
        return Err(TabSweepJudgeError::new("ai_disabled", "ai features are disabled in settings"));
    };
    let timeout = match mode.as_deref() {
        None | Some("judge") => JUDGE_TIMEOUT,
        Some("naming") => NAMING_TIMEOUT,
        Some("grouping") => GROUPING_TIMEOUT,
        Some(value) => {
            return Err(TabSweepJudgeError::new(
                "invalid_mode",
                format!("unsupported tab sweep mode: {value}"),
            ));
        }
    };
    let naming = mode.as_deref() == Some("naming");
    let _naming_call = if naming {
        Some(NamingCall::claim(naming_priority.unwrap_or_default()).ok_or_else(|| {
            TabSweepJudgeError::new("naming_busy", "another naming call is running")
        })?)
    } else {
        None
    };
    let (cancel_sender, cancel_receiver) = oneshot::channel();
    let _registration = JudgeRegistration::register(request_id, cancel_sender)?;
    let mut command = if naming {
        naming_command(&cfg, &naming_dir()?, std::env::vars())
    } else {
        Command::from(crate::ai::build_command(&cfg, std::env::vars()))
    };
    command.kill_on_drop(true);
    let child = command.spawn().map_err(|error| {
        let code = if error.kind() == ErrorKind::NotFound {
            "cli_not_found"
        } else {
            "internal"
        };
        TabSweepJudgeError::new(code, format!("failed to start tab sweep judge: {error}"))
    })?;
    wait_for_judge(child, prompt, cancel_receiver, timeout, naming).await
}

async fn wait_for_judge(
    child: Child,
    prompt: String,
    cancel_receiver: oneshot::Receiver<()>,
    timeout: Duration,
    naming: bool,
) -> Result<String, TabSweepJudgeError> {
    // Only the isolated naming CLI leads a group. Its children can keep the
    // pipes open after wait() has reaped the leader and cleared child.id().
    let group = child.id().filter(|_| cfg!(unix) && naming);
    let result = judge_reply(child, prompt, cancel_receiver, timeout).await;
    if let (Some(pid), Err(_)) = (group, &result) {
        crate::util::process::kill_tree(pid);
    }
    result
}

async fn judge_reply(
    mut child: Child,
    prompt: String,
    mut cancel_receiver: oneshot::Receiver<()>,
    timeout: Duration,
) -> Result<String, TabSweepJudgeError> {
    let deadline = Instant::now() + timeout;

    let Some(mut stdin) = child.stdin.take() else {
        let cleanup = terminate_child_tree(&mut child).await.err();
        return Err(TabSweepJudgeError::internal(format!(
            "tab sweep judge stdin unavailable{}",
            cleanup
                .map(|detail| format!("; cleanup failed: {detail}"))
                .unwrap_or_default()
        )));
    };
    let Some(stdout) = child.stdout.take() else {
        let cleanup = terminate_child_tree(&mut child).await.err();
        return Err(TabSweepJudgeError::internal(format!(
            "tab sweep judge stdout unavailable{}",
            cleanup
                .map(|detail| format!("; cleanup failed: {detail}"))
                .unwrap_or_default()
        )));
    };
    let Some(stderr) = child.stderr.take() else {
        let cleanup = terminate_child_tree(&mut child).await.err();
        return Err(TabSweepJudgeError::internal(format!(
            "tab sweep judge stderr unavailable{}",
            cleanup
                .map(|detail| format!("; cleanup failed: {detail}"))
                .unwrap_or_default()
        )));
    };
    let mut stdout_task = tokio::spawn(read_pipe(stdout));
    let mut stderr_task = tokio::spawn(read_pipe(stderr));

    let write_result = tokio::select! {
        _ = &mut cancel_receiver => None,
        result = tokio::time::timeout_at(deadline, stdin.write_all(prompt.as_bytes())) => Some(result),
    };
    match write_result {
        None => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new(
                "cancelled",
                cleanup
                    .map(|detail| format!("judge cancelled; cleanup failed: {detail}"))
                    .unwrap_or_else(|| "judge cancelled".to_string()),
            ));
        }
        Some(Ok(Ok(()))) => drop(stdin),
        Some(Ok(Err(error))) => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::internal(format!(
                "failed to write tab sweep judge prompt: {error}{}",
                cleanup
                    .map(|detail| format!("; cleanup failed: {detail}"))
                    .unwrap_or_default()
            )));
        }
        Some(Err(_)) => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new(
                "timeout",
                format!(
                    "tab sweep judge timed out after {} seconds{}",
                    timeout.as_secs(),
                    cleanup
                        .map(|detail| format!("; cleanup failed: {detail}"))
                        .unwrap_or_default()
                ),
            ));
        }
    }

    let wait_result = tokio::select! {
        _ = &mut cancel_receiver => None,
        result = tokio::time::timeout_at(deadline, child.wait()) => Some(result),
    };
    let status = match wait_result {
        None => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new(
                "cancelled",
                cleanup
                    .map(|detail| format!("judge cancelled; cleanup failed: {detail}"))
                    .unwrap_or_else(|| "judge cancelled".to_string()),
            ));
        }
        Some(Ok(Ok(status))) => status,
        Some(Ok(Err(error))) => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::internal(format!(
                "tab sweep judge wait failed: {error}{}",
                cleanup
                    .map(|detail| format!("; cleanup failed: {detail}"))
                    .unwrap_or_default()
            )));
        }
        Some(Err(_)) => {
            let cleanup = terminate_child_tree(&mut child).await.err();
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new(
                "timeout",
                format!(
                    "tab sweep judge timed out after {} seconds{}",
                    timeout.as_secs(),
                    cleanup
                        .map(|detail| format!("; cleanup failed: {detail}"))
                        .unwrap_or_default()
                ),
            ));
        }
    };
    let output_result = tokio::select! {
        _ = &mut cancel_receiver => None,
        result = tokio::time::timeout_at(deadline, async {
            let stdout = (&mut stdout_task)
                .await
                .map_err(|error| format!("tab sweep judge stdout task failed: {error}"))??;
            let stderr = (&mut stderr_task)
                .await
                .map_err(|error| format!("tab sweep judge stderr task failed: {error}"))??;
            Ok::<_, String>((stdout, stderr))
        }) => Some(result),
    };
    let (stdout, stderr) = match output_result {
        None => {
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new("cancelled", "judge cancelled"));
        }
        Some(Ok(Ok(result))) => result,
        Some(Ok(Err(error))) => return Err(TabSweepJudgeError::internal(error)),
        Some(Err(_)) => {
            abort_output_tasks(&stdout_task, &stderr_task);
            return Err(TabSweepJudgeError::new(
                "timeout",
                format!(
                    "tab sweep judge timed out after {} seconds",
                    timeout.as_secs()
                ),
            ));
        }
    };
    if !status.success() {
        let detail = String::from_utf8_lossy(&stderr);
        let code = if crate::ai::model_rejected(&String::from_utf8_lossy(&stdout), &detail, &prompt) {
            "model_unavailable"
        } else {
            "cli_failed"
        };
        return Err(TabSweepJudgeError::new(
            code,
            format!("tab sweep judge exited with {status}: {}", detail.trim()),
        ));
    }
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_mode_runs_on_the_set_of_its_feature() {
        use crate::ai::AiFeature;
        for (mode, feature) in [
            (None, AiFeature::TabSweep),
            (Some("judge"), AiFeature::TabSweep),
            (Some("naming"), AiFeature::TabNaming),
            (Some("grouping"), AiFeature::TabRearrange),
        ] {
            assert_eq!(judge_feature(mode), feature, "{mode:?}");
        }
    }

    #[test]
    fn only_one_naming_call_runs_at_a_time() {
        let first = NamingCall::claim(NamingPriority::Suggestion).expect("free at first");
        assert!(NamingCall::claim(NamingPriority::Urgent).is_none());
        drop(first);
        assert!(NamingCall::claim(NamingPriority::Urgent).is_some());
    }

    #[test]
    fn naming_priority_between_batches_in_either_direction() {
        use NamingPriority::{Background, Suggestion, Urgent};
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut queue = NamingQueue::default();
        assert!(queue.claim(Suggestion, start));
        for second in 1..18 {
            assert!(!queue.claim(Urgent, at(second)));
        }
        queue.busy = false;
        // Even if batch 2 gets here first, the other window gets the next call.
        assert!(!queue.claim(Suggestion, at(18)));
        assert!(queue.claim(Urgent, at(18)));
        for second in (20..36).step_by(2) {
            assert!(!queue.claim(Suggestion, at(second)));
        }
        queue.busy = false;
        assert!(!queue.claim(Background, at(36)));
        assert!(queue.claim(Suggestion, at(36)));
        queue.busy = false;
        assert!(queue.claim(Background, at(54)));
    }

    #[test]
    fn naming_priority_expires_when_the_waiting_window_closes() {
        let start = Instant::now();
        let mut queue = NamingQueue::default();
        assert!(queue.claim(NamingPriority::Urgent, start));
        assert!(!queue.claim(NamingPriority::Suggestion, start));
        queue.busy = false;
        assert!(!queue.claim(NamingPriority::Background, start));
        assert!(queue.claim(NamingPriority::Background, start + Duration::from_secs(3)));
    }

    #[test]
    fn naming_allows_a_slow_reply_without_changing_the_sweep_deadline() {
        assert_eq!(NAMING_TIMEOUT, Duration::from_secs(45));
        assert_eq!(JUDGE_TIMEOUT, Duration::from_secs(90));
    }

    #[test]
    fn a_naming_call_has_no_tools_and_leaves_no_record() {
        use crate::ai::{AiConfig, AiProvider};
        let claude = crate::ai::naming_args(&AiConfig { provider: AiProvider::ClaudeCode, ..AiConfig::default() });
        assert!(claude.windows(2).any(|pair| pair == ["--tools", ""]));
        assert!(claude.iter().any(|arg| arg == "--no-session-persistence"));
        assert!(claude.iter().any(|arg| arg == "--setting-sources="));
        let codex = crate::ai::naming_args(&AiConfig::default());
        assert!(codex.windows(2).any(|pair| pair == ["--sandbox", "read-only"]));
        assert!(codex.iter().any(|arg| arg == "--ephemeral"));
        assert!(codex.iter().any(|arg| arg == "--ignore-user-config"));
        assert_eq!(codex.last().map(String::as_str), Some("-"));
    }

    #[test]
    fn naming_excludes_parent_api_keys_and_connection_overrides() {
        use crate::ai::{AiConfig, AiProvider};
        use std::ffi::OsStr;
        for provider in [AiProvider::ClaudeCode, AiProvider::Codex] {
            let env = [
                "ANTHROPIC_API_KEY",
                "anthropic_auth_token",
                "OPENAI_API_KEY",
                "OPENROUTER_API_KEY",
                "codex_api_key",
                "Anthropic_Base_Url",
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX",
                "CLAUDECODE",
                "CLAUDE_CODE_ENTRYPOINT",
                "mycmux_tab_id",
                "KEEP",
            ]
            .map(|key| (key.to_string(), "sample".to_string()));
            let cfg = AiConfig {
                provider,
                ..AiConfig::default()
            };
            let command = naming_command(&cfg, std::path::Path::new("."), env);
            assert_eq!(
                command.as_std().get_envs().collect::<Vec<_>>(),
                vec![(OsStr::new("KEEP"), Some(OsStr::new("sample")))]
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn naming_timeout_stops_a_cli_descendant() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut child = crate::ai::presend::command_inner(
            "/bin/sh",
            &["-c".into(), "/bin/sleep 60 & echo $!; wait".into()],
            std::path::Path::new("."),
            [],
        )
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_secs(5),
            BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut line),
        )
        .await
        .expect("the test CLI did not start")
        .unwrap();
        let pid: i32 = line.trim().parse().unwrap();
        assert!(pid > 1);
        let (_sender, receiver) = oneshot::channel();
        let err = wait_for_judge(child, String::new(), receiver, NAMING_TIMEOUT, true)
            .await
            .unwrap_err();
        assert_eq!(err.code, "timeout");
        tokio::time::timeout(Duration::from_secs(2), async {
            // Signal zero checks existence without sending a signal.
            while unsafe { libc::kill(pid, 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        })
        .await
        .expect("the child of the naming CLI survived its deadline");
    }

    #[tokio::test]
    async fn abort_signal_is_request_scoped_and_idempotent() {
        let request_id = "tab-sweep-abort-test".to_string();
        let (sender, receiver) = oneshot::channel();
        let registration =
            JudgeRegistration::register(request_id.clone(), sender).expect("register judge");

        assert!(abort_tab_sweep_judge(request_id.clone())
            .await
            .expect("abort judge"));
        receiver.await.expect("receive abort signal");
        assert!(!abort_tab_sweep_judge(request_id)
            .await
            .expect("second abort is a no-op"));
        drop(registration);
    }

    #[test]
    fn duplicate_request_ids_do_not_replace_the_active_sender() {
        let request_id = "tab-sweep-duplicate-test".to_string();
        let (first_sender, _first_receiver) = oneshot::channel();
        let registration = JudgeRegistration::register(request_id.clone(), first_sender)
            .expect("register first judge");
        let (second_sender, _second_receiver) = oneshot::channel();
        let error = JudgeRegistration::register(request_id, second_sender)
            .err()
            .expect("duplicate is rejected");
        assert_eq!(error.code, "internal");
        drop(registration);
    }

}
