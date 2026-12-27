use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::pty::monitor::session_id_from_args;

use super::{command_leaf, sanitize_launch_env};

const CONFLICT_PREFIX: &str = "AGENT_SESSION_ALREADY_RUNNING:";

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(super) struct Conversation {
    pub kind: String,
    pub agent_session_id: String,
}

impl Conversation {
    pub fn new(kind: &str, agent_session_id: &str) -> Option<Self> {
        let kind = kind.to_ascii_lowercase();
        if !crate::commands::session_mapping::is_agent_session_kind(&kind)
            || agent_session_id.trim().is_empty()
        {
            return None;
        }
        Some(Self {
            kind,
            agent_session_id: agent_session_id.to_string(),
        })
    }
}

/// Pure extraction; use exactly the same env sanitization and argv parser as launch.
pub(super) fn requested_conversation(
    command: &str,
    args: &[String],
    env: &HashMap<String, String>,
) -> Option<Conversation> {
    if args
            .iter()
            .any(|arg| arg.eq_ignore_ascii_case("--fork-session"))
    {
        return None;
    }
    let mut sanitized = env.clone();
    sanitize_launch_env(&mut sanitized);
    if let Some(kind) = sanitized.get("MYCMUX_RESUME") {
        if let Some(id) = sanitized.get("MYCMUX_SESSION_ID") {
            if let Some(request) = Conversation::new(kind, id) {
                return Some(request);
            }
        }
    }
    // Lowercase before stripping extensions, including Windows .EXE/.CMD leaves.
    let lower_command = command.to_ascii_lowercase();
    let leaf = command_leaf(&lower_command);
    if !crate::commands::session_mapping::is_agent_session_kind(leaf) {
        return None;
    }
    let id = session_id_from_args(args, leaf == "codex")?;
    let kind = sanitized
        .get("MYCMUX_AGENT_KIND")
        .map(String::as_str)
        .unwrap_or(leaf);
    Conversation::new(kind, &id)
}

pub(super) struct Owner {
    pub session_id: String,
    pub conversation: Conversation,
    pub is_running: bool,
}

pub(super) fn metadata_conversation(
    kind: Option<&str>,
    agent_id: Option<&str>,
    claude_id: Option<&str>,
) -> Option<Conversation> {
    match kind {
        Some(kind) => {
            let id = agent_id.filter(|id| !id.trim().is_empty()).or_else(|| {
                if kind.eq_ignore_ascii_case("claude") {
                    claude_id
                } else {
                    None
                }
            })?;
            Conversation::new(kind, id)
        }
        None => Conversation::new("claude", claude_id?),
    }
}

// Selection seam for the recorded false-owner regression tests.
pub(super) fn owner_conversation(
    agent_running: bool,
    requested: Option<Conversation>,
    argv: Option<Conversation>,
    verified_hook: Option<Conversation>,
    metadata: Option<Conversation>,
    mapping: Option<Conversation>,
) -> Option<Conversation> {
    let _ = (metadata, mapping);
    if !agent_running { return None; }
    verified_hook.or(argv).or(requested)
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    kind: String,
    agent_session_id: String,
    owner_session_id: String,
}

#[derive(Default)]
struct Claims {
    owners: HashMap<Conversation, String>,
    revision: u64,
}
type ClaimTable = Mutex<Claims>;
static LAUNCH_CLAIMS: OnceLock<ClaimTable> = OnceLock::new();

/// Pure decision over a PTY snapshot and the claims held by pending creates.
fn find_conflict(
    request: &Conversation,
    requester: &str,
    owners: &[Owner],
    claims: &HashMap<Conversation, String>,
) -> Option<Conflict> {
    let owner = owners
        .iter()
        .find(|owner| {
            owner.is_running && owner.session_id != requester && owner.conversation == *request
        })
        .map(|owner| &owner.session_id)
        .or_else(|| claims.get(request).filter(|id| id.as_str() != requester))?;
    Some(Conflict {
        kind: request.kind.clone(),
        agent_session_id: request.agent_session_id.clone(),
        owner_session_id: owner.clone(),
    })
}

