//! Resume only the session this tab already owns. This module neither discovers
//! sessions in CLI files nor launches or stops processes. The caller authorizes
//! the window and placement before taking a snapshot and before using it.
use super::{
    claude_child::{self, Mode, Target},
    placement::Place,
    protocol,
    slots::{AgentKind, SessionId},
    store::Data,
    transcript,
};
use std::{
    io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const INVALID_SESSION: &str = "trial_claude_session_mismatch";

/// A snapshot for crossing an unlocked transcript read or a child handshake.
/// In particular, never take a replacement session from a second ledger read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Resume {
    agent: AgentKind,
    tab: Uuid,
    allocation: Uuid,
    account: Uuid,
    place: Place,
    session: Uuid,
    cwd: PathBuf,
    model: Option<String>,
    mode: Mode,
}

/// Check the original working directory, even if this drive has no canonical spelling.
pub(super) fn checked(data: &Data, tab: Uuid, cwd: &Path) -> Result<Resume, &'static str> {
    let resume = snapshot(data, tab, cwd)?;
    if data.children.contains_key(&claude_child::slot_of(resume.agent, tab)) {
        return Err(super::stop_unconfirmed(resume.agent));
    }
    Ok(resume)
}

pub(super) fn snapshot(data: &Data, tab: Uuid, cwd: &Path) -> Result<Resume, &'static str> {
    let agent = data.claude_port_agent(tab);
    if let Some(reason) = data.start_refusal(agent) {
        return Err(reason);
    }
    // A completed login switch changes the sender, not the conversation.
    // Bind the new subscription to the current generation. A prior sender
    // cannot answer a card, even when the tab and session stayed the same.
    let account = data.accounts.get(agent).account;
    if account.is_nil() {
        return Err("trial_account_switch_unconfirmed");
    }
    let row = data
        .conversations
        .get(&tab)
        .filter(|row| {
            !tab.is_nil()
                && row.tab == tab
                && row.agent == agent
                && !row.archived
                && !row.allocation.is_nil()
                && !row.account.is_nil()
        })
        .ok_or("trial_conversation_not_found")?;
    if !super::claude_startup::same_cwd(&row.cwd, cwd) {
        return Err("trial_claude_cwd_mismatch");
    }
    let Some(SessionId::Claude(raw)) = &row.session else { return Err(INVALID_SESSION) };
    let session = Uuid::try_parse(raw).map_err(|_| INVALID_SESSION)?;
    if session.is_nil() || session.to_string() != raw.as_str() {
        return Err(INVALID_SESSION);
    }
    // Match even an alternate UUID spelling in another row. Archived rows and
    // previous account generations may still own the same native session.
    if data.conversations.iter().any(|(key, other)| {
        *key != tab
            && (other.tab == tab
                || matches!(&other.session,
            Some(SessionId::Claude(id)) if Uuid::try_parse(id).ok() == Some(session)))
    }) {
        return Err("trial_session_owner_unconfirmed");
    }
    let mode = match row.preferences.mode {
        Some(protocol::Mode::Plan) => Mode::Plan,
        Some(protocol::Mode::Default) | None => Mode::default(),
    };
    Ok(Resume {
        agent,
        tab,
        allocation: row.allocation,
        account,
        place: row.place.clone(),
        session,
        cwd: row.cwd.clone(),
        model: row.preferences.model.clone(),
        mode,
    })
}

impl Resume {
    pub(super) fn agent(&self) -> AgentKind {
        self.agent
    }

    /// Identity only. The caller checks the active opening/lease separately.
    /// After reserve, our own child normally occupies the tab's slot.
    pub(super) fn check_current(&self, data: &Data) -> Result<(), &'static str> {
        if snapshot(data, self.tab, &self.cwd)? != *self {
            return Err("trial_conversation_reference_stale");
        }
        Ok(())
    }

    pub(super) fn target(&self) -> Target {
        Target {
            session: self.session,
            cwd: self.cwd.clone(),
            model: self.model.clone(),
            mode: self.mode,
            resume: true,
        }
    }

    /// Read outside the coordinator lock. Until full replay is available, keep
    /// these finished rows as the prefix of the live journal. A read error is
    /// distinct from zero rows. Neither warrants sending a prompt for history.
    pub(super) fn read_saved(&self, transcript_dir: &Path) -> io::Result<Vec<transcript::Entry>> {
        transcript::read_claude(transcript_dir, self.tab, 0)
    }
}

