use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::Connection;

use crate::livebrief::{
    semantic_question_excerpt, LiveBriefService, PendingInputKind, SemanticEventEnvelope, SemanticEventKind,
};
use crate::pty::{manager::SessionManager, monitor::{new_metadata_store, MetadataStore}};
use crate::session_state::{Activity, Health, Lifecycle, UiSessionState};
use crate::status_feed::{FeedSession, SessionStatus};

use super::model::{
    AttentionCard, AttentionKind, CardState, EvidenceRef, PrimaryAction, ReplyRoute,
    ResolutionPredicate, SessionRef, Severity, Waiting,
};
use super::rules::{
    evaluate, evaluate_resolutions, AttentionInput, AttentionObservation, AttentionSnapshot,
    ObservationKind,
};
use super::{store, AttentionDatabase, PreviousObservations};

fn observation(kind: AttentionKind) -> AttentionObservation {
    let key = format!("{}:case", kind.as_str());
    AttentionObservation {
        key: key.clone(),
        fingerprint: key.clone(),
        kind: ObservationKind::Attention(kind),
        workorder_id: None,
        session: Some(SessionRef::Pty {
            pty_session_id: "pty-a".into(),
        }),
        why_now: "now".into(),
        impact: "impact".into(),
        evidence: vec![EvidenceRef {
            source: "test".into(),
            kind: "event".into(),
            ref_id: "event-a".into(),
            detail: "evidence".into(),
        }],
        primary_action: Some(PrimaryAction::OpenSession {
            session: SessionRef::Pty {
                pty_session_id: "pty-a".into(),
            },
        }),
        reply_route: ReplyRoute::Session {
            session: SessionRef::Pty {
                pty_session_id: "pty-a".into(),
            },
        },
        resolution_predicate: ResolutionPredicate::ObservationMissing {
            observation_key: key,
        },
    }
}

fn input(observation: AttentionObservation) -> AttentionInput {
    let mut observations = BTreeMap::new();
    observations.insert(observation.key.clone(), observation);
    AttentionInput {
        previous: AttentionSnapshot::default(),
        current: AttentionSnapshot {
            observations,
            active_workorders: BTreeSet::new(),
        },
        existing_cards: Vec::new(),
        tracked_pty_sessions: BTreeSet::from(["pty-a".to_owned()]),
        now: 100,
    }
}

fn card(kind: AttentionKind, fingerprint: &str, workorder_id: Option<&str>) -> AttentionCard {
    let mut observation = observation(kind);
    observation.fingerprint = fingerprint.into();
    observation.workorder_id = workorder_id.map(str::to_owned);
    observation.session = None;
    observation.primary_action = Some(PrimaryAction::ReviewConflict {
        workorder_id: workorder_id.unwrap_or("workorder-a").into(),
    });
    observation.reply_route = ReplyRoute::WorkOrder {
        workorder_id: workorder_id.unwrap_or("workorder-a").into(),
    };
    observation.resolution_predicate = ResolutionPredicate::WorkOrderInactive {
        workorder_id: workorder_id.unwrap_or("workorder-a").into(),
    };
    let mut value = input(observation);
    value.tracked_pty_sessions.clear();
    evaluate(&value)
        .pop()
        .expect("workorder observation qualifies")
        .card
}

#[test]
fn all_four_qualification_conditions_are_required() {
    let base = observation(AttentionKind::AgentAsked);
    let mut no_transition = input(base.clone());
    no_transition.previous = no_transition.current.clone();
    assert!(evaluate(&no_transition).is_empty());

    let mut no_action = input(base.clone());
    no_action
        .current
        .observations
        .values_mut()
        .next()
        .unwrap()
        .primary_action = None;
    assert!(evaluate(&no_action).is_empty());

    let mut no_evidence = input(base.clone());
    no_evidence
        .current
        .observations
        .values_mut()
        .next()
        .unwrap()
        .evidence
        .clear();
    assert!(evaluate(&no_evidence).is_empty());

    let mut untracked = input(base);
    untracked.tracked_pty_sessions.clear();
    assert!(evaluate(&untracked).is_empty());
}

#[test]
fn eight_silent_conditions_are_explicitly_ignored() {
    let silent = [
        ObservationKind::ToolProgress,
        ObservationKind::IntermediateTestPassed,
        ObservationKind::RepeatedError,
        ObservationKind::NoActionReport,
        ObservationKind::UnsupportedInference,
        ObservationKind::UnrelatedObservation,
        ObservationKind::DuplicateCause,
        ObservationKind::LongRunning,
    ];
    for kind in silent {
        let mut item = observation(AttentionKind::AgentAsked);
        item.kind = kind;
        assert!(evaluate(&input(item)).is_empty());
    }
}

