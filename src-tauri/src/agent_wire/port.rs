//! The transport of each running conversation. Codex and ACP use JSON-RPC.
//! Claude uses its own stream-json frames and has no RPC dialect.

use super::rpc::Dialect;
use super::{acp_port, codex_port};

/// The Claude Code version the stream-json frames were checked with. It is here, not in `claude_wire.rs`,
/// because the standalone wire tests build this file without the Claude transport.
pub(super) const CLAUDE_VERIFIED_VERSION: &str = "2.1.357";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Port {
    Codex,
    Acp(acp_port::Agent),
    Claude,
}

impl Port {
    pub(super) fn is_codex(self) -> bool {
        match self {
            Self::Codex => true,
            Self::Acp(_) | Self::Claude => false,
        }
    }

    /// Whether the child's version is one this port was checked with (R2-025).
    pub(super) fn verified_version(self, version: Option<&str>) -> bool {
        match self {
            Port::Codex => codex_port::verified_version(version),
            Port::Acp(agent) => acp_port::verified_version(agent, version),
            Port::Claude => version == Some(CLAUDE_VERIFIED_VERSION),
        }
    }

    /// What this port's child speaks to `rpc.rs`.
    pub(super) fn dialect(self) -> Option<Dialect> {
        match self {
            Port::Codex => Some(Dialect::Codex),
            Port::Acp(agent) => Some(Dialect::Acp(agent)),
            Port::Claude => None,
        }
    }
}

/// Whether a request's reply is still taken after its caller stopped waiting (`rpc.rs`): the requests
/// of the connection's own port that change a conversation. Codex's are `codex_port`'s six; ACP's
/// (Gemini and Grok) are `session/new` and `session/load`. One port's list does not hold for the
/// other, and `session/prompt` is in neither (it has no limit of its own and is kept by `rpc.rs`).
pub(super) fn retained_after_timeout(dialect: Dialect, method: &str) -> bool {
    match dialect {
        Dialect::Codex => codex_port::RETAINED_AFTER_TIMEOUT.contains(&method),
        Dialect::Acp(_) => acp_port::RETAINED_AFTER_TIMEOUT.contains(&method),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c3g_the_codex_port_checks_its_version_and_keeps_its_six_requests() {
        assert!(Port::Codex.verified_version(Some(codex_port::VERIFIED_VERSION)));
        assert!(!Port::Codex.verified_version(Some("0.172.0")));
        for method in codex_port::RETAINED_AFTER_TIMEOUT {
            assert!(retained_after_timeout(Dialect::Codex, method), "{method}");
        }
        assert!(!retained_after_timeout(Dialect::Codex, "thread/loaded/list"));
        assert!(!retained_after_timeout(Dialect::Codex, "account/read"));
        assert!(!retained_after_timeout(Dialect::Codex, "session/prompt"));
    }

    #[test]
    fn c3a_s3_each_dialect_keeps_its_own_requests_and_no_other() {
        let acp = [Dialect::Acp(acp_port::Agent::Gemini), Dialect::Acp(acp_port::Agent::Grok)];
        for method in acp_port::RETAINED_AFTER_TIMEOUT {
            for dialect in acp {
                assert!(retained_after_timeout(dialect, method), "{dialect:?} {method}");
            }
            assert!(!retained_after_timeout(Dialect::Codex, method), "Codex {method}");
        }
        for method in codex_port::RETAINED_AFTER_TIMEOUT {
            assert!(retained_after_timeout(Dialect::Codex, method), "{method}");
            for dialect in acp {
                assert!(!retained_after_timeout(dialect, method), "{dialect:?} {method}");
            }
        }
        for dialect in [Dialect::Codex, acp[0], acp[1]] {
            for method in ["session/prompt", "session/cancel", "initialize", "account/read"] {
                assert!(!retained_after_timeout(dialect, method), "{dialect:?} {method}");
            }
        }
    }

    #[test]
    fn c3a_s3_an_acp_port_checks_the_version_of_its_agent_and_speaks_its_dialect() {
        let gemini = Port::Acp(acp_port::Agent::Gemini);
        let grok = Port::Acp(acp_port::Agent::Grok);
        assert!(gemini.verified_version(Some(acp_port::VERIFIED_GEMINI)));
        assert!(!gemini.verified_version(Some(acp_port::VERIFIED_GROK)));
        assert!(grok.verified_version(Some(acp_port::VERIFIED_GROK)));
        assert!(!grok.verified_version(Some(acp_port::VERIFIED_GEMINI)));
        assert!(!gemini.verified_version(None) && !grok.verified_version(None));
        assert!(!Port::Codex.verified_version(Some(acp_port::VERIFIED_GEMINI)));
        assert_eq!(Port::Codex.dialect(), Some(Dialect::Codex));
        assert_eq!(gemini.dialect(), Some(Dialect::Acp(acp_port::Agent::Gemini)));
        assert_eq!(grok.dialect(), Some(Dialect::Acp(acp_port::Agent::Grok)));
    }
}
