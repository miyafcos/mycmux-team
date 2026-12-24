//! DESIGN-C3 §3.5 (C3D-017, R3-022): which agents besides Codex the conversation view may start.
//! Codex follows the trial's own switch (`trial.rs`). The others have one switch each in
//! `runtime/agent-wire-agents.v1`, read once by an ON boot with the same checks as the trial's flag;
//! a write applies to the next boot only. Anything unreadable, broken or unknown turns every one off.
use super::slots::AgentKind;
use super::trial::{check_runtime, durable_replace, flag_link_count, is_link, open_record, ReadReason};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
use std::path::Path;

pub(super) const FILE: &str = "agent-wire-agents.v1";
const MAX_BYTES: u64 = 256;

/// Ports included in this build. Each agent still needs its own switch.
pub(super) const AVAILABLE: [AgentKind; 5] = AgentKind::ALL;

/// One switch per agent that has its own; a missing key is off. claude-codex's key is written only when
/// it is on, so a version without it still reads the file while it is off.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Switches {
    #[serde(default)]
    pub gemini: bool,
    #[serde(default)]
    pub grok: bool,
    #[serde(default)]
    pub claude: bool,
    #[serde(default, rename = "claude-codex", skip_serializing_if = "std::ops::Not::not")]
    pub claude_codex: bool,
}

impl Switches {
    pub(super) fn with(mut self, agent: AgentKind, enabled: bool) -> Option<Self> {
        match agent {
            AgentKind::Codex => return None,
            AgentKind::Gemini => self.gemini = enabled,
            AgentKind::Grok => self.grok = enabled,
            AgentKind::Claude => self.claude = enabled,
            AgentKind::ClaudeCodex => self.claude_codex = enabled,
        }
        Some(self)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AgentsRead {
    Read,
    Missing,
    Invalid,
    Link,
    Unavailable,
}

impl From<ReadReason> for AgentsRead {
    fn from(reason: ReadReason) -> Self {
        match reason {
            ReadReason::Missing => Self::Missing,
            ReadReason::Invalid => Self::Invalid,
            ReadReason::Link => Self::Link,
            ReadReason::Enabled | ReadReason::Disabled | ReadReason::Unavailable | ReadReason::LedgerUnreadable
                | ReadReason::LedgerNewer => Self::Unavailable,
        }
    }
}

/// What an ON boot shows in `agent_wire_status`: Codex is on with the trial.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Running {
    pub codex: bool,
    #[serde(flatten)]
    pub switches: Switches,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentsStatus {
    pub running: Running,
    pub next: Option<Switches>,
    pub read_reason: AgentsRead,
}

/// Reads the switches once; every failure is all off, with its reason.
pub(super) fn read(runtime: &Path) -> (Switches, AgentsRead) {
    match read_file(&runtime.join(FILE)) {
        Ok(switches) => (switches, AgentsRead::Read),
        Err(reason) => (Switches::default(), reason),
    }
}

fn read_file(path: &Path) -> Result<Switches, AgentsRead> {
    let runtime = path.parent().ok_or(AgentsRead::Unavailable)?;
    check_runtime(runtime).map_err(AgentsRead::from)?;
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) => return Err(AgentsRead::Link),
        Ok(meta) if !meta.is_file() || meta.len() > MAX_BYTES => return Err(AgentsRead::Invalid),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(AgentsRead::Missing),
        Err(_) => return Err(AgentsRead::Unavailable),
    }
    let file = open_record(path).map_err(|_| AgentsRead::Unavailable)?;
    match flag_link_count(&file) {
        Ok(1) => {}
        Ok(0) | Err(_) => return Err(AgentsRead::Unavailable),
        Ok(_) => return Err(AgentsRead::Link),
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|_| AgentsRead::Unavailable)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(AgentsRead::Invalid);
    }
    // Only an object: serde also reads a struct from an array (`[true]`). Parsing straight into the struct
    // (not through `Value`) keeps a repeated key an error.
    if bytes.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{') {
        return Err(AgentsRead::Invalid);
    }
    serde_json::from_slice(&bytes).map_err(|_| AgentsRead::Invalid)
}

