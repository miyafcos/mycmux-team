//! Capability declarations are owned by the product adapters, not inferred from a TUI.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const CAPABILITY_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityLevel {
    Enforced,
    RequestedOnly,
    Unsupported,
    Unverified,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationCapability {
    pub level: CapabilityLevel,
    pub scope: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationObservation {
    /// Null means unspecified, not the agent's actual default.
    pub requested: Value,
    /// Only adapter responses/events may populate this; never copy requested here.
    pub effective: Value,
    pub source: Option<String>,
    pub observed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterCapabilities {
    pub version: u32,
    pub agent: String,
    pub mode: String,
    pub enabled: bool,
    pub executable_version: Option<String>,
    pub tested_executable_version: Option<String>,
    pub required_executable_version: Option<String>,
    pub tested_scope: Vec<String>,
    pub operations: std::collections::BTreeMap<String, OperationCapability>,
    pub configuration: ConfigurationObservation,
    pub sources: Vec<String>,
}

fn capability(level: CapabilityLevel, scope: &str) -> OperationCapability {
    OperationCapability {
        level,
        scope: scope.into(),
    }
}

/// Existing launchers are declarative inputs. This does not certify that a CLI processed them.
pub fn legacy_capabilities(agent: &str) -> Result<AdapterCapabilities, String> {
    if ![
        "claude",
        "codex",
        "claude-codex",
        "grok",
        "agy",
        "hermes",
        "omp",
        "cursor",
    ]
    .contains(&agent)
    {
        return Err(format!("unsupported: agent adapter {agent}"));
    }
    let tracked = ["claude", "codex", "claude-codex", "grok"].contains(&agent);
    let mut operations = std::collections::BTreeMap::new();
    operations.insert(
        "start".into(),
        capability(
            CapabilityLevel::RequestedOnly,
            "Existing launcher arguments; process/model acceptance is not observed here.",
        ),
    );
    for name in ["resume", "fork"] {
        operations.insert(
            name.into(),
            capability(
                if tracked {
                    CapabilityLevel::RequestedOnly
                } else {
                    CapabilityLevel::Unsupported
                },
                if tracked {
                    "Existing conversation/clone route; actual CLI acceptance is unverified."
                } else {
                    "This adapter has no supported conversation resume/fork contract."
                },
            ),
        );
    }
    operations.insert(
        "send".into(),
        capability(
            CapabilityLevel::RequestedOnly,
            "Guarded PTY input; successful writing is not agent acceptance or turn start.",
        ),
    );
    for name in ["steer", "interrupt"] {
        operations.insert(name.into(), capability(CapabilityLevel::Unsupported,
            "No structured active-turn operation; do not replace with input or process termination."));
    }
    for name in ["readEvents", "usage"] {
        operations.insert(name.into(), capability(
            if tracked { CapabilityLevel::Unverified } else { CapabilityLevel::Unsupported },
            if tracked { "Existing hook/transcript adapter; executable version and completeness unverified." }
            else { "No registered event/usage adapter." }));
    }
    Ok(AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: agent.into(), mode: "pty".into(), enabled: true,
        executable_version: None, tested_executable_version: None, required_executable_version: None,
        tested_scope: vec!["Static inspection of existing launcher and transcript adapters; no live CLI certification.".into()],
        operations, configuration: ConfigurationObservation::default(),
        sources: vec!["docs/agent-integration.md".into(), "docs/adr/0014-agent-neutral-workspace-and-handoff-contracts.md".into()],
    })
}

pub fn codex_app_server_capabilities(
    enabled: bool,
    executable_version: Option<String>,
    configuration: ConfigurationObservation,
) -> AdapterCapabilities {
    let mut operations = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("start", "One ephemeral thread; initialize and thread/start response required."),
        ("send", "One logical turn with an operation ID; receipt and started/completed events kept separately."),
        ("steer", "turn/steer with expectedTurnId; accepted input is not proof of model use."),
        ("interrupt", "turn/interrupt; completion requires an interrupted turn/completed event."),
        ("readEvents", "Bounded stdio notifications scoped to this connection/thread/turn; no screen reads."),
        ("usage", "Reported thread token usage / allowance only; monetary amounts remain unknown."),
    ] {
        operations.insert(name.into(), capability(CapabilityLevel::Enforced, scope));
    }
    for name in ["resume", "fork"] {
        operations.insert(name.into(), capability(CapabilityLevel::Unsupported,
            "Outside the one-thread experiment; never fall back to starting a new conversation."));
    }
    AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: "codex".into(), mode: "appServerStdioExperiment".into(), enabled,
        executable_version, tested_executable_version: Some(crate::codex_app_server::PINNED_VERSION.into()),
        required_executable_version: Some(crate::codex_app_server::PINNED_VERSION.into()),
        tested_scope: vec![
            "Codex CLI 0.160.0 Windows: initialize/thread/start/turn/start and one completed text turn.".into(),
            "Rust protocol/transport fixtures: event ordering, steer, interrupt, loss, duplicate IDs, unsupported requests.".into(),
            "Live steer/interrupt, resume/fork, reconnection and other CLI versions are unverified.".into(),
        ],
        operations, configuration,
        sources: vec!["https://learn.chatgpt.com/docs/app-server".into(), "docs/plans/2026-10-03-openai-o1-o2-o3.md".into()],
    }
}