#[test]
fn all_ten_native_attention_kinds_produce_the_adr_axes() {
    let kinds = [
        AttentionKind::AgentAsked,
        AttentionKind::WorkStopped,
        AttentionKind::ReportsComplete,
        AttentionKind::CompletionWithoutTests,
        AttentionKind::BudgetReached,
        AttentionKind::OutOfScopeWrite,
        AttentionKind::ConflictDetected,
        AttentionKind::GoalReached,
        AttentionKind::NextItemReady,
        AttentionKind::WorkOrderStalled,
    ];
    for kind in kinds {
        let actual = evaluate(&input(observation(kind)));
        assert_eq!(actual.len(), 1, "{kind:?}");
        assert_eq!(actual[0].card.kind, kind);
        assert_eq!(
            (actual[0].card.waiting, actual[0].card.severity),
            kind.native_axes().unwrap()
        );
        assert_eq!(actual[0].card.actor, None);
        assert_eq!(actual[0].card.freshness, None);
    }
}

#[test]
fn repeated_fingerprint_upserts_in_place() {
    let conn = Connection::open_in_memory().unwrap();
    let first = card(AttentionKind::AgentAsked, "same-cause", Some("workorder-a"));
    store::upsert(&conn, &first).unwrap();
    let mut second = first.clone();
    second.source_rank = Some(2);
    second.why_now = "updated".into();
    second.last_seen_at = 101;
    store::upsert(&conn, &second).unwrap();
    let cards = store::list_all_cards(&conn).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].revision, 2);
    assert_eq!(cards[0].source_rank, Some(2));
    assert_eq!(cards[0].waiting, Waiting::Human);
    assert_eq!(cards[0].severity, Severity::Blocking);
    assert_eq!(cards[0].why_now, "updated");
}

#[test]
fn stopped_session_revision_updates_the_existing_cause_card() {
    let conn = Connection::open_in_memory().unwrap();
    let mut first = observation(AttentionKind::WorkStopped);
    first.key = "work-stopped:pty-a:1".into();
    first.fingerprint = "work-stopped:pty-a".into();
    first.resolution_predicate = ResolutionPredicate::ObservationMissing {
        observation_key: first.key.clone(),
    };
    first.evidence[0].ref_id = "pty-a:1".into();
    let mut first_input = input(first);
    first_input.now = 100;
    store::apply_with_connection(&conn, &first_input, true).unwrap();
    let first_card = store::list_open_cards(&conn).unwrap().pop().unwrap();

    let mut second = observation(AttentionKind::WorkStopped);
    second.key = "work-stopped:pty-a:2".into();
    second.fingerprint = "work-stopped:pty-a".into();
    second.resolution_predicate = ResolutionPredicate::ObservationMissing {
        observation_key: second.key.clone(),
    };
    second.evidence[0].ref_id = "pty-a:2".into();
    let mut second_input = input(second);
    second_input.existing_cards = store::list_all_cards(&conn).unwrap();
    second_input.now = 200;
    store::apply_with_connection(&conn, &second_input, true).unwrap();

    let cards = store::list_open_cards(&conn).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].id, first_card.id);
    assert_eq!(cards[0].first_seen_at, first_card.first_seen_at);
    assert_eq!(cards[0].last_seen_at, 200);
}

#[test]
fn last_seen_at_uses_service_time_not_evidence_content() {
    let mut numeric_evidence = observation(AttentionKind::AgentAsked);
    numeric_evidence.evidence[0].ref_id = "prompt:999999999999".into();
    let mut numeric_input = input(numeric_evidence);
    numeric_input.now = 1_700_000_000_000;

    let mut opaque_evidence = observation(AttentionKind::AgentAsked);
    opaque_evidence.evidence[0].ref_id = "prompt:opaque-value".into();
    let mut opaque_input = input(opaque_evidence);
    opaque_input.now = 1_700_000_000_000;

    let numeric_card = evaluate(&numeric_input).pop().unwrap().card;
    let opaque_card = evaluate(&opaque_input).pop().unwrap().card;
    assert_eq!(numeric_card.last_seen_at, numeric_input.now);
    assert_eq!(opaque_card.last_seen_at, opaque_input.now);
    assert_eq!(numeric_card.last_seen_at, opaque_card.last_seen_at);
}

