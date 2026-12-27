pub mod presend;
pub mod shared_settings;

pub(crate) const CODEX_WINDOWS_SHIM: &str = "codex.cmd";
/// What a new user starts on, mirrored by INITIAL_AI_SETS in src/lib/aiModels.ts.
pub const INITIAL_CODEX_MODEL: &str = "gpt-6.3-astra";
pub const INITIAL_CLAUDE_MODEL: &str = "haiku";
pub const DEFAULT_EFFORT: &str = "low";
/// What a failed call says when the chosen model cannot be used.
pub const MODEL_UNAVAILABLE: &str = "モデルを選び直してください";

use std::collections::HashMap;
use std::process::{Command, Stdio};

use crate::db::storage::AppSettings;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiProvider {
    ClaudeCode,
    Codex,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiConfig {
    pub provider: AiProvider,
    pub model: String,
    pub effort: String,
}

/// The features that call an AI. Each may run on a set of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiFeature {
    ReplyDraft,
    Presend,
    SessionSummary,
    TabNaming,
    TabSweep,
    TabRearrange,
}

impl AiFeature {
    /// The key in `ai_feature_sets`.
    pub fn key(self) -> &'static str {
        match self {
            Self::ReplyDraft => "reply_draft",
            Self::Presend => "presend",
            Self::SessionSummary => "session_summary",
            Self::TabNaming => "tab_naming",
            Self::TabSweep => "tab_sweep",
            Self::TabRearrange => "tab_rearrange",
        }
    }
}

impl AiProvider {
    pub fn program(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude",
            Self::Codex => {
                if cfg!(windows) {
                    CODEX_WINDOWS_SHIM
                } else {
                    "codex"
                }
            }
        }
    }
    /// Settings presets live in src/lib/aiModels.ts; only the provider defaults are mirrored here.
    pub fn default_model(self) -> &'static str {
        match self {
            Self::ClaudeCode => INITIAL_CLAUDE_MODEL,
            Self::Codex => INITIAL_CODEX_MODEL,
        }
    }
    pub fn display_name(self) -> &'static str {
        match self {
            Self::ClaudeCode => "Claude Code",
            Self::Codex => "Codex",
        }
    }
    pub fn cli_name(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude",
            Self::Codex => "codex",
        }
    }
    pub fn from_storage(value: &str) -> Self {
        if value == "claude-code" {
            Self::ClaudeCode
        } else {
            Self::Codex
        }
    }
    pub fn as_storage(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
        }
    }
}

impl AiConfig {
    pub fn sanitized_model(&self) -> String {
        let model = self.model.trim();
        if model.is_empty() || model.starts_with('-') || model.chars().any(char::is_control) {
            crate::diag_warn!(
                "ai",
                "unsafe model setting for {}; using default",
                self.provider.cli_name()
            );
            self.provider.default_model().to_string()
        } else {
            model.to_string()
        }
    }
    pub fn sanitized_effort(&self) -> &str {
        let effort = self.effort.trim();
        if !effort.is_empty() && effort.bytes().all(|byte| byte.is_ascii_lowercase()) {
            effort
        } else {
            DEFAULT_EFFORT
        }
    }
    pub fn args(&self) -> Vec<String> {
        let model = self.sanitized_model();
        let effort = self.sanitized_effort();
        match self.provider {
            // The user's settings, hooks and MCP servers stay out of these calls.
            AiProvider::ClaudeCode => vec![
                "-p".into(),
                "--model".into(),
                model,
                "--output-format".into(),
                "text".into(),
                "--effort".into(),
                effort.into(),
                "--setting-sources=".into(),
                "--strict-mcp-config".into(),
                "--disable-slash-commands".into(),
            ],
            // Background judges must not inherit the operator's interactive
            // codex profile: on 2026-08-30 the grouping judge ran five times
            // at the profile's `model_reasoning_effort = "max"` with five MCP
            // servers loaded, spent ~48s starting and never answered inside
            // the 300s budget. `--ignore-user-config` skips config.toml (auth
            // still comes from CODEX_HOME) and the effort is always passed.
            AiProvider::Codex => vec![
                "exec".into(),
                "--model".into(),
                model,
                "--ignore-user-config".into(),
                "-c".into(),
                format!("model_reasoning_effort={effort}"),
                "-c".into(),
                "features.fast_mode=false".into(),
                "-".into(),
            ],
        }
    }
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: AiProvider::Codex,
            model: AiProvider::Codex.default_model().to_string(),
            effort: DEFAULT_EFFORT.to_string(),
        }
    }
}