pub fn dsh_acp_capabilities(current: &crate::dsh_acp::DshState) -> AdapterCapabilities {
    let mut operations = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("start", "Local wire fixtures enforce version/initialize/new and one owned root; live rc.2 ACP is unverified."),
        ("send", "Local fixtures enforce expectedRun, one in-flight prompt and operation deduplication; submitted is not accepted or task done."),
        ("readEvents", "Local fixtures enforce bounded captured ACP updates and cursor gaps; no screen or historical replay."),
        ("interrupt", "Local fixtures enforce cancel notification followed by the same prompt's cancelled settlement; live cancellation is unverified."),
    ] { operations.insert(name.into(), capability(CapabilityLevel::Enforced, scope)); }
    operations.insert("resume".into(), capability(
        if current.resume_supported { CapabilityLevel::Enforced }
        else if current.executable_version.is_some() { CapabilityLevel::Unsupported }
        else { CapabilityLevel::Unverified },
        "When advertised, local fixtures validate inactive root ID/cwd via session/list before resume; no fresh fallback; live rc.2 unverified.",
    ));
    for name in ["fork", "steer"] {
        operations.insert(name.into(), capability(CapabilityLevel::Unsupported, "Outside the dsh ACP experiment."));
    }
    operations.insert("usage".into(), capability(CapabilityLevel::Unverified, "Context updates do not certify total tokens, cost, quota or billing."));
    AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: "dsh".into(), mode: "acpStdioExperiment".into(), enabled: current.enabled,
        executable_version: current.executable_version.clone(), tested_executable_version: None,
        required_executable_version: Some(crate::dsh_acp::PINNED_VERSION.into()),
        tested_scope: vec![
            "Rust fake-child/wire and UI contracts only; rc.2 trial verified CLI/headless, not ACP or Windows.".into(),
            "History replay and native questions unsupported; one-shot permission choices use dedicated IPC.".into(),
        ],
        operations, configuration: ConfigurationObservation::default(),
        sources: vec!["docs/adr/0016-dsh-acp-experiment.md".into(), "docs/agent-integration.md".into()],
    }
}

/// One ACP port (Gemini or Grok) the conversation view declares: `enabled` is this boot's switch of the agent.
pub struct AcpPort<'a> {
    pub agent: &'a str,
    pub enabled: bool,
    pub tested_version: &'a str,
}