#[test]
fn four_open_cards_bundle_to_one_stalled_card() {
    let conn = Connection::open_in_memory().unwrap();
    for index in 0..4 {
        store::upsert(
            &conn,
            &card(
                AttentionKind::AgentAsked,
                &format!("cause-{index}"),
                Some("workorder-a"),
            ),
        )
        .unwrap();
    }
    let empty = AttentionInput {
        previous: AttentionSnapshot::default(),
        current: AttentionSnapshot::default(),
        existing_cards: Vec::new(),
        tracked_pty_sessions: BTreeSet::new(),
        now: 200,
    };
    store::apply_with_connection(&conn, &empty, true).unwrap();
    let cards = store::list_all_cards(&conn).unwrap();
    assert!(cards.iter().filter(|card| card.state == CardState::Bundled).all(|card| card.last_seen_at == 100));
    assert_eq!(
        cards
            .iter()
            .filter(|item| item.state == CardState::Bundled)
            .count(),
        4
    );
    assert_eq!(
        cards
            .iter()
            .filter(|item| item.state == CardState::Open
                && item.kind == AttentionKind::WorkOrderStalled)
            .count(),
        1
    );
    let stalled = cards
        .iter()
        .find(|item| item.state == CardState::Open && item.kind == AttentionKind::WorkOrderStalled)
        .unwrap();
    assert_eq!(stalled.waiting, Waiting::Work);
    assert_eq!(stalled.severity, Severity::Warning);
}

#[test]
fn resolution_evaluation_is_pure_and_deterministic() {
    let item = card(
        AttentionKind::AgentAsked,
        "resolved-cause",
        Some("workorder-a"),
    );
    let input = AttentionInput {
        previous: AttentionSnapshot::default(),
        current: AttentionSnapshot::default(),
        existing_cards: vec![item],
        tracked_pty_sessions: BTreeSet::new(),
        now: 100,
    };
    assert_eq!(evaluate_resolutions(&input), evaluate_resolutions(&input));
}

#[test]
fn unavailable_primary_action_never_becomes_a_card() {
    let mut item = observation(AttentionKind::AgentAsked);
    item.primary_action = None;
    assert!(evaluate(&input(item)).is_empty());
}

#[test]
fn disabled_cards_do_not_create_or_update_until_reenabled() {
    let conn = Connection::open_in_memory().unwrap();
    let item = observation(AttentionKind::AgentAsked);
    let input = input(item);

    let disabled = store::apply_with_connection(&conn, &input, false).unwrap();
    assert!(!disabled.changed);
    assert!(disabled.cards.is_empty());
    store::init_for_test(&conn).unwrap();
    assert!(store::list_all_cards(&conn).unwrap().is_empty());

    let enabled = store::apply_with_connection(&conn, &input, true).unwrap();
    assert!(enabled.changed);
    assert_eq!(enabled.cards.len(), 1);
}

#[test]
fn disabled_worker_exits_before_opening_attention_tables_or_building_a_snapshot() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE autonomy_settings(key TEXT PRIMARY KEY, value TEXT); \
        INSERT INTO autonomy_settings VALUES ('attention_cards', 'off');",
    )
    .unwrap();
    let database = std::sync::Mutex::new(AttentionDatabase {
        connection: Some(conn),
        ..Default::default()
    });
    let livebrief = crate::livebrief::LiveBriefService::new(
        std::sync::Arc::new(crate::pty::manager::SessionManager::new()),
        crate::pty::monitor::new_metadata_store(),
    );
    let (_, result) = super::evaluate_transition(
        PreviousObservations::default(),
        BTreeMap::new(),
        livebrief,
        &database,
        std::time::Instant::now(),
    )
    .unwrap();
    assert!(result.is_none());
    let guard = database.lock().unwrap();
    let table_count: usize = guard
        .connection
        .as_ref()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name LIKE 'attention_%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(table_count, 0);
}

fn feed(id: &str, epoch: Option<u64>, revision: u64, lifecycle: Lifecycle) -> FeedSession {
    FeedSession {
        session_id: id.into(), session_revision: revision,
        status: SessionStatus {
            hook_turn_active_at: None,
            seat: None,
            session_epoch: epoch, lifecycle, activity: Activity::Idle,
            attention: Default::default(), health: Health::Fresh, process: None,
            last_evidence_at: 0, last_monitor_at: 0, last_output_at: 0, ui_state: UiSessionState::Idle,
        },
    }
}

const IDLE_PANE: &str = "attention-idle-pane";
const IDLE_QUESTION: &str = "Can the parked sweep pick up this question?";

struct IdlePane {
    manager: Arc<SessionManager>,
    metadata: MetadataStore,
    service: LiveBriefService,
    database: Mutex<AttentionDatabase>,
    transcript: PathBuf,
    epoch: u64,
}