/// Writes the switches for the next boot, as the trial's flag is written.
pub(super) fn replace(path: &Path, switches: Switches) -> io::Result<()> {
    let runtime = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    if check_runtime(runtime).is_err() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(error) => return Err(error),
    }
    let mut temp = tempfile::Builder::new().prefix(".agent-wire-agents-").tempfile_in(runtime)?;
    serde_json::to_writer(&mut temp, &switches)?;
    temp.as_file().sync_all()?;
    durable_replace(temp, path)
}

/// Whether `agy` and `grok` were found the way a start finds them (`acp_child::locate`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct CliFound {
    pub gemini: bool,
    pub grok: bool,
}

/// Why claude-codex cannot be started on this machine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ClaudeCodexLack {
    /// Only Windows has the launcher's native program.
    WindowsOnly,
    /// No `claude-codex.cmd` on the PATH has a native program beside it.
    NativeMissing,
}

/// What an ON boot knows of this machine beyond the switches, for the reasons the entry list gives (DESIGN-C3 §3.5,
/// C3a step 6). The caller (`trial_boot_script`) collects it; `boot_fields` only writes it down, so a test hands it in
/// and never depends on the PATH of the machine it runs on.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) struct BootFacts {
    /// The CLIs, on Windows. `None` (a Mac, whose login shell's PATH is not read yet at this point) leaves them out:
    /// the entry list takes them as there, and a start that finds none says so (`trial_agent_missing_*`).
    pub cli: Option<CliFound>,
    /// The test machine does not use a real Gemini (`test_profile::blocks_real_gemini`).
    pub blocks_real_gemini: bool,
    pub claude_codex: Option<ClaudeCodexLack>,
}

/// The boot value's `agents` (this boot's switches) and `available` (the ports this build has), for the
/// entry list (DESIGN-C3 §3.5). Only an ON boot has a boot value.
pub(super) fn boot_fields(switches: Switches, facts: BootFacts) -> String {
    // `agentCli` is left out when the CLIs were not asked (a Mac), and the entry list then takes them as there; an older
    // boot value has neither new field and is read the same way.
    let cli = facts.cli.map_or_else(String::new, |found| {
        format!(", agentCli: {{\"gemini\":{},\"grok\":{}}}", found.gemini, found.grok)
    });
    let lack = match facts.claude_codex {
        None => "",
        Some(ClaudeCodexLack::WindowsOnly) => ", claudeCodexLack: \"windowsOnly\"",
        Some(ClaudeCodexLack::NativeMissing) => ", claudeCodexLack: \"missing\"",
    };
    format!(
        ", agents: {}, available: {}{cli}{lack}, blocksRealGemini: {}",
        serde_json::to_string(&switches).unwrap_or_else(|_| "{}".into()),
        serde_json::to_string(&AVAILABLE).unwrap_or_else(|_| "[]".into()),
        facts.blocks_real_gemini,
    )
}

#[cfg(test)]
mod tests {
    use super::super::{trial::Trial, trial_boot_script};
    use super::*;
    use std::cell::Cell;

    const FLAG: &str = "agent-wire-trial.v1";

    fn on(dir: &Path) {
        fs::write(dir.join(FLAG), b"1\n").unwrap();
    }