/// A revision validates the owner snapshot gathered outside the table lock.
/// The RAII claim survives all launch work and is released on every return path.
pub(super) struct LaunchClaim<'a> {
    table: &'a ClaimTable,
    conversation: Conversation,
    owns_claim: bool,
}

impl LaunchClaim<'static> {
    pub fn acquire(
        request: Conversation,
        requester: &str,
        owners: impl FnMut() -> Vec<Owner>,
    ) -> Result<Self, String> {
        acquire_claim(
            LAUNCH_CLAIMS.get_or_init(|| Mutex::new(Claims::default())),
            request,
            requester,
            owners,
        )
    }

    // Check the whole timestamp group against one snapshot. Temporarily claiming
    // one of two tied conversations could make the other look unique to a peer.
    pub fn acquire_recent_grok(
        groups: Vec<Vec<String>>,
        requester: &str,
        owners: impl FnMut() -> Vec<Owner>,
    ) -> Result<Option<(String, Self)>, String> {
        if groups.iter().all(Vec::is_empty) { return Ok(None); }
        let table = LAUNCH_CLAIMS.get_or_init(|| Mutex::new(Claims::default()));
        let (mut claims, live) = current_claims(table, owners)?;
        for group in groups {
            let mut free = group.into_iter()
                .map(|id| Conversation { kind: "grok".into(), agent_session_id: id })
                .filter(|request| find_conflict(request, requester, &live, &claims.owners).is_none());
            let Some(request) = free.next() else { continue };
            if free.any(|other| other != request) { return Ok(None); }
            let id = request.agent_session_id.clone();
            return Ok(Some((id, reserve_claim(table, &mut claims, request, requester))));
        }
        Ok(None)
    }
}

fn acquire_claim<'a>(
    table: &'a ClaimTable,
    request: Conversation,
    requester: &str,
    owners: impl FnMut() -> Vec<Owner>,
) -> Result<LaunchClaim<'a>, String> {
    let (mut claims, live) = current_claims(table, owners)?;
    if let Some(conflict) = find_conflict(&request, requester, &live, &claims.owners) {
        return Err(format!("{CONFLICT_PREFIX}{}", serde_json::to_string(&conflict).unwrap()));
    }
    Ok(reserve_claim(table, &mut claims, request, requester))
}

fn current_claims(
    table: &ClaimTable,
    mut owners: impl FnMut() -> Vec<Owner>,
) -> Result<(std::sync::MutexGuard<'_, Claims>, Vec<Owner>), String> {
    loop {
        let revision = table.lock()
            .map_err(|error| format!("Failed to lock launch claims: {error}"))?.revision;
        // PTY polling and mapping-file reads must never hold LAUNCH_CLAIMS.
        let live_owners = owners();
        let claims = table.lock()
            .map_err(|error| format!("Failed to lock launch claims: {error}"))?;
        if claims.revision != revision {
            // A create may have finished and released its claim since our
            // snapshot. Re-read its now-live PTY before allowing another resume.
            continue;
        }
        return Ok((claims, live_owners));
    }
}

fn reserve_claim<'a>(
    table: &'a ClaimTable,
    claims: &mut Claims,
    request: Conversation,
    requester: &str,
) -> LaunchClaim<'a> {
    let owns_claim = !claims.owners.contains_key(&request);
    if owns_claim {
        claims.owners.insert(request.clone(), requester.to_string());
        claims.revision = claims.revision.wrapping_add(1);
    }
    LaunchClaim { table, conversation: request, owns_claim }
}

