//! The agents a conversation can belong to, the slots their children are recorded under, and the
//! id each port gives a conversation (DESIGN-C3 §3.1, §3.2).
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;
use uuid::Uuid;

/// The longest session id an ACP agent or Claude may give (they are short strings in practice).
const MAX_SESSION_ID: usize = 256;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum AgentKind {
    Codex,
    Gemini,
    Grok,
    Claude,
    /// Claude Code pointed at Codex by the claude-codex launcher. It speaks Claude's port and keeps its own rows.
    #[serde(rename = "claude-codex")]
    ClaudeCodex,
}

impl AgentKind {
    pub(super) const ALL: [AgentKind; 5] =
        [AgentKind::Codex, AgentKind::Gemini, AgentKind::Grok, AgentKind::Claude, AgentKind::ClaudeCodex];

    /// The agents whose child speaks Claude's stream-json, so its rules of starting and stopping apply.
    pub(super) fn claude_port(self) -> bool {
        matches!(self, AgentKind::Claude | AgentKind::ClaudeCodex)
    }

    pub(super) fn name(self) -> &'static str {
        match self {
            AgentKind::Codex => "codex",
            AgentKind::Gemini => "gemini",
            AgentKind::Grok => "grok",
            AgentKind::Claude => "claude",
            AgentKind::ClaudeCodex => "claude-codex",
        }
    }

    fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }
}

/// Which child of an agent: the one its conversations share, or one per conversation.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(super) enum SlotKey {
    Shared,
    Conversation(Uuid),
}

/// Where a child is recorded. Written in the ledger as `codex` (shared) or `gemini:<uuid>`.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(super) struct ChildSlot {
    pub agent: AgentKind,
    pub key: SlotKey,
}

impl ChildSlot {
    /// The shared Codex app-server (the only child before C3).
    pub(super) const CODEX: ChildSlot = ChildSlot { agent: AgentKind::Codex, key: SlotKey::Shared };
}

impl fmt::Display for ChildSlot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.key {
            SlotKey::Shared => formatter.write_str(self.agent.name()),
            SlotKey::Conversation(id) => write!(formatter, "{}:{}", self.agent.name(), id.hyphenated()),
        }
    }
}

impl std::str::FromStr for ChildSlot {
    type Err = &'static str;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let (agent, key) = match text.split_once(':') {
            None => (text, SlotKey::Shared),
            Some((agent, written)) => {
                // Only the canonical spelling (lowercase, hyphenated) is accepted.
                let id = Uuid::try_parse(written).map_err(|_| "trial_store_slot_invalid")?;
                if id.is_nil() || id.hyphenated().to_string() != written {
                    return Err("trial_store_slot_invalid");
                }
                (agent, SlotKey::Conversation(id))
            }
        };
        let agent = AgentKind::from_name(agent).ok_or("trial_store_slot_invalid")?;
        Ok(Self { agent, key })
    }
}

impl Serialize for ChildSlot {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for ChildSlot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse().map_err(de::Error::custom)
    }
}

/// The id a port gave a conversation: Codex's thread, an ACP session or a Claude session.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(tag = "port", content = "id", rename_all = "lowercase")]
pub(super) enum SessionId {
    Codex(Uuid),
    Acp(String),
    Claude(String),
}

impl SessionId {
    /// The port's kind of id matches the agent, and the id itself is well formed.
    pub(super) fn fits(&self, agent: AgentKind) -> bool {
        match (self, agent) {
            (SessionId::Codex(id), AgentKind::Codex) => !id.is_nil(),
            (SessionId::Acp(id), AgentKind::Gemini | AgentKind::Grok)
            | (SessionId::Claude(id), AgentKind::Claude | AgentKind::ClaudeCodex) =>
                !id.is_empty() && id.len() <= MAX_SESSION_ID && !id.chars().any(char::is_control),
            _ => false,
        }
    }