impl IdlePane {
    fn new(home: &Path) -> Self {
        let manager = Arc::new(SessionManager::new());
        let metadata = new_metadata_store();
        manager.install_fixture_owner(IDLE_PANE, 11, Duration::from_secs(60), metadata.clone());
        let epoch = manager.session_observation(IDLE_PANE).unwrap().0;
        let codex_root = crate::ailog::codex_root().unwrap();
        assert!(codex_root.starts_with(home));
        std::fs::create_dir_all(&codex_root).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let transcript = codex_root.join(format!("rollout-{id}.jsonl"));
        std::fs::File::create(&transcript).unwrap();
        crate::commands::session_mapping::write_session_mapping_file(IDLE_PANE, "codex", &id).unwrap();
        let conn = crate::workorder::writer(&home.join("workorders.db")).unwrap();
        store::init_for_test(&conn).unwrap();
        store::set_tracked(&conn, IDLE_PANE, true, 100).unwrap();
        let service = LiveBriefService::new(manager.clone(), metadata.clone());
        Self {
            manager,
            metadata,
            service,
            database: Mutex::new(AttentionDatabase {
                connection: Some(conn),
                ..Default::default()
            }),
            transcript,
            epoch,
        }
    }

    fn append(&self, data: serde_json::Value) {
        let mut file = std::fs::OpenOptions::new().append(true).open(&self.transcript).unwrap();
        writeln!(file, "{data}").unwrap();
    }

    fn user_message(&self, message: &str) {
        self.append(serde_json::json!({"type":"event_msg", "payload":{"type":"user_message", "message":message}}));
    }

    fn ask_question(&self) {
        let arguments = serde_json::json!({"question":IDLE_QUESTION, "options":["yes", "no"]}).to_string();
        self.append(serde_json::json!({"type":"response_item", "payload":{
            "type":"function_call", "call_id":"idle-question", "name":"request_user_input", "arguments":arguments,
        }}));
    }

    fn set_attention_enabled(&self, enabled: bool) {
        let mut database = self.database.lock().unwrap();
        database
            .set_settings(
                crate::workorder::AutonomySettingsPatch {
                    attention_cards: Some(enabled),
                    auto_advance: None,
                },
                100,
                &self.service,
                || vec![feed(IDLE_PANE, Some(self.epoch), 1, Lifecycle::Alive)],
            )
            .unwrap();
    }

    fn baseline(&self) -> PreviousObservations {
        let initial = feed(IDLE_PANE, Some(self.epoch), 1, Lifecycle::Alive);
        super::capture_baseline(&super::sessions_by_id(vec![initial]), &self.service, &mut self.database.lock().unwrap()).unwrap()
    }

    fn evaluate(&self, previous: PreviousObservations, revision: u64, lifecycle: Lifecycle) -> (PreviousObservations, store::EvaluationResult) {
        self.evaluate_at(previous, revision, lifecycle, std::time::Instant::now())
    }

    fn evaluate_at(
        &self,
        previous: PreviousObservations,
        revision: u64,
        lifecycle: Lifecycle,
        changed_at: std::time::Instant,
    ) -> (PreviousObservations, store::EvaluationResult) {
        let statuses =
            super::sessions_by_id(vec![feed(IDLE_PANE, Some(self.epoch), revision, lifecycle)]);
        let (current, result) = super::evaluate_transition(
            previous,
            statuses,
            self.service.clone(),
            &self.database,
            changed_at,
        )
        .unwrap();
        (current, result.unwrap())
    }
}

#[test]
fn an_idle_sweep_ingests_the_next_tail_and_creates_the_question_card() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    crate::history::with_fixture_store(|| {
        let fixture = IdlePane::new(home.path());
        fixture.user_message("parkedbaselinehistory");
        let previous = fixture.baseline();
        assert_eq!(crate::history::fixture_open_turn_count(), Some(1));
        let filters = crate::history::SearchFilters::default();
        assert!(crate::history::search("parkedappendhistory", &filters, 10).unwrap().is_empty());

        fixture.user_message("parkedappendhistory");
        fixture.ask_question();
        // The status debounce outlasts the 500 ms refresh guard but is shorter
        // than the ordinary event readers' five-second idle grace.
        std::thread::sleep(Duration::from_millis(550));
        let (_, result) = fixture.evaluate(previous, 2, Lifecycle::Alive);
        assert!(result.changed);
        assert_eq!(result.cards.len(), 1);
        assert_eq!(result.cards[0].kind, AttentionKind::AgentAsked);
        assert!(result.cards[0].evidence[0].detail.contains(IDLE_QUESTION));
        assert_eq!(crate::history::search("parkedappendhistory", &filters, 10).unwrap().len(), 1);
        assert_eq!(crate::history::fixture_open_turn_count(), Some(1));
    });
}