impl Drop for LaunchClaim<'_> {
    fn drop(&mut self) {
        if self.owns_claim {
            let mut claims = self.table.lock().unwrap_or_else(|error| error.into_inner());
            claims.owners.remove(&self.conversation);
            claims.revision = claims.revision.wrapping_add(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGENT_ID: &str = "11111111-2222-3333-4444-555555555555";

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn resume_env(kind: &str) -> HashMap<String, String> {
        HashMap::from([
            ("MYCMUX_RESUME".to_string(), kind.to_string()),
            ("MYCMUX_SESSION_ID".to_string(), AGENT_ID.to_string()),
        ])
    }

    fn request(kind: &str) -> Conversation {
        Conversation::new(kind, AGENT_ID).unwrap()
    }

    #[test]
    fn extracts_only_legitimate_resume_env() {
        for kind in ["claude", "codex", "grok", "claude-codex"] {
            let env = resume_env(kind);
            assert_eq!(
                requested_conversation("bash", &[], &env),
                Some(request(kind))
            );
        }
        let mut env = resume_env("1");
        assert_eq!(requested_conversation("bash", &[], &env), None);
        env.insert("MYCMUX_RESUME".to_string(), "claude".to_string());
        env.insert("MYCMUX_SESSION_ID".to_string(), "  ".to_string());
        assert_eq!(requested_conversation("bash", &[], &env), None);
        env.remove("MYCMUX_SESSION_ID");
        assert_eq!(requested_conversation("bash", &[], &env), None);
        assert_eq!(requested_conversation("codex", &[], &HashMap::new()), None);
    }

    #[test]
    fn reuses_argv_parser_for_agent_leaves_and_excludes_all_fork_args() {
        for (command, kind) in [
            (r"C:\tools\CLAUDE.EXE", "claude"),
            ("/bin/CODEX", "codex"),
            ("grok.cmd", "grok"),
            ("claude-codex", "claude-codex"),
        ] {
            let argv = args(&["--resume", AGENT_ID]);
            assert_eq!(
                requested_conversation(command, &argv, &HashMap::new()),
                Some(request(kind))
            );
            let mut fork = argv;
            fork.extend(args(&["--session-id", AGENT_ID, "--fork-session"]));
            assert_eq!(
                requested_conversation(command, &fork, &HashMap::new()),
                None
            );
        }
        let positional = args(&["resume", AGENT_ID]);
        assert_eq!(
            requested_conversation("codex", &positional, &HashMap::new()),
            Some(request("codex"))
        );
        assert_eq!(
            requested_conversation("claude", &positional, &HashMap::new()),
            None
        );
        assert_eq!(
            requested_conversation("bash", &args(&["--resume", AGENT_ID]), &HashMap::new()),
            None
        );
        assert_eq!(
            requested_conversation("codex", &args(&["resume", "--last"]), &HashMap::new()),
            None
        );
        assert_eq!(
            requested_conversation(
                "claude",
                &args(&["--session-id", AGENT_ID]),
                &HashMap::new()
            ),
            Some(request("claude"))
        );
    }

    #[test]
    fn env_identity_has_priority_and_agent_kind_can_distinguish_hybrid() {
        assert_eq!(
            requested_conversation(
                "codex",
                &args(&["resume", AGENT_ID]),
                &resume_env("claude-codex")
            ),
            Some(request("claude-codex"))
        );
        let mut env = resume_env("claude-codex");
        env.remove("MYCMUX_RESUME");
        env.insert("MYCMUX_AGENT_KIND".to_string(), "claude-codex".to_string());
        assert_eq!(
            requested_conversation("claude", &args(&["--resume", AGENT_ID]), &env),
            Some(request("claude-codex"))
        );
    }

    #[test]
    fn owners_must_be_live_other_ptys_with_the_same_kind_and_id() {
        let mut owner = Owner {
            session_id: "owner".to_string(),
            conversation: request("CoDeX"),
            is_running: true,
        };
        let claims = HashMap::new();
        assert_eq!(
            find_conflict(
                &request("codex"),
                "requester",
                std::slice::from_ref(&owner),
                &claims
            )
            .unwrap()
            .owner_session_id,
            "owner"
        );
        assert!(find_conflict(
            &request("codex"),
            "owner",
            std::slice::from_ref(&owner),
            &claims
        )
        .is_none());
        assert!(find_conflict(
            &request("claude"),
            "requester",
            std::slice::from_ref(&owner),
            &claims
        )
        .is_none());
        owner.conversation = request("claude-codex");
        assert!(find_conflict(
            &request("claude"),
            "requester",
            std::slice::from_ref(&owner),
            &claims
        )
        .is_none());
        owner.conversation = Conversation::new("codex", "another-id").unwrap();
        assert!(find_conflict(
            &request("codex"),
            "requester",
            std::slice::from_ref(&owner),
            &claims
        )
        .is_none());
        owner.conversation = request("codex");
        owner.is_running = false;
        assert!(find_conflict(&request("codex"), "requester", &[owner], &claims).is_none());
        assert!(find_conflict(&request("codex"), "requester", &[], &claims).is_none());
    }

    #[test]
    fn launch_claim_blocks_second_create_and_preserves_own_id_reattach() {
        let table = Mutex::new(Claims::default());
        let first = acquire_claim(&table, request("codex"), "first", Vec::new).unwrap();
        let error = acquire_claim(&table, request("CODEX"), "second", Vec::new)
            .err()
            .unwrap();
        assert_eq!(error, format!("{CONFLICT_PREFIX}{{\"kind\":\"codex\",\"agentSessionId\":\"{AGENT_ID}\",\"ownerSessionId\":\"first\"}}"));
        drop(acquire_claim(&table, request("codex"), "first", Vec::new).unwrap());
        assert_eq!(table.lock().unwrap().owners.len(), 1);
        drop(first);
        assert!(table.lock().unwrap().owners.is_empty());
        assert!(acquire_claim(&table, request("codex"), "second", Vec::new).is_ok());
    }

    #[test]
    fn metadata_uses_tagged_ids_and_only_claude_has_the_legacy_fallback() {
        assert_eq!(
            metadata_conversation(Some("CODEX"), Some(AGENT_ID), Some("stale-claude")),
            Some(request("codex"))
        );
        assert_eq!(
            metadata_conversation(Some("CLAUDE"), None, Some(AGENT_ID)),
            Some(request("claude"))
        );
        assert_eq!(
            metadata_conversation(None, None, Some(AGENT_ID)),
            Some(request("claude"))
        );
        assert_eq!(
            metadata_conversation(Some("claude"), Some(""), Some(AGENT_ID)),
            Some(request("claude"))
        );
        assert_eq!(
            metadata_conversation(Some("claude-codex"), None, Some(AGENT_ID)),
            None
        );
        assert_eq!(
            metadata_conversation(Some("codex"), None, Some(AGENT_ID)),
            None
        );
        assert_eq!(metadata_conversation(None, Some(AGENT_ID), None), None);
    }

    #[test]
    fn a_second_thread_cannot_claim_the_pending_conversation() {
        let table = Mutex::new(Claims::default());
        let first = acquire_claim(&table, request("grok"), "first", Vec::new).unwrap();
        std::thread::scope(|scope| {
            let second =
                scope.spawn(|| acquire_claim(&table, request("grok"), "second", Vec::new).err());
            assert!(second.join().unwrap().unwrap().starts_with(CONFLICT_PREFIX));
        });
        drop(first);
        assert!(acquire_claim(&table, request("grok"), "second", Vec::new).is_ok());
    }

    #[test]
    fn stale_owner_snapshot_is_retried_after_a_claim_becomes_a_live_session() {
        let table = Mutex::new(Claims::default());
        let (snapshot_tx, snapshot_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let reads = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let table_ref = &table;
            let reads_ref = &reads;
            let second = scope.spawn(move || acquire_claim(table_ref, request("codex"), "second", || {
                if reads_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    snapshot_tx.send(()).unwrap();
                    resume_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
                    Vec::new() // Captured before first finished spawning.
                } else {
                    vec![Owner { session_id: "first".into(), conversation: request("codex"), is_running: true }]
                }
            }).err());
            snapshot_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
            assert!(table.try_lock().is_ok(), "owner enumeration must be outside the table lock");
            let first = acquire_claim(&table, request("codex"), "first", Vec::new).unwrap();
            drop(first); // Its PTY is live, but its pending claim has gone.
            resume_tx.send(()).unwrap();
            assert!(second.join().unwrap().unwrap().contains("first"));
        });
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn simultaneous_empty_snapshots_allow_only_one_pending_resume() {
        let table = Mutex::new(Claims::default());
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let attempts: Vec<_> = ["one", "two"].into_iter().map(|id| {
                let table = &table;
                let barrier = &barrier;
                scope.spawn(move || {
                    let mut first_read = true;
                    acquire_claim(table, request("grok"), id, || {
                        if first_read { first_read = false; barrier.wait(); }
                        Vec::new()
                    })
                })
            }).collect();
            let claims: Vec<_> = attempts.into_iter().map(|thread| thread.join().unwrap()).collect();
            assert_eq!(claims.iter().filter(|claim| claim.is_ok()).count(), 1);
            assert_eq!(claims.iter().filter(|claim| claim.is_err()).count(), 1);
        });
        assert!(table.lock().unwrap().owners.is_empty());
    }

    #[test]
    fn launch_claim_is_released_when_launch_returns_an_error() {
        fn failed_launch(table: &ClaimTable) -> Result<(), String> {
            let _claim = acquire_claim(table, request("claude"), "first", Vec::new)?;
            Err("spawn failed".to_string())
        }
        let table = Mutex::new(Claims::default());
        assert_eq!(failed_launch(&table), Err("spawn failed".to_string()));
        assert!(table.lock().unwrap().owners.is_empty());
        assert!(acquire_claim(&table, request("claude"), "next", Vec::new).is_ok());
    }
    #[test]
    fn si_t1_recorded_four_false_owner_pairs_do_not_block_eight_resumes() {
        let cases = [
            ("62c4208f-8866-4a6f-bcd9-0c74f12299e8", "8c30f328-bdfb-4d28-adc0-a4cbb06fd9b4"),
            ("2fd68859-592f-43ee-a2de-120355c251f2", "3af0998c-dd4d-4e21-a304-4160a6c8f715"),
            ("2fd68859-592f-43ee-a2de-120355c251f2", "4efaaf8b-16f3-4d16-a565-6e4ba1c3eb81"),
            ("182bd150-9bfa-4ef8-beff-ed63fa24b143", "0e6370c8-8839-431b-a3ca-8bf05d343e87"),
        ];
        for (actual, stolen) in cases {
            for _ in 0..2 {
                let actual = Conversation::new("claude", actual).unwrap();
                let stolen = Conversation::new("claude", stolen).unwrap();
                let selected = owner_conversation(true, Some(actual.clone()), Some(actual), None, Some(stolen.clone()), Some(stolen.clone()));
                let owners: Vec<_> = selected.into_iter().map(|conversation| Owner {
                    session_id: "false-owner".into(), conversation, is_running: true,
                }).collect();
                assert!(find_conflict(&stolen, "requester", &owners, &HashMap::new()).is_none());
            }
        }
    }

    #[test]
    fn si_t1_verified_hook_wins_over_frozen_argv_and_shell_is_not_an_owner() {
        let a = request("claude");
        let b = Conversation::new("claude", "new-session").unwrap();
        assert_eq!(owner_conversation(true, Some(a.clone()), Some(a.clone()), Some(b.clone()), None, None), Some(b));
        assert_eq!(owner_conversation(false, Some(a.clone()), Some(a.clone()), Some(a.clone()), Some(a.clone()), Some(a)), None);
    }

}