/// DESIGN-C3 §3.3 (C3D-033): the conversation view's ports, declared only on an ON boot (an OFF boot adds
/// nothing). Codex uses appServer and Gemini and Grok use ACP. Claude's native CLI is
/// declared separately on enabled boots. A version other than the tested one is shown as a caution and
/// never refused (R2-025); the running version is in the conversation status, not here.
pub fn conversation_capabilities(running: bool, tested_version: &str, acp: &[AcpPort<'_>]) -> Vec<AdapterCapabilities> {
    if !running {
        return Vec::new();
    }
    let mut operations = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("start", "initialize, then thread/start or thread/resume in the conversation view's own Codex home."),
        ("send", "turn/start with this turn's settings; the draft is kept in the ledger until it is sent."),
        ("steer", "turn/steer with the expected turn."),
        ("interrupt", "turn/interrupt; the turn ends with its turn/completed."),
        ("resume", "thread/resume of the conversation's own thread from the ledger; never a new thread instead."),
        ("readEvents", "This conversation's thread notices in sequence; the rollout for its history."),
        ("usage", "Token usage and rate limits as Codex reports them; no monetary amounts."),
    ] {
        operations.insert(name.into(), capability(CapabilityLevel::Enforced, scope));
    }
    operations.insert("fork".into(), capability(CapabilityLevel::Unsupported, "The conversation view does not fork."));
    let mut declared = vec![AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: "codex".into(), mode: "appServer".into(), enabled: true,
        executable_version: None, tested_executable_version: Some(tested_version.into()),
        required_executable_version: None,
        tested_scope: vec![
            "Rust fake app-server fixtures; the CLI version the trial was checked with is testedExecutableVersion.".into(),
            "The running version is in the conversation status, not here.".into(),
        ],
        operations, configuration: ConfigurationObservation::default(),
        sources: vec![
            "docs/adr/0020-codex-conversation-trial.md".into(),
            "docs/adr/0021-conversation-view-ports-and-accounts.md".into(),
            "docs/agent-integration.md".into(),
        ],
    }];
    declared.extend(acp.iter().map(acp_capabilities));
    declared
}

/// Only called when this boot has both switches on. Never probes the CLI.
pub(crate) fn claude_conversation_capabilities(tested_version: &str) -> AdapterCapabilities {
    let mut operations = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("start", "One native CLI in the conversation folder, with stream-json input and output."),
        ("send", "One user message after checking the owner and the running generation."),
        ("readEvents", "Ordered notices and saved conversation rows."),
        ("resume", "The saved session ID in the original folder, after verifying the previous child stopped."),
        ("interrupt", "Stop the running reply and cancel queued additions on supporting CLIs."),
        ("steer", "One additional message for the active turn of an owned conversation."),
    ] {
        operations.insert(name.into(), capability(CapabilityLevel::Enforced, scope));
    }
    for name in ["usage", "fork"] {
        operations.insert(name.into(), capability(CapabilityLevel::Unsupported, "Unavailable in this trial."));
    }
    AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: "claude".into(), mode: "streamJson".into(), enabled: true,
        executable_version: None, tested_executable_version: Some(tested_version.into()),
        required_executable_version: None,
        tested_scope: vec!["Synthetic children and an isolated CLI with a loopback API.".into()],
        operations, configuration: ConfigurationObservation::default(),
        sources: vec!["docs/adr/0021-conversation-view-ports-and-accounts.md".into()],
    }
}

/// One ACP port's declaration (Gemini or Grok, C3a step 6). The CLI is never run to make it, so `executable_version` is
/// empty; the running version is in the conversation status. Usage is C3b's, and ACP has no way to add to a running turn.
fn acp_capabilities(port: &AcpPort<'_>) -> AdapterCapabilities {
    let mut operations = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("start", "initialize, then session/new, or session/load for a saved conversation, in the conversation's own working folder."),
        ("send", "session/prompt; the draft is kept in the ledger until it is sent."),
        ("interrupt", "session/cancel; a turn that does not end within 30 seconds is shown as unknown."),
        ("resume", "session/load of the session the ledger holds, then its replay; never a new session instead."),
        ("readEvents", "This conversation's session/update notices in sequence; its history is the saved transcript and the replay."),
    ] {
        operations.insert(name.into(), capability(CapabilityLevel::Enforced, scope));
    }
    for (name, scope) in [
        ("steer", "ACP has no way to add to a running turn; the conversation view does not offer it."),
        ("usage", "Usage and limits are not read from ACP in this version (C3b)."),
        ("fork", "The conversation view does not fork."),
    ] {
        operations.insert(name.into(), capability(CapabilityLevel::Unsupported, scope));
    }
    AdapterCapabilities {
        version: CAPABILITY_VERSION, agent: port.agent.into(), mode: "acp".into(), enabled: port.enabled,
        executable_version: None, tested_executable_version: Some(port.tested_version.into()),
        required_executable_version: None,
        tested_scope: vec![
            "Rust fake ACP child fixtures (initialize, session/new, session/load, session/prompt, session/cancel); the CLI version they were checked with is testedExecutableVersion.".into(),
            "The declaration does not run the CLI; the running version is in the conversation status, not here.".into(),
        ],
        operations, configuration: ConfigurationObservation::default(),
        sources: vec![
            "docs/adr/0021-conversation-view-ports-and-accounts.md".into(),
            "docs/agent-integration.md".into(),
        ],
    }
}