pub fn sanitized_env<I>(env: I) -> HashMap<String, String>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut sanitized: HashMap<String, String> = env.into_iter().collect();
    crate::commands::terminal::sanitize_launch_env(&mut sanitized);
    sanitized.retain(|key, _| !key.to_ascii_uppercase().starts_with("MYCMUX_"));
    sanitized
}

/// The arguments of a call that reads text nobody vetted on its own: no tool and
/// no conversation record, as the check before sending is made.
pub fn naming_args(cfg: &AiConfig) -> Vec<String> {
    let mut args = cfg.args();
    let (at, extra): (usize, &[&str]) = match cfg.provider {
        AiProvider::ClaudeCode => (args.len(), &["--no-session-persistence", "--tools", ""]),
        // Before the trailing "-" that stands for the prompt.
        AiProvider::Codex => (args.len() - 1, &["--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral"]),
    };
    args.splice(at..at, extra.iter().map(|arg| arg.to_string()));
    args
}

pub fn build_command<I>(cfg: &AiConfig, env: I) -> Command
where
    I: IntoIterator<Item = (String, String)>,
{
    build_command_with(cfg, cfg.args(), env)
}

pub fn build_command_with<I>(cfg: &AiConfig, mut args: Vec<String>, env: I) -> Command
where
    I: IntoIterator<Item = (String, String)>,
{
    let program =
        crate::commands::terminal::prepare_spawn_command(cfg.provider.program(), &mut args);
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(sanitized_env(env))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::util::process::CREATE_NO_WINDOW);
    }
    command
}

/// `[6, 3]` for `gpt-6.3-astra`, when the ID belongs to `family`.
fn codex_version(model: &str, family: &str) -> Option<Vec<u32>> {
    model
        .strip_prefix("gpt-")?
        .strip_suffix(family)?
        .strip_suffix('-')?
        .split('.')
        .map(|part| part.parse().ok())
        .collect()
}

/// The model to run for a family. Claude Code takes the family as an alias;
/// Codex needs the newest ID of that family in its local list.
pub fn family_model(
    provider: AiProvider,
    family: &str,
    stored: &str,
    codex_listed: &[String],
) -> String {
    if provider == AiProvider::ClaudeCode {
        return family.to_string();
    }
    if let Some((_, newest)) = codex_listed
        .iter()
        .filter_map(|id| Some((codex_version(id, family)?, id)))
        .max()
    {
        return newest.clone();
    }
    if codex_version(stored, family).is_some() {
        return stored.to_string();
    }
    // No list on this computer yet.
    match family {
        "luna" => "gpt-6-luna",
        "terra" => "gpt-6.1-terra",
        "sol" => "gpt-6.2-sol",
        "astra" => INITIAL_CODEX_MODEL,
        _ => stored,
    }
    .to_string()
}

/// The "AI" switch over all of them.
pub fn link_enabled(settings: &AppSettings) -> bool {
    settings.ai_link_enabled.unwrap_or(settings.ai_enabled)
}