#[test]
fn subscribed_evaluation_refreshes_a_snapshot_older_than_the_status_change_once() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    fixture.service.subscribe("attention-test");
    fixture.user_message("initial task");
    let previous = fixture.baseline();
    fixture.ask_question();
    let changed_at = std::time::Instant::now();
    // The status debounce normally outlasts the minimum refresh interval.
    std::thread::sleep(Duration::from_millis(550));
    let ((previous, result), counts) = crate::diag::cpu::capture(|| {
        fixture.evaluate_at(previous, 2, Lifecycle::Alive, changed_at)
    });
    assert_eq!(result.cards.len(), 1);
    assert_eq!(result.cards[0].kind, AttentionKind::AgentAsked);
    assert_eq!(counts.livebrief_rounds, 1);
    let (_, cached) = crate::diag::cpu::capture(|| {
        fixture.evaluate_at(previous, 3, Lifecycle::Alive, changed_at)
    });
    assert_eq!(cached.livebrief_rounds, 0);
}

#[test]
fn attention_timing_starts_after_its_on_demand_sweep() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    let (_, counts) = crate::diag::cpu::capture(|| {
        fixture.evaluate(PreviousObservations::default(), 1, Lifecycle::Alive)
    });
    assert_eq!(counts.livebrief_rounds, 1);
    assert!(counts.attention_started.unwrap() >= counts.livebrief_recorded.unwrap());
}

#[test]
fn a_pty_that_ends_during_idle_resolves_its_question_even_if_retained() {
    for retired in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let _owned_home = crate::unit_test_dirs::fixture_home(&home);
        let fixture = IdlePane::new(home.path());
        fixture.user_message("prompt fixture");
        fixture.ask_question();
        let (previous, initial) = fixture.evaluate(PreviousObservations::default(), 1, Lifecycle::Alive);
        let question_id = initial.cards[0].id.clone();
        assert_eq!(initial.cards[0].kind, AttentionKind::AgentAsked);

        if retired {
            drop(fixture.manager.retire(IDLE_PANE).unwrap());
        }
        std::thread::sleep(Duration::from_millis(550));
        let (_, result) = fixture.evaluate(previous, 2, Lifecycle::Exited);
        assert_eq!(result.cards.len(), 1);
        assert_eq!(result.cards[0].kind, AttentionKind::WorkStopped);
        let conn = fixture.database.lock().unwrap();
        let cards = store::list_all_cards(conn.connection.as_ref().unwrap()).unwrap();
        assert_eq!(cards.iter().find(|card| card.id == question_id).unwrap().state, CardState::Resolved);
        assert_eq!(fixture.service.cached_attention_sessions().len(), usize::from(!retired));
    }
}

#[test]
fn startup_baseline_reads_an_existing_question_without_reopening_its_card() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let mut fixture = IdlePane::new(home.path());
    fixture.user_message("existing task");
    fixture.ask_question();
    let (_, initial) = fixture.evaluate(PreviousObservations::default(), 1, Lifecycle::Alive);
    let question_id = initial.cards[0].id.clone();
    assert_eq!(initial.cards[0].kind, AttentionKind::AgentAsked);
    {
        let conn = fixture.database.lock().unwrap();
        assert!(store::resolve_card(conn.connection.as_ref().unwrap(), &question_id, 100).unwrap());
    }
    fixture.service = LiveBriefService::new(fixture.manager.clone(), fixture.metadata.clone());
    assert!(fixture.service.cached_attention_sessions().is_empty());

    let baseline = fixture.baseline();
    let PreviousObservations::Full(snapshot) = &baseline else { panic!("enabled baseline must include transcript evidence"); };
    assert!(snapshot.observations.values().any(|item| item.fingerprint == initial.cards[0].fingerprint));
    let (_, result) = fixture.evaluate(baseline, 2, Lifecycle::Alive);
    assert!(!result.changed);
    let conn = fixture.database.lock().unwrap();
    let cards = store::list_all_cards(conn.connection.as_ref().unwrap()).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].id, question_id);
    assert_eq!(cards[0].state, CardState::Resolved);
    assert_eq!(cards[0].revision, initial.cards[0].revision);
}