    pub(super) fn codex(&self) -> Option<Uuid> {
        match self {
            SessionId::Codex(id) => Some(*id),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c3g_a_slot_is_written_as_its_agent_and_optional_conversation_and_read_back_only_in_that_spelling() {
        let conversation = Uuid::parse_str("0196aa31-73e8-4737-af66-7182dbd72bab").unwrap();
        let shared = ChildSlot::CODEX;
        let own = ChildSlot { agent: AgentKind::Gemini, key: SlotKey::Conversation(conversation) };
        assert_eq!(shared.to_string(), "codex");
        assert_eq!(own.to_string(), "gemini:0196aa31-73e8-4737-af66-7182dbd72bab");
        for slot in [shared, own, ChildSlot { agent: AgentKind::Claude, key: SlotKey::Shared }] {
            assert_eq!(slot.to_string().parse::<ChildSlot>(), Ok(slot));
        }
        for wrong in [
            "", "Codex", "pi", "codex:", "gemini:0196AA31-73E8-4737-AF66-7182DBD72BAB",
            "gemini:0196aa3173e84737af667182dbd72bab", "gemini:00000000-0000-0000-0000-000000000000",
            "gemini:0196aa31-73e8-4737-af66-7182dbd72bab:x",
        ] {
            assert!(wrong.parse::<ChildSlot>().is_err(), "{wrong}");
        }
        let map: std::collections::BTreeMap<ChildSlot, u8> = [(own, 1), (shared, 2)].into();
        let text = serde_json::to_string(&map).unwrap();
        assert_eq!(text, r#"{"codex":2,"gemini:0196aa31-73e8-4737-af66-7182dbd72bab":1}"#);
        assert_eq!(serde_json::from_str::<std::collections::BTreeMap<ChildSlot, u8>>(&text).unwrap(), map);
        assert!(serde_json::from_str::<std::collections::BTreeMap<ChildSlot, u8>>(r#"{"cursor":1}"#).is_err());
    }

    #[test]
    fn c3g_a_session_id_fits_only_its_own_agents() {
        let thread = Uuid::new_v4();
        assert!(SessionId::Codex(thread).fits(AgentKind::Codex));
        assert!(!SessionId::Codex(Uuid::nil()).fits(AgentKind::Codex));
        assert!(!SessionId::Codex(thread).fits(AgentKind::Gemini));
        assert!(SessionId::Acp("session-1".into()).fits(AgentKind::Gemini));
        assert!(SessionId::Acp("session-1".into()).fits(AgentKind::Grok));
        assert!(!SessionId::Acp("session-1".into()).fits(AgentKind::Claude));
        assert!(SessionId::Claude("session-1".into()).fits(AgentKind::Claude));
        assert!(!SessionId::Claude("session-1".into()).fits(AgentKind::Codex));
        assert!(SessionId::Claude("session-1".into()).fits(AgentKind::ClaudeCodex));
        assert!(!SessionId::Codex(thread).fits(AgentKind::ClaudeCodex));
        let own = ChildSlot { agent: AgentKind::ClaudeCodex, key: SlotKey::Conversation(Uuid::from_u128(1)) };
        assert_eq!(own.to_string(), "claude-codex:00000000-0000-0000-0000-000000000001");
        assert_eq!(own.to_string().parse::<ChildSlot>(), Ok(own));
        assert_eq!(serde_json::to_value(AgentKind::ClaudeCodex).unwrap(), "claude-codex");
        for wrong in [String::new(), "a\nb".into(), "x".repeat(MAX_SESSION_ID + 1)] {
            assert!(!SessionId::Acp(wrong.clone()).fits(AgentKind::Gemini));
            assert!(!SessionId::Claude(wrong).fits(AgentKind::Claude));
        }
        assert_eq!(
            serde_json::to_value(SessionId::Codex(thread)).unwrap(),
            serde_json::json!({"port": "codex", "id": thread}),
        );
        assert_eq!(SessionId::Codex(thread).codex(), Some(thread));
        assert_eq!(SessionId::Acp("s".into()).codex(), None);
    }
}