/// The set `feature` runs on, its own or the shared one. `None` while AI is off.
pub fn feature_config_from(
    settings: &AppSettings,
    feature: AiFeature,
    codex_listed: &[String],
) -> Option<AiConfig> {
    if !link_enabled(settings) {
        return None;
    }
    let (provider, model, family, effort) = match settings.ai_feature_sets.get(feature.key()) {
        Some(set) => (&set.provider, &set.model, &set.family, Some(set.effort.as_str())),
        None => (
            &settings.ai_provider,
            &settings.ai_model,
            &settings.ai_model_family,
            settings.ai_effort.as_deref(),
        ),
    };
    let provider = AiProvider::from_storage(provider);
    Some(AiConfig {
        provider,
        model: match family.as_deref() {
            Some(family) => family_model(provider, family, model, codex_listed),
            None => model.clone(),
        },
        effort: effort.unwrap_or(DEFAULT_EFFORT).to_string(),
    })
}

/// `feature_config_from` with the models Codex lists on this computer.
pub fn feature_config(settings: &AppSettings, feature: AiFeature) -> Option<AiConfig> {
    let family = match settings.ai_feature_sets.get(feature.key()) {
        Some(set) => set.family.is_some(),
        None => settings.ai_model_family.is_some(),
    };
    let listed = if family {
        crate::commands::codex_models::listed_ids()
    } else {
        Vec::new()
    };
    feature_config_from(settings, feature, &listed)
}

/// Fills the two values 0.91.4 reads: the real model name, and the AI switch,
/// off when a feature would otherwise move to a service not chosen for it.
pub fn write_compat_values(settings: &mut AppSettings, codex_listed: &[String]) {
    let provider = AiProvider::from_storage(&settings.ai_provider);
    if let Some(family) = settings.ai_model_family.as_deref() {
        settings.ai_model = family_model(provider, family, &settings.ai_model, codex_listed);
    }
    if let Some(link) = settings.ai_link_enabled {
        // 0.91.4 has its own destination setting for the check before sending.
        settings.ai_enabled = link
            && settings.ai_feature_sets.iter().all(|(feature, set)| {
                feature == "presend" || AiProvider::from_storage(&set.provider) == provider
            });
    }
}

/// What `feature` runs on now. `None`: AI is off, or the settings cannot be
/// read, and then nothing may be sent to a guessed service.
pub fn resolve(app: &tauri::AppHandle, feature: AiFeature) -> Option<AiConfig> {
    resolve_loaded(crate::db::storage::load_for_ai(app), feature)
}

pub(crate) fn resolve_loaded<E>(
    loaded: Result<crate::db::storage::PersistentData, E>,
    feature: AiFeature,
) -> Option<AiConfig> {
    let mut data = loaded.ok()?;
    shared_settings::apply(&mut data.settings);
    feature_config(&data.settings, feature)
}

/// What a CLI wrote after its copy of the prompt. The copy may have lost its
/// start, so it is found by its end.
fn after_echo<'a>(output: &'a str, sent: &str) -> &'a str {
    let sent = sent.trim_end();
    let start = sent.char_indices().rev().nth(199).map_or(0, |(at, _)| at);
    let end = &sent[start..];
    match output.rfind(end) {
        Some(at) if !end.is_empty() => &output[at + end.len()..],
        _ => output,
    }
}

/// Whether a failed CLI call says the chosen model cannot be used. Codex repeats
/// the prompt before its error, and the words of `sent` are not an error.
pub fn model_rejected(stdout: &str, stderr: &str, sent: &str) -> bool {
    const SIGNS: [&str; 8] = [
        "issue with the selected model",
        // Claude Code, when the plan does not include the model.
        "is not available with the claude",
        "claude.ai/upgrade or pick a different model",
        "may not exist or you may not have access",
        "does not exist or you do not have access",
        "model_not_found",
        "model is not supported",
        "not_found_error\",\"message\":\"model:",
    ];
    [stdout, stderr].iter().any(|output| {
        let tail: Vec<char> = after_echo(output, sent).chars().rev().take(2_000).collect();
        let tail: String = tail.into_iter().rev().collect::<String>().to_lowercase();
        SIGNS.iter().any(|sign| tail.contains(sign))
    })
}

#[cfg(test)]
mod tests;
