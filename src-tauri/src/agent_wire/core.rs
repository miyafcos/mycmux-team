//! Standalone wire core. The application registers the entry points separately.
#[path = "acp_port.rs"]
mod acp_port;
#[path = "codex_port.rs"]
mod codex_port;
#[path = "port.rs"]
mod port;
#[path = "codex_schema.rs"]
pub(crate) mod codex_schema;
#[path = "journal.rs"]
pub(crate) mod journal;
#[path = "protocol.rs"]
pub(crate) mod protocol;
#[path = "rpc.rs"]
pub(crate) mod rpc;

#[path = "child_env.rs"]
pub(crate) mod child_env;
#[path = "history.rs"]
pub(crate) mod history;
#[path = "interactions.rs"]
pub(crate) mod interactions;
#[path = "ownership.rs"]
pub(crate) mod ownership;
#[path = "recovery.rs"]
pub(crate) mod recovery;
#[path = "turn.rs"]
pub(crate) mod turn;
#[path = "durable.rs"]
mod durable;