#[test]
fn reenabled_attention_creates_the_first_new_stop_but_skips_stops_seen_while_off() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    fixture.set_attention_enabled(false);
    let earlier = feed("earlier-stop", None, 1, Lifecycle::Exited);
    let first = feed(IDLE_PANE, Some(fixture.epoch), 1, Lifecycle::Alive);
    let (previous, result) = super::evaluate_transition(
        PreviousObservations::default(),
        super::sessions_by_id(vec![earlier.clone(), first]),
        fixture.service.clone(),
        &fixture.database,
        std::time::Instant::now(),
    )
    .unwrap();
    assert!(result.is_none());
    {
        let conn = fixture.database.lock().unwrap();
        store::set_tracked(conn.connection.as_ref().unwrap(), "earlier-stop", true, 100).unwrap();
    }
    fixture.set_attention_enabled(true);
    let stopped = feed(IDLE_PANE, Some(fixture.epoch), 2, Lifecycle::Exited);
    let (_, result) = super::evaluate_transition(
        previous,
        super::sessions_by_id(vec![earlier, stopped]),
        fixture.service.clone(),
        &fixture.database,
        std::time::Instant::now(),
    )
    .unwrap();
    let result = result.unwrap();
    assert_eq!(result.cards.len(), 1);
    assert_eq!(result.cards[0].kind, AttentionKind::WorkStopped);
    assert_eq!(result.cards[0].session, Some(SessionRef::Pty { pty_session_id: IDLE_PANE.into() }));
}

fn budget_limited_order(fixture: &IdlePane, id: &str) -> crate::workorder::WorkOrderId {
    use crate::workorder::{
        self, CoordinationBudget, Criterion, LogicalSessionId, PlanDraft, SessionBinding,
        SessionRole, WorkItem, WorkItemId, WorkItemState, WorkOrderId,
    };

    let workorder_id = WorkOrderId::try_new(id).unwrap();
    let integrator = LogicalSessionId::try_new("integrator").unwrap();
    let plan = PlanDraft {
        goal: "Finish the work order".into(),
        acceptance_criteria: vec![Criterion {
            id: "done".into(),
            description: "Complete the required item".into(),
        }],
        bindings: vec![SessionBinding {
            logical_session_id: integrator.clone(),
            roles: BTreeSet::from([SessionRole::Integrator]),
            label_snapshot: None,
            snapshot_event_id: None,
        }],
        work_items: vec![WorkItem {
            id: WorkItemId::try_new("required-item").unwrap(),
            objective: "Complete the required item".into(),
            assignee: Some(integrator),
            dependencies: Vec::new(),
            expected_artifacts: Vec::new(),
            write_scope: Vec::new(),
            gates: Vec::new(),
            required: true,
            state: WorkItemState::Pending,
        }],
        budgets: CoordinationBudget {
            max_replans: 0,
            ..Default::default()
        },
    };
    {
        let mut database = fixture.database.lock().unwrap();
        let conn = database.connection.as_mut().unwrap();
        workorder::create_draft(conn, &workorder_id, &plan, 1).unwrap();
        workorder::seal_plan(conn, &workorder_id, Default::default(), 2).unwrap();
    }
    workorder_id
}

#[test]
fn reenabled_attention_distinguishes_cached_and_new_questions() {
    for cached_while_off in [true, false] {
        let home = tempfile::tempdir().unwrap();
        let _owned_home = crate::unit_test_dirs::fixture_home(&home);
        let fixture = IdlePane::new(home.path());
        fixture.set_attention_enabled(false);
        fixture.user_message("question fixture");
        if cached_while_off {
            fixture.ask_question();
            assert!(fixture
                .service
                .snapshots()
                .iter()
                .any(|brief| brief.pending_prompt.is_some()));
        }
        let (disabled, off) = crate::diag::cpu::capture(|| fixture.baseline());
        assert_eq!(off.livebrief_rounds, 0);
        fixture.set_attention_enabled(true);
        if !cached_while_off {
            assert!(fixture.service.cached_attention_sessions().is_empty());
            fixture.ask_question();
        }
        let (_, result) = fixture.evaluate(disabled, 2, Lifecycle::Alive);
        let kinds: Vec<_> = result.cards.iter().map(|card| card.kind).collect();
        if cached_while_off {
            assert!(kinds.is_empty());
        } else {
            assert_eq!(kinds, [AttentionKind::AgentAsked]);
        }
    }
}

#[test]
fn a_question_from_an_orphaned_session_can_transition_when_it_returns_after_reenable() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    fixture.set_attention_enabled(false);
    fixture.user_message("waiting session");
    fixture.ask_question();
    fixture.service.snapshots();
    let orphaned = || vec![feed(IDLE_PANE, Some(fixture.epoch), 2, Lifecycle::Orphaned)];
    let (disabled, result) = super::evaluate_transition(
        PreviousObservations::default(),
        super::sessions_by_id(orphaned()),
        fixture.service.clone(),
        &fixture.database,
        std::time::Instant::now(),
    )
    .unwrap();
    assert!(result.is_none());
    fixture
        .database
        .lock()
        .unwrap()
        .set_settings(
            crate::workorder::AutonomySettingsPatch {
                attention_cards: Some(true),
                auto_advance: None,
            },
            100,
            &fixture.service,
            orphaned,
        )
        .unwrap();
    let (_, result) = fixture.evaluate(disabled, 3, Lifecycle::Alive);
    assert_eq!(result.cards.len(), 1);
    assert_eq!(result.cards[0].kind, AttentionKind::AgentAsked);
}