pub async fn snapshot(
    state: &crate::codex_app_server::CodexAppServerState,
    dsh: &crate::dsh_acp::DshAcpState,
    conversation: Vec<AdapterCapabilities>,
) -> Value {
    let current = state.snapshot().await;
    let mut adapters: Vec<_> = [
        "claude",
        "codex",
        "claude-codex",
        "grok",
        "agy",
        "hermes",
        "omp",
        "cursor",
    ]
    .into_iter()
    .map(|agent| {
        crate::livebrief::AgentAdapter::new(agent)
            .map(|adapter| adapter.capabilities())
            .unwrap_or_else(|_| legacy_capabilities(agent).expect("registered adapter"))
    })
    .collect();
    adapters.push(codex_app_server_capabilities(
        current.enabled,
        current.cli_version,
        current.configuration,
    ));
    adapters.push(dsh_acp_capabilities(&dsh.snapshot().await));
    adapters.extend(conversation);
    json!({ "version": CAPABILITY_VERSION, "adapters": adapters })
}

#[tauri::command]
pub async fn agent_adapter_capabilities(
    state: tauri::State<'_, crate::codex_app_server::CodexAppServerState>,
    dsh: tauri::State<'_, crate::dsh_acp::DshAcpState>,
    trial: tauri::State<'_, crate::agent_wire::Trial>,
) -> Result<Value, String> {
    Ok(snapshot(&state, &dsh, crate::agent_wire::conversation_declaration(&trial)).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsh_declaration_preserves_v1_operations_and_marks_live_acp_unverified() {
        let mut current = crate::dsh_acp::DshState::default();
        let declaration = dsh_acp_capabilities(&current);
        assert_eq!(declaration.operations.len(), 8);
        assert!(!declaration.enabled);
        assert!(declaration.tested_executable_version.is_none());
        assert_eq!(declaration.required_executable_version.as_deref(), Some("0.2.0-rc.2"));
        assert_eq!(declaration.operations["resume"].level, CapabilityLevel::Unverified);
        for operation in ["fork", "steer"] {
            assert_eq!(declaration.operations[operation].level, CapabilityLevel::Unsupported);
        }
        assert_eq!(declaration.operations["usage"].level, CapabilityLevel::Unverified);
        current.resume_supported = true;
        assert_eq!(dsh_acp_capabilities(&current).operations["resume"].level, CapabilityLevel::Enforced);
        assert!(declaration.tested_scope.iter().any(|scope| scope.contains("not ACP or Windows")));
    }

    #[test]
    fn all_adapters_declare_exactly_the_eight_operations_and_unknown_versions() {
        let names: Vec<_> = vec![
            "fork",
            "interrupt",
            "readEvents",
            "resume",
            "send",
            "start",
            "steer",
            "usage",
        ];
        for agent in [
            "claude",
            "codex",
            "claude-codex",
            "grok",
            "agy",
            "hermes",
            "omp",
            "cursor",
        ] {
            let declaration = legacy_capabilities(agent).unwrap();
            assert_eq!(
                declaration
                    .operations
                    .keys()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
                names
            );
            assert!(declaration.executable_version.is_none());
            assert!(!declaration.configuration.observed);
            assert!(declaration.configuration.effective.is_null());
            assert_eq!(
                declaration.operations["send"].level,
                CapabilityLevel::RequestedOnly
            );
        }
        assert!(legacy_capabilities("unknown")
            .unwrap_err()
            .starts_with("unsupported:"));
    }

    /// The decision records are not part of the public copy of the sources: there, only they may be missing.
    fn source_is_there(source: &str) -> bool {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        root.join(source).is_file() || (source.starts_with("docs/adr/") && !root.join("docs/adr").is_dir())
    }

    #[test]
    fn c3g_the_conversation_port_declares_the_eight_operations_without_a_required_version() {
        assert!(conversation_capabilities(false, "0.171.0", &[]).is_empty());
        let declared = conversation_capabilities(true, "0.171.0", &[]);
        assert_eq!(declared.len(), 1);
        let codex = &declared[0];
        assert_eq!((codex.agent.as_str(), codex.mode.as_str(), codex.enabled), ("codex", "appServer", true));
        assert_eq!(codex.operations.keys().map(String::as_str).collect::<Vec<_>>(),
            ["fork", "interrupt", "readEvents", "resume", "send", "start", "steer", "usage"]);
        assert_eq!(codex.operations["fork"].level, CapabilityLevel::Unsupported);
        assert!(codex.operations.iter().filter(|(name, _)| name.as_str() != "fork")
            .all(|(_, operation)| operation.level == CapabilityLevel::Enforced));
        assert_eq!(codex.tested_executable_version.as_deref(), Some("0.171.0"));
        assert!(codex.required_executable_version.is_none() && codex.executable_version.is_none());
        // C3g stage review (step 10): ADR 0021 decides the ports; every source named is in the repository.
        assert!(codex.sources.iter().any(|source| source == "docs/adr/0021-conversation-view-ports-and-accounts.md"));
        assert!(codex.sources.iter().all(|source| source_is_there(source)), "{:?}", codex.sources);
    }

    #[test]
    fn c3a_s6_the_acp_ports_follow_codex_with_the_table_of_the_step() {
        let ports = [
            AcpPort { agent: "gemini", enabled: true, tested_version: "1.5.24" },
            AcpPort { agent: "grok", enabled: false, tested_version: "1.0.100" },
        ];
        assert!(conversation_capabilities(false, "0.171.0", &ports).is_empty(), "an OFF boot declares nothing");
        let declared = conversation_capabilities(true, "0.171.0", &ports);
        assert_eq!(declared.iter().map(|row| (row.agent.as_str(), row.mode.as_str(), row.enabled)).collect::<Vec<_>>(),
            [("codex", "appServer", true), ("gemini", "acp", true), ("grok", "acp", false)]);
        for (row, tested) in declared[1..].iter().zip(["1.5.24", "1.0.100"]) {
            assert!(row.executable_version.is_none(), "the declaration never runs the CLI");
            assert!(row.required_executable_version.is_none());
            assert_eq!(row.tested_executable_version.as_deref(), Some(tested));
            assert_eq!(row.operations.keys().map(String::as_str).collect::<Vec<_>>(),
                ["fork", "interrupt", "readEvents", "resume", "send", "start", "steer", "usage"]);
            for name in ["start", "send", "interrupt", "resume", "readEvents"] {
                assert_eq!(row.operations[name].level, CapabilityLevel::Enforced, "{name}");
            }
            for name in ["steer", "usage", "fork"] {
                assert_eq!(row.operations[name].level, CapabilityLevel::Unsupported, "{name}");
            }
            assert!(row.operations.values().all(|operation| !operation.scope.is_empty()));
            assert!(!row.tested_scope.is_empty());
            assert!(row.sources.iter().any(|source| source == "docs/adr/0021-conversation-view-ports-and-accounts.md"));
            assert!(row.sources.iter().all(|source| source_is_there(source)), "{:?}", row.sources);
        }
    }

    #[test]
    fn experimental_capability_is_version_pinned_and_never_substitutes_resume_or_fork() {
        let declaration =
            codex_app_server_capabilities(false, None, ConfigurationObservation::default());
        assert!(!declaration.enabled);
        assert_eq!(
            declaration.required_executable_version.as_deref(),
            Some("0.160.0")
        );
        for name in ["resume", "fork"] {
            assert_eq!(
                declaration.operations[name].level,
                CapabilityLevel::Unsupported
            );
        }
        let encoded = serde_json::to_value(&declaration).unwrap();
        assert!(encoded["configuration"]["effective"].is_null());
        assert_eq!(encoded["operations"]["steer"]["level"], "enforced");
    }
}