    #[test]
    fn c3g_the_switches_are_read_only_by_an_on_boot_and_shown_only_then() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FILE), br#"{"gemini":true,"grok":false,"claude":true}"#).unwrap();
        fs::write(temp.path().join(FLAG), b"0\n").unwrap();
        let reads = Cell::new(0);
        let off = Trial::read_both(Ok(temp.path().to_owned()), super::super::trial::read_flag, |dir| {
            reads.set(reads.get() + 1);
            read(dir)
        });
        assert_eq!(reads.get(), 0, "an OFF boot does not open the switches");
        assert_eq!(off.agent_switches(), None);
        let json = serde_json::to_value(off.status()).unwrap();
        let mut keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["generation", "nextEnabled", "nextRevision", "readReason", "runningEnabled"]);
        assert!(off.set_agent(AgentKind::Gemini, true).is_err());
        assert_eq!(fs::read(temp.path().join(FILE)).unwrap(), br#"{"gemini":true,"grok":false,"claude":true}"#);

        on(temp.path());
        let boot = Trial::read_both(Ok(temp.path().to_owned()), super::super::trial::read_flag, |dir| {
            reads.set(reads.get() + 1);
            read(dir)
        });
        assert_eq!(reads.get(), 1);
        assert_eq!(boot.agent_switches(), Some(Switches { gemini: true, grok: false, claude: true, claude_codex: false }));
        assert_eq!(serde_json::to_value(boot.status()).unwrap()["agents"], serde_json::json!({
            "running": {"codex": true, "gemini": true, "grok": false, "claude": true},
            "next": {"gemini": true, "grok": false, "claude": true},
            "readReason": "read",
        }));
    }

    #[test]
    fn c3g_a_missing_broken_oversized_or_unknown_switch_file_turns_every_agent_off() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let missing = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert_eq!(missing.agent_switches(), Some(Switches::default()));
        assert_eq!(serde_json::to_value(missing.status()).unwrap()["agents"]["readReason"], "missing");
        let padded = format!("{{\"gemini\":true}}{}", " ".repeat(256));
        for (bytes, reason) in [
            (br#"{"gemini":true}"#.to_vec(), AgentsRead::Read),
            (br#"{"gemini":true,"codex":true}"#.to_vec(), AgentsRead::Invalid),
            (br#"{"gemini":true,"gemini":true}"#.to_vec(), AgentsRead::Invalid),
            (br#"{"gemini":"yes"}"#.to_vec(), AgentsRead::Invalid),
            (br#"{"gemini":true"#.to_vec(), AgentsRead::Invalid),
            (br#"[true]"#.to_vec(), AgentsRead::Invalid),
            (padded.into_bytes(), AgentsRead::Invalid),
        ] {
            fs::write(temp.path().join(FILE), &bytes).unwrap();
            let (switches, read_reason) = read(temp.path());
            assert_eq!(read_reason, reason, "{}", String::from_utf8_lossy(&bytes));
            assert_eq!(switches.gemini, reason == AgentsRead::Read);
            assert_eq!((switches.grok, switches.claude), (false, false));
        }
        // 256 bytes exactly are read.
        let exact = format!("{{\"grok\":true}}{}", " ".repeat(256 - 13));
        assert_eq!(exact.len(), 256);
        fs::write(temp.path().join(FILE), &exact).unwrap();
        assert_eq!(read(temp.path()), (Switches { grok: true, ..Switches::default() }, AgentsRead::Read));
        // A second name for the file is a link.
        fs::write(temp.path().join(FILE), br#"{"claude":true}"#).unwrap();
        fs::hard_link(temp.path().join(FILE), temp.path().join("second-name")).unwrap();
        assert_eq!(read(temp.path()), (Switches::default(), AgentsRead::Link));
    }

    #[test]
    fn c3g_a_switch_is_written_for_the_next_boot_only_and_codex_follows_the_trial() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let before: u64 = boot.status().next_revision().parse().unwrap();
        let status = boot.set_agent(AgentKind::Gemini, true).unwrap();
        assert_eq!(status.next_revision().parse::<u64>().unwrap(), before + 1);
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["agents"]["running"]["gemini"], false);
        assert_eq!(value["agents"]["next"], serde_json::json!({"gemini": true, "grok": false, "claude": false}));
        assert_eq!(fs::read_to_string(temp.path().join(FILE)).unwrap(), r#"{"gemini":true,"grok":false,"claude":false}"#);
        // A second switch keeps the first one's next value.
        boot.set_agent(AgentKind::Claude, true).unwrap();
        assert_eq!(boot.agent_switches(), Some(Switches::default()), "this boot keeps what it read");
        assert_eq!(boot.set_agent(AgentKind::Codex, false).err(), Some("trial_agent_follows_trial"));
        let next = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert_eq!(next.agent_switches(), Some(Switches { gemini: true, grok: false, claude: true, claude_codex: false }));
        assert!(!temp.path().read_dir().unwrap().any(|row| row.unwrap().file_name().to_string_lossy().starts_with(".agent-wire-agents-")));
    }

    #[test]
    fn c3g_an_unknown_write_result_leaves_the_next_value_unknown() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let result = boot.set_agent_with(AgentKind::Grok, true, |path, switches| {
            replace(path, switches)?;
            Err(io::Error::other("synthetic acknowledgement failure"))
        });
        assert_eq!(result.err(), Some("trial_setting_result_unknown"));
        assert!(serde_json::to_value(boot.status()).unwrap()["agents"]["next"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn c3g_the_switch_file_is_neither_read_nor_written_through_a_link() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let other = temp.path().join("other");
        fs::write(&other, br#"{"gemini":true}"#).unwrap();
        std::os::unix::fs::symlink(&other, temp.path().join(FILE)).unwrap();
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert_eq!(boot.agent_switches(), Some(Switches::default()));
        assert_eq!(serde_json::to_value(boot.status()).unwrap()["agents"]["readReason"], "link");
        assert_eq!(boot.set_agent(AgentKind::Gemini, false).err(), Some("trial_setting_result_unknown"));
        assert_eq!(fs::read(&other).unwrap(), br#"{"gemini":true}"#);
    }

    #[test]
    fn c3g_the_boot_value_names_this_boot_s_switches_and_the_ports_this_build_has() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        fs::write(temp.path().join(FILE), br#"{"grok":true}"#).unwrap();
        let trial = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let script = super::super::trial_boot_script_with(&trial, || BootFacts {
            cli: Some(CliFound { gemini: true, grok: true }), ..BootFacts::default()
        }).unwrap();
        assert!(script.contains(r#"agentCli: {"gemini":true,"grok":true}, blocksRealGemini: false"#), "{script}");
        assert!(script.contains(r#", agents: {"gemini":false,"grok":true,"claude":false}, available: ["codex","gemini","grok","claude","claude-codex"]"#), "{script}");
        fs::write(temp.path().join(FLAG), b"0\n").unwrap();
        assert!(trial_boot_script(&Trial::read_at_startup(Ok(temp.path().to_owned()))).is_none());
    }

    #[test]
    fn c3g_only_an_on_boot_declares_the_conversation_port() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(FLAG), b"0\n").unwrap();
        assert!(super::super::conversation_declaration(&Trial::read_at_startup(Ok(temp.path().to_owned()))).is_empty());
        on(temp.path());
        let declared = super::super::conversation_declaration(&Trial::read_at_startup(Ok(temp.path().to_owned())));
        assert_eq!(declared.iter().map(|row| (row.agent.as_str(), row.mode.as_str(), row.enabled)).collect::<Vec<_>>(),
            [("codex", "appServer", true), ("gemini", "acp", false), ("grok", "acp", false)]);
        assert_eq!(declared[0].tested_executable_version.as_deref(), Some(super::super::codex_port::VERIFIED_VERSION));
    }

    #[test]
    fn every_conversation_port_is_present_and_claude_s_two_default_to_off() {
        assert_eq!(AVAILABLE, AgentKind::ALL);
        assert!(!Switches::default().claude && !Switches::default().claude_codex);
    }

    #[test]
    fn claude_codex_has_its_own_switch_and_is_written_only_while_it_is_on() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let boot = Trial::read_at_startup(Ok(temp.path().to_owned()));
        boot.set_agent(AgentKind::ClaudeCodex, true).unwrap();
        assert_eq!(fs::read_to_string(temp.path().join(FILE)).unwrap(),
            r#"{"gemini":false,"grok":false,"claude":false,"claude-codex":true}"#);
        let next = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert_eq!(next.agent_switches(), Some(Switches { claude_codex: true, ..Switches::default() }));
        next.set_agent(AgentKind::ClaudeCodex, false).unwrap();
        assert_eq!(fs::read_to_string(temp.path().join(FILE)).unwrap(), r#"{"gemini":false,"grok":false,"claude":false}"#);
    }

    #[test]
    fn the_boot_value_says_why_this_machine_cannot_run_claude_codex() {
        for (lack, written) in [
            (ClaudeCodexLack::WindowsOnly, r#"claudeCodexLack: "windowsOnly""#),
            (ClaudeCodexLack::NativeMissing, r#"claudeCodexLack: "missing""#),
        ] {
            let fields = boot_fields(Switches::default(), BootFacts { claude_codex: Some(lack), ..BootFacts::default() });
            assert!(fields.contains(written), "{fields}");
        }
        assert!(!boot_fields(Switches::default(), BootFacts::default()).contains("claudeCodexLack"));
    }

    #[test]
    fn claude_is_declared_only_after_its_enabled_boot_and_reports_no_observed_executable() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let before = Trial::read_at_startup(Ok(temp.path().to_owned()));
        before.set_agent(AgentKind::Claude, true).unwrap();
        let ports = super::super::conversation_declaration(&before);
        assert_eq!(ports.iter().map(|p| p.agent.as_str()).collect::<Vec<_>>(), ["codex", "gemini", "grok"]);

        let after = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let ports = super::super::conversation_declaration(&after);
        assert_eq!(ports.iter().map(|p| (p.agent.as_str(), p.mode.as_str(), p.enabled)).collect::<Vec<_>>(), [
            ("codex", "appServer", true), ("gemini", "acp", false), ("grok", "acp", false),
            ("claude", "streamJson", true),
        ]);
        assert!(ports[3].executable_version.is_none());
        assert_eq!(ports[3].tested_executable_version.as_deref(), Some(super::super::claude_wire::VERIFIED_VERSION));
    }

    #[test]
    fn c3a_s6_the_declaration_carries_this_boot_s_switch_of_each_agent() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        fs::write(temp.path().join(FILE), br#"{"gemini":true}"#).unwrap();
        let declared = super::super::conversation_declaration(&Trial::read_at_startup(Ok(temp.path().to_owned())));
        assert_eq!(declared.iter().map(|row| (row.agent.as_str(), row.mode.as_str(), row.enabled)).collect::<Vec<_>>(),
            [("codex", "appServer", true), ("gemini", "acp", true), ("grok", "acp", false)]);
        assert_eq!(declared[1].tested_executable_version.as_deref(), Some(super::super::acp_port::VERIFIED_GEMINI));
        assert_eq!(declared[2].tested_executable_version.as_deref(), Some(super::super::acp_port::VERIFIED_GROK));
    }

    #[test]
    fn c3a_s6_the_boot_value_carries_the_facts_it_is_given_and_nothing_it_looks_up() {
        let temp = tempfile::tempdir().unwrap();
        on(temp.path());
        let trial = Trial::read_at_startup(Ok(temp.path().to_owned()));
        let cases = [
            (BootFacts { cli: Some(CliFound { gemini: false, grok: true }), blocks_real_gemini: false, claude_codex: None },
                r#"agentCli: {"gemini":false,"grok":true}"#, "blocksRealGemini: false"),
            (BootFacts { cli: Some(CliFound { gemini: true, grok: false }), blocks_real_gemini: true, claude_codex: None },
                r#"agentCli: {"gemini":true,"grok":false}"#, "blocksRealGemini: true"),
        ];
        for (facts, cli, blocked) in cases {
            let script = super::super::trial_boot_script_with(&trial, || facts).unwrap();
            assert!(script.contains(cli), "{script}");
            assert!(script.contains(blocked), "{script}");
        }
        // A Mac asks nothing of the CLIs: the field is left out, so the entry list takes them as there.
        let script = super::super::trial_boot_script_with(&trial, || BootFacts::default()).unwrap();
        assert!(!script.contains("agentCli"), "{script}");
        assert!(script.contains("blocksRealGemini: false"), "{script}");
        // The facts are asked for an ON boot only.
        fs::write(temp.path().join(FLAG), b"0\n").unwrap();
        let off = Trial::read_at_startup(Ok(temp.path().to_owned()));
        assert!(super::super::trial_boot_script_with(&off, || panic!("an OFF boot asks nothing")).is_none());
    }
}