#[test]
fn reenabled_attention_does_not_reopen_a_resolved_question_with_an_empty_cache() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let mut fixture = IdlePane::new(home.path());
    fixture.user_message("existing task");
    fixture.ask_question();
    let (_, initial) = fixture.evaluate(PreviousObservations::default(), 1, Lifecycle::Alive);
    let id = &initial.cards[0].id;
    {
        let db = fixture.database.lock().unwrap();
        assert!(store::resolve_card(db.connection.as_ref().unwrap(), id, 10).unwrap());
    }
    fixture.set_attention_enabled(false);
    fixture.service = LiveBriefService::new(fixture.manager.clone(), fixture.metadata.clone());
    let disabled = fixture.baseline();
    assert!(fixture.service.cached_attention_sessions().is_empty());
    fixture.set_attention_enabled(true);
    let (_, result) = fixture.evaluate(disabled, 2, Lifecycle::Alive);
    assert!(!result.changed);
    let db = fixture.database.lock().unwrap();
    let cards = store::list_all_cards(db.connection.as_ref().unwrap()).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(&cards[0].id, id);
    assert_eq!(cards[0].state, CardState::Resolved);
}

#[test]
fn reenabled_attention_distinguishes_off_and_new_workorder_observations() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    fixture.set_attention_enabled(false);
    budget_limited_order(&fixture, "order-while-off");
    let disabled = fixture.baseline();
    fixture.set_attention_enabled(true);
    budget_limited_order(&fixture, "order-after-enable");

    let (_, result) = fixture.evaluate(disabled, 2, Lifecycle::Alive);
    assert_eq!(result.cards.len(), 1);
    assert_eq!(result.cards[0].kind, AttentionKind::BudgetReached);
    assert_eq!(
        result.cards[0].workorder_id.as_deref(),
        Some("order-after-enable")
    );
}

#[test]
fn reenabled_attention_keeps_resolved_question_and_workorder_cards_closed() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let fixture = IdlePane::new(home.path());
    let workorder_id = budget_limited_order(&fixture, "attention-order");
    fixture.user_message("Continue the task");
    fixture.ask_question();

    let (before, initial) = fixture.evaluate(PreviousObservations::default(), 1, Lifecycle::Alive);
    assert_eq!(initial.cards.len(), 2);
    assert!(initial.cards.iter().any(|card| card.kind == AttentionKind::AgentAsked));
    assert!(initial.cards.iter().any(|card| {
        card.kind == AttentionKind::BudgetReached
            && card.workorder_id.as_deref() == Some(workorder_id.as_str())
    }));
    let resolved = {
        let database = fixture.database.lock().unwrap();
        let conn = database.connection.as_ref().unwrap();
        for card in &initial.cards {
            assert!(store::resolve_card(conn, &card.id, 100).unwrap());
        }
        store::list_all_cards(conn).unwrap()
    };

    fixture.set_attention_enabled(false);
    let alive = feed(IDLE_PANE, Some(fixture.epoch), 2, Lifecycle::Alive);
    let (disabled, result) = super::evaluate_transition(
        before.clone(),
        super::sessions_by_id(vec![alive]),
        fixture.service.clone(),
        &fixture.database,
        std::time::Instant::now(),
    )
    .unwrap();
    assert!(result.is_none());

    fixture.set_attention_enabled(true);
    let (after, result) = fixture.evaluate(disabled, 3, Lifecycle::Alive);
    let (PreviousObservations::Full(before), PreviousObservations::Full(after)) = (before, after)
    else {
        panic!("both enabled evaluations must contain the observed question and work order");
    };
    assert_eq!(before, after);
    assert!(!result.changed);
    assert!(result.cards.is_empty());
    let database = fixture.database.lock().unwrap();
    assert_eq!(
        store::list_all_cards(database.connection.as_ref().unwrap()).unwrap(),
        resolved
    );
}