// The checks are repeated before a send, including after an async pipe wait.
// No command or socket creates a card owner. A local subscriber is bound to
// one accepted window document and the exact child generation it observed.
#[derive(Clone)]
pub(super) struct Subscriber {
    window: String,
    placement: super::PlacementRef,
    conversation: protocol::ConversationRef,
    operation: Uuid,
    snapshot: Resume,
}

impl Subscriber {
    pub(super) fn bind(
        owner: &super::Coordinator,
        window: &str,
        placement: super::PlacementRef,
        snapshot: &Resume,
        operation: Uuid,
        generation: Uuid,
    ) -> Result<Self, &'static str> {
        let subscriber = Self {
            window: window.to_owned(),
            placement,
            operation,
            snapshot: snapshot.clone(),
            conversation: protocol::ConversationRef {
                generation,
                subscription_id: Uuid::new_v4(),
                tab_id: snapshot.tab,
                thread_id: snapshot.session.to_string(),
            },
        };
        if !subscriber.current(owner) {
            return Err("trial_conversation_reference_stale");
        }
        Ok(subscriber)
    }

    pub(super) fn reference(&self) -> &protocol::ConversationRef {
        &self.conversation
    }

    pub(super) fn accepts(
        &self,
        window: &str,
        placement: super::PlacementRef,
        received: &protocol::ConversationRef,
    ) -> bool {
        self.window == window && self.placement == placement && received == &self.conversation
    }

    pub(super) fn current(&self, owner: &super::Coordinator) -> bool {
        if self.placement.generation != owner.0.generation {
            return false;
        }
        let state = owner.lock();
        let slot = claude_child::slot_of(self.snapshot.agent, self.snapshot.tab);
        if state.gate.refusal(self.snapshot.agent).is_some()
            || state.lifecycle.is_some()
            || state.close.is_some()
            || state.stopping.contains(&slot)
            || !state.placements.current(&self.window, self.placement)
            || state.placements.pane(&self.window, self.placement, &self.snapshot.place).is_none()
        {
            return false;
        }
        let Some(data) = state.store.as_ref().and_then(|s| s.view().ok()) else { return false };
        self.snapshot.check_current(data).is_ok()
            && data.children.get(&slot).is_some_and(|record| {
                record.operation == self.operation
                    && record.generation == self.conversation.generation
                    && matches!(record.phase,super::store::Phase::Observed{pid,birth} if pid>1 && birth>0)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        slots::ChildSlot,
        store::{ChildIntent, ClosedTab, Conversation, Phase, Store},
        transcript::Entry,
    };
    use super::*;

    fn saved(dir: &Path) -> (Data, Uuid, Uuid, PathBuf) {
        let cwd = dunce::canonicalize(dir).unwrap();
        let mut data = Store::open(dir).unwrap().view().unwrap().clone();
        let tab = Uuid::new_v4();
        let session = Uuid::from_u128(0xaaaa_aaaa_bbbb_4ccc_8ddd_eeee_eeee_eeee);
        let mut row = Conversation {
            tab,
            allocation: Uuid::new_v4(),
            place: Place { workspace_id: "w".into(), pane_id: "p".into() },
            cwd: cwd.clone(),
            preferences: Default::default(),
            agent: AgentKind::Claude,
            session: Some(SessionId::Claude(session.to_string())),
            draft: "unsent".into(),
            account: data.accounts.claude.account,
            archived: false,
            codex_home: None,
        };
        row.preferences.model = Some("sonnet".into());
        data.conversations.insert(tab, row);
        (data, tab, session, cwd)
    }

    fn child(phase: Phase) -> ChildIntent {
        ChildIntent {
            operation: Uuid::new_v4(),
            generation: Uuid::new_v4(),
            phase,
            targets: Vec::new(),
            boot_session: None,
        }
    }

    #[test]
    fn restoring_an_archived_tab_after_restart_resumes_its_original_session() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, session, cwd) = saved(dir.path());
        data.conversations.get_mut(&tab).unwrap().archived = true;
        data.closed_tabs.insert(tab, ClosedTab { display: None, window: "main".into(), tab, order: 1 });
        assert_eq!(checked(&data, tab, &cwd).unwrap_err(), "trial_conversation_not_found");
        let mut store = Store::open(dir.path()).unwrap();
        store
            .edit(|rows| {
                *rows = data;
                Ok(())
            })
            .unwrap();
        drop(store);
        let mut reopened = Store::open(dir.path()).unwrap();
        let place = Place { workspace_id: "w".into(), pane_id: "restored".into() };
        reopened.edit(|rows| rows.restore_closed("main", tab, 1, place)).unwrap();
        let rows = reopened.view().unwrap();
        let resume = checked(rows, tab, &cwd).unwrap();
        assert!(resume.read_saved(&reopened.transcript_dir()).unwrap().is_empty());
        let target = resume.target();
        assert_eq!((target.session, &target.cwd), (session, &cwd));
        assert_eq!(target.model.as_deref(), Some("sonnet"));
        assert_eq!(target.mode, Mode::Default);
        let args = target.args().unwrap();
        assert!(args.ends_with(&["--resume".to_owned(), session.to_string()]));
        assert!(!args.iter().any(|arg| arg == "--session-id"));
        assert!(rows.children.is_empty());
        assert_eq!(rows.conversations[&tab].draft, "unsent");
        assert!(!dir.path().join("pane-sessions").exists());
    }

    #[test]
    fn a_completed_login_change_keeps_the_same_session_but_invalidates_old_senders() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, _, cwd) = saved(dir.path());
        data.accounts.codex.switch_uncertain = true;
        data.accounts.gemini.switch_uncertain = true;
        let resume = checked(&data, tab, &cwd).unwrap();
        data.accounts.claude.switch_uncertain = true;
        assert_eq!(resume.check_current(&data), Err("trial_account_switch_unconfirmed"));
        data.accounts.claude.switch_uncertain = false;
        data.accounts.claude.account = Uuid::new_v4();
        let next = checked(&data, tab, &cwd).unwrap();
        assert_eq!(resume.check_current(&data), Err("trial_conversation_reference_stale"));
        assert_eq!(next.account, data.accounts.claude.account);
        assert_ne!(next.account, data.conversations[&tab].account);
        assert_eq!(next.check_current(&data), Ok(()));
        let args = next.target().args().unwrap();
        assert!(args.ends_with(&["--resume".to_owned(), resume.session.to_string()]));
        assert!(!args.iter().any(|arg| arg == "--session-id"));
        assert_eq!(data.conversations[&tab].draft, "unsent");
        data.accounts.claude.account = Uuid::nil();
        assert_eq!(checked(&data, tab, &cwd).unwrap_err(), "trial_account_switch_unconfirmed");
    }

    #[tokio::test]
    async fn refused_resume_after_switch_leaves_draft_and_history_and_never_sends_a_turn() {
        use super::super::{
            claude_tests::emit,
            claude_wire::{read_frame, Wire},
        };
        use serde_json::json;
        use tokio::io::{AsyncReadExt, BufReader};
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, session, cwd) = saved(dir.path());
        let transcripts = dir.path().join("copies");
        let done =
            vec![Entry::User { text: "original".into(), cut: false, item_id: None, cancelled: false, turn_id: None }, Entry::TurnEnd { status: "completed".into() }];
        transcript::append(&transcripts, tab, 0, &done).unwrap();
        let file = transcripts.join(transcript::file_name(tab, 0));
        let bytes = std::fs::read(&file).unwrap();
        data.accounts.claude.account = Uuid::new_v4();
        let resume = checked(&data, tab, &cwd).unwrap();
        assert_eq!(resume.read_saved(&transcripts).unwrap(), done);
        for (detail, code) in [
            ("No conversation found with session ID: synthetic", "trial_claude_resume_not_found"),
            ("Not logged in. Please run /login", "trial_claude_resume_login"),
            ("Unknown response for synthetic session", "trial_claude_resume_refused"),
        ] {
            let (pipe, kid) = tokio::io::duplex(65536);
            let (reader, writer) = tokio::io::split(pipe);
            let mut kid = BufReader::new(kid);
            let fake = async {
                let request = read_frame(&mut kid).await.unwrap();
                assert_eq!(request["request"]["subtype"], "initialize");
                emit(
                    &mut kid,
                    json!({"type":"result","subtype":"error_during_execution",
                    "is_error":true,"session_id":session,"errors":[detail]}),
                )
                .await;
            };
            let target = resume.target();
            assert!(target.resume && target.session == session);
            let (opened, ()) = tokio::join!(Wire::open(target, super::super::AgentKind::Claude, reader, writer, None), fake);
            assert_eq!(opened.err(), Some(code));
            let mut more = String::new();
            kid.read_to_string(&mut more).await.unwrap();
            assert!(more.is_empty());
            assert_eq!(data.conversations[&tab].draft, "unsent");
            assert_eq!(std::fs::read(&file).unwrap(), bytes);
            assert_eq!(resume.read_saved(&transcripts).unwrap(), done);
            assert_eq!(checked(&data, tab, &cwd).unwrap().target().session, session);
        }
    }

    #[test]
    fn a_wrong_agent_or_a_different_record_under_the_same_key_is_not_the_tab() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, _, cwd) = saved(dir.path());
        assert!(checked(&data, Uuid::new_v4(), &cwd).is_err());
        data.conversations.get_mut(&tab).unwrap().agent = AgentKind::Grok;
        assert!(checked(&data, tab, &cwd).is_err());
        let row = data.conversations.get_mut(&tab).unwrap();
        row.agent = AgentKind::Claude;
        row.tab = Uuid::new_v4();
        assert!(checked(&data, tab, &cwd).is_err());
    }

    #[test]
    fn no_missing_malformed_or_foreign_session_can_fall_back_to_a_new_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, id, cwd) = saved(dir.path());
        for invalid in [
            None,
            Some(SessionId::Acp(id.to_string())),
            Some(SessionId::Codex(id)),
            Some(SessionId::Claude("not-a-session".into())),
            Some(SessionId::Claude(Uuid::nil().to_string())),
            Some(SessionId::Claude(id.simple().to_string())),
            Some(SessionId::Claude(id.to_string().to_uppercase())),
        ] {
            data.conversations.get_mut(&tab).unwrap().session = invalid;
            assert_eq!(checked(&data, tab, &cwd).unwrap_err(), "trial_claude_session_mismatch");
        }
    }

    #[test]
    fn a_uuid_claimed_by_two_claude_tabs_is_ambiguous_even_after_close_or_switch() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, id, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        let other = Uuid::new_v4();
        let mut row = data.conversations[&tab].clone();
        row.tab = other;
        row.allocation = Uuid::new_v4();
        data.conversations.insert(other, row);
        assert_eq!(resume.check_current(&data), Err("trial_session_owner_unconfirmed"));
        let row = data.conversations.get_mut(&other).unwrap();
        row.session = Some(SessionId::Claude(id.to_string().to_uppercase()));
        row.archived = true;
        row.account = Uuid::new_v4();
        assert_eq!(checked(&data, tab, &cwd).unwrap_err(), "trial_session_owner_unconfirmed");
        let row = data.conversations.get_mut(&other).unwrap();
        row.agent = AgentKind::Codex;
        row.session = Some(SessionId::Codex(id));
        assert_eq!(resume.check_current(&data), Ok(()));
    }

    #[test]
    fn even_matching_relative_directories_are_refused_and_a_changed_cwd_is_never_substituted() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, _, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        assert_eq!(checked(&data, tab, &cwd.join("elsewhere")).unwrap_err(), "trial_claude_cwd_mismatch");
        data.conversations.get_mut(&tab).unwrap().cwd = PathBuf::from("relative");
        assert_eq!(resume.check_current(&data), Err("trial_claude_cwd_mismatch"));
        assert_eq!(checked(&data, tab, Path::new("relative")).unwrap_err(), "trial_claude_cwd_mismatch");
    }

    #[test]
    fn a_stale_read_cannot_follow_a_rebinding_or_a_change_of_target() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, _, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        data.conversations.get_mut(&tab).unwrap().draft.clear();
        assert_eq!(resume.check_current(&data), Ok(()));
        let changes: [fn(&mut Conversation); 5] = [
            |r| r.allocation = Uuid::new_v4(),
            |r| r.place.pane_id = "moved".into(),
            |r| r.session = Some(SessionId::Claude(Uuid::new_v4().to_string())),
            |r| r.preferences.model = None,
            |r| r.preferences.mode = Some(protocol::Mode::Plan),
        ];
        for change in changes {
            let mut altered = data.clone();
            change(altered.conversations.get_mut(&tab).unwrap());
            assert_eq!(resume.check_current(&altered), Err("trial_conversation_reference_stale"));
        }
    }

    #[test]
    fn an_existing_child_blocks_only_its_own_tab_and_no_record_is_touched() {
        let dir = tempfile::tempdir().unwrap();
        let (mut data, tab, _, cwd) = saved(dir.path());
        data.set_child(ChildSlot::CODEX, Some(child(Phase::Spawning)));
        data.set_child(claude_child::slot(Uuid::new_v4()), Some(child(Phase::Observed { pid: 42, birth: 9 })));
        let previous = checked(&data, tab, &cwd).unwrap();
        for phase in [Phase::Prepared, Phase::Spawning, Phase::Observed { pid: 43, birth: 12 }] {
            data.set_child(claude_child::slot(tab), Some(child(phase)));
            let before = data.children.clone();
            assert_eq!(checked(&data, tab, &cwd).unwrap_err(), "trial_conversation_stop_unconfirmed_claude");
            // Identity can still be rechecked after the caller reserves its own slot.
            assert_eq!(previous.check_current(&data), Ok(()));
            assert_eq!(data.children, before);
        }
    }

    #[test]
    fn only_this_tab_and_link_are_read_and_an_unfinished_tail_is_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let (data, tab, id, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        let transcripts = dir.path().join("copies");
        let ended = Entry::TurnEnd { status: "completed".into() };
        transcript::append(&transcripts, id, 0, std::slice::from_ref(&ended)).unwrap();
        transcript::append(&transcripts, tab, 1, std::slice::from_ref(&ended)).unwrap();
        assert!(resume.read_saved(&transcripts).unwrap().is_empty());
        let done = vec![Entry::User { text: "hello".into(), cut: false, item_id: None, cancelled: false, turn_id: None }, ended];
        transcript::append(&transcripts, tab, 0, &done).unwrap();
        let path = transcripts.join(transcript::file_name(tab, 0));
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice(b"{\"kind\":\"agent\",\"text\":\"incomplete\"}\n{\"kind\":");
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(resume.read_saved(&transcripts).unwrap(), done);
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn broken_saved_rows_are_distinct_from_an_absent_copy() {
        let dir = tempfile::tempdir().unwrap();
        let (data, tab, _, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        let transcripts = dir.path().join("copies");
        std::fs::create_dir(&transcripts).unwrap();
        let path = transcripts.join(transcript::file_name(tab, 0));
        std::fs::write(path, b"broken\n{\"kind\":\"turnEnd\",\"status\":\"completed\"}\n").unwrap();
        assert_eq!(resume.read_saved(&transcripts).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn a_shrunk_copy_keeps_its_marker_and_the_end_of_the_latest_turn() {
        let dir = tempfile::tempdir().unwrap();
        let (data, tab, _, cwd) = saved(dir.path());
        let resume = checked(&data, tab, &cwd).unwrap();
        let transcripts = dir.path().join("copies");
        let ended = Entry::TurnEnd { status: "completed".into() };
        let mut rows = vec![Entry::Agent { text: "x".repeat(500 * 1024), cut: false, turn_id: None, item_id: None }; 9];
        rows.push(ended.clone());
        transcript::append(&transcripts, tab, 0, &rows).unwrap();
        let saved = resume.read_saved(&transcripts).unwrap();
        assert_eq!(saved.first(), Some(&Entry::Omitted));
        assert_eq!(saved.last(), Some(&ended));
        let size = std::fs::metadata(transcripts.join(transcript::file_name(tab, 0))).unwrap().len();
        assert!(size <= transcript::SHRUNK_BYTES);
    }

    #[test]
    fn a_card_is_bound_to_one_owner_and_an_observed_child_across_layout_or_account_changes() {
        use super::super::tree_stop::fake::FakeProcesses;
        let dir = tempfile::tempdir().unwrap();
        let (data, tab, _, cwd) = saved(dir.path());
        let saved = checked(&data, tab, &cwd).unwrap();
        let mut ledger = Store::open(dir.path()).unwrap();
        ledger
            .edit(|rows| {
                *rows = data;
                Ok(())
            })
            .unwrap();
        drop(ledger);
        let processes = std::sync::Arc::new(FakeProcesses::default());
        let owner = super::super::claude_tests::boot(dir.path(), &processes);
        let mut row = child(Phase::Observed { pid: 31, birth: 5 });
        let slot = claude_child::slot(tab);
        let place = {
            let mut state = owner.lock();
            state
                .store
                .as_mut()
                .unwrap()
                .edit(|current| {
                    current.set_child(slot, Some(row.clone()));
                    Ok(())
                })
                .unwrap();
            let layout = crate::window_registry::WindowFragment {
                window_label: "main".into(),
                workspaces: vec![serde_json::json!({"id":"w","name":"work",
                    "panes":[{"pane_id":"p","cwd":cwd,"tabs":[]} ]})],
                ..Default::default()
            };
            state.placements.accept(&layout, "local", 1);
            state.placements.reference("main", "local", 1, owner.0.generation).unwrap()
        };
        let watcher = Subscriber::bind(&owner, "main", place, &saved, row.operation, row.generation).unwrap();
        let original = watcher.reference();
        assert!(watcher.accepts("main", place, original));
        assert!(!watcher.accepts("socket", place, original));
        assert!(!watcher.accepts("other", place, original));
        let mut stale = original.clone();
        stale.subscription_id = Uuid::new_v4();
        assert!(!watcher.accepts("main", place, &stale));
        let mut changed = place;
        changed.generation = Uuid::new_v4();
        assert!(Subscriber::bind(&owner, "main", changed, &saved, row.operation, row.generation).is_err());
        // Resetting the independent Codex connection cannot disturb this subscriber.
        owner.lock().direct.reset_codex();
        assert!(watcher.current(&owner));
        let update = |row: ChildIntent| {
            owner
                .lock()
                .store
                .as_mut()
                .unwrap()
                .edit(|rows| {
                    rows.set_child(slot, Some(row));
                    Ok(())
                })
                .unwrap();
        };
        row.phase = Phase::Spawning;
        update(row.clone());
        assert!(!watcher.current(&owner));
        row.phase = Phase::Observed { pid: 31, birth: 5 };
        update(row.clone());
        assert!(watcher.current(&owner));
        let mut replacement = row.clone();
        replacement.operation = Uuid::new_v4();
        update(replacement);
        assert!(!watcher.current(&owner));
        update(row);
        owner
            .lock()
            .store
            .as_mut()
            .unwrap()
            .edit(|rows| {
                rows.accounts.claude.account = Uuid::new_v4();
                Ok(())
            })
            .unwrap();
        assert!(!watcher.current(&owner));
        owner
            .lock()
            .store
            .as_mut()
            .unwrap()
            .edit(|rows| {
                rows.accounts.claude.account = saved.account;
                Ok(())
            })
            .unwrap();
        assert!(watcher.current(&owner));
        owner.lock().placements.invalidate("main");
        assert!(!watcher.current(&owner));
    }
}