#[test]
fn evaluation_reads_the_same_rows_and_vm_steps_as_old_resolved_cards_accumulate() {
    let conn = Connection::open_in_memory().unwrap();
    let now = 10_000_000;
    let mut open = card(AttentionKind::AgentAsked, "open-with-evidence", Some("workorder-a"));
    open.evidence.push(EvidenceRef { ref_id: "event-b".into(), ..open.evidence[0].clone() });
    let mut recently_resolved = card(AttentionKind::AgentAsked, "recently-resolved", Some("workorder-a"));
    recently_resolved.state = CardState::Resolved;
    recently_resolved.resolved_at = Some(now - 1);
    let mut recently_bundled = card(AttentionKind::AgentAsked, "recently-bundled", Some("workorder-a"));
    recently_bundled.state = CardState::Bundled;
    recently_bundled.last_seen_at = now - 60 * 60 * 1000;
    recently_bundled.evidence.clear();
    for item in [&open, &recently_resolved, &recently_bundled] {
        store::upsert(&conn, item).unwrap();
    }

    let expected = store::list_open_cards(&conn).unwrap();
    let initial = store::evaluation_read_cost(&conn);
    assert_eq!(initial.0, 2);
    assert_eq!(expected, vec![open]);

    conn.execute_batch(
        "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 10000)
         INSERT INTO attention_cards
         SELECT 'archived-' || n, 'archived-' || n, kind, waiting, severity, actor, freshness,
                source_rank, workorder_id, session_json, why_now, impact, primary_action_json,
                reply_route_json, resolution_predicate_json, 'resolved', 0, 100, revision, 200
         FROM numbers, attention_cards WHERE fingerprint='recently-resolved';
         INSERT INTO attention_card_evidence
         SELECT id, 0, 'fixture', 'example', 'archived-ref', 'old details'
         FROM attention_cards WHERE id LIKE 'archived-%';
         ANALYZE;",
    ).unwrap();
    assert_eq!(store::list_open_cards(&conn).unwrap(), expected);
    assert_eq!(store::evaluation_read_cost(&conn), initial);
    println!("attention evaluation join rows={} vm_steps={} archived_cards=10000", initial.0, initial.1);
}

#[test]
fn untracked_session_is_silent_until_tracking_is_enabled() {
    let item = observation(AttentionKind::AgentAsked);
    let mut untracked = input(item.clone());
    untracked.tracked_pty_sessions.clear();
    assert!(evaluate(&untracked).is_empty());
    assert_eq!(evaluate(&input(item)).len(), 1);
}

#[test]
fn detailed_evidence_keeps_the_same_fingerprint_and_card_id() {
    let mut item = observation(AttentionKind::AgentAsked);
    item.evidence[0].detail = "質問本文: どの方法で進めますか".into();
    let first = evaluate(&input(item.clone())).pop().unwrap().card;
    item.evidence[0].detail = "質問本文: 先に検証してから進めますか".into();
    let second = evaluate(&input(item)).pop().unwrap().card;
    assert_eq!(first.fingerprint, second.fingerprint);
    assert_eq!(first.id, second.id);
    assert_ne!(first.evidence[0].detail, second.evidence[0].detail);
}

#[test]
fn stopped_evidence_states_unavailable_exit_reason_and_last_output() {
    let evidence = super::stopped_evidence("pty-a", "pty-a:1", "Exited", "最後の出力".into());
    assert_eq!(evidence.len(), 3);
    assert!(evidence
        .iter()
        .any(|item| item.detail.contains("終了コード・終了理由: 取得できず")));
    assert!(evidence
        .iter()
        .any(|item| item.detail.contains("最終出力: 最後の出力")));
}

#[test]
fn next_item_evidence_keeps_the_objective_and_contract_goal() {
    let observation = store::workorder_observation(
        AttentionKind::NextItemReady,
        "workorder-a",
        "next:item-a",
        "次の作業を始められる状態になりました",
        "開始には人の判断が必要です",
        PrimaryAction::RetryWorkItem {
            workorder_id: "workorder-a".into(),
            work_item_id: "item-a".into(),
        },
        Some(SessionRef::Logical {
            logical_session_id: "agent-a".into(),
        }),
        "提出物を確認する",
        vec![EvidenceRef {
            source: "workorder".into(),
            kind: "workItemObjective".into(),
            ref_id: "objective".into(),
            detail: "作業: 検証する".into(),
        }],
    );
    assert!(observation
        .evidence
        .iter()
        .any(|item| item.detail == "作業: 検証する"));
    assert!(observation
        .evidence
        .iter()
        .any(|item| item.kind == "contractGoal" && item.detail.contains("提出物を確認する")));
}

#[test]
fn semantic_question_fixture_preserves_agent_asked_text() {
    let events = vec![SemanticEventEnvelope {
        event_id: "question-1".into(),
        source_revision: 1,
        occurred_at: 1,
        source_byte_start: 0,
        source_byte_end: 1,
        kind: SemanticEventKind::Question {
            prompt_event_id: "prompt-1".into(),
            provider_call_id: "call-1".into(),
            prompt: "先に検証しますか".into(),
            kind: PendingInputKind::Choice,
            options: Vec::new(),
        },
    }];
    assert_eq!(
        semantic_question_excerpt(events.iter(), "prompt-1").as_deref(),
        Some("先に検証しますか")
    );
}
