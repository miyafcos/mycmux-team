mod model;
mod rules;
mod schema;
pub(crate) mod session_board;
pub(crate) mod store;

pub use model::*;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, Emitter, Manager};

use crate::livebrief::{LiveBriefService, LiveSessionBrief};
use crate::session_state::Lifecycle;
use crate::status_feed::{FeedSession, StatusEvent, StatusFeed};

use self::model::{
    AttentionKind, EvidenceRef, PrimaryAction, ReplyRoute, ResolutionPredicate, SessionRef,
};
use self::rules::{AttentionInput, AttentionObservation, AttentionSnapshot, ObservationKind};

const CHANGED_EVENT: &str = "attention://cards-changed";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CardsChanged {
    cards: Vec<AttentionCardView>,
}

#[derive(Clone)]
enum PreviousObservations {
    Full(AttentionSnapshot),
    Disabled(BTreeSet<String>),
}

impl Default for PreviousObservations {
    fn default() -> Self {
        Self::Full(AttentionSnapshot::default())
    }
}

impl PreviousObservations {
    fn disabled(sessions: &BTreeMap<String, FeedSession>, livebrief: &LiveBriefService) -> Self {
        let mut keys: BTreeSet<_> = sessions
            .values()
            .filter(|session| has_stopped(session))
            .map(stopped_key)
            .collect();
        keys.extend(
            livebrief
                .cached_attention_sessions()
                .iter()
                .filter_map(|session| {
                    pending_question(sessions, &session.brief).map(|(key, _)| key)
                }),
        );
        Self::Disabled(keys)
    }

    fn for_comparison(
        self,
        current: &AttentionSnapshot,
        conn: &rusqlite::Connection,
        at_reenable: Option<&BTreeSet<String>>,
    ) -> Result<AttentionSnapshot, String> {
        let mut known = match self {
            Self::Full(snapshot) if at_reenable.is_none() => return Ok(snapshot),
            Self::Full(snapshot) => snapshot.observations.into_keys().collect(),
            Self::Disabled(keys) => keys,
        };
        if let Some(keys) = at_reenable {
            known.extend(keys.iter().cloned());
        }
        let mut prior = AttentionSnapshot {
            active_workorders: current.active_workorders.clone(),
            ..Default::default()
        };
        let mut card_exists = conn
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM attention_cards WHERE fingerprint=?1)")
            .map_err(|err| err.to_string())?;
        for (key, obs) in &current.observations {
            // A persisted question may outlive the in-memory transcript cache.
            // WorkStopped fingerprints span distinct stop revisions and must use keys.
            let check_card = obs.workorder_id.is_some()
                || obs.kind == ObservationKind::Attention(AttentionKind::AgentAsked);
            if known.contains(key)
                || (check_card
                    && card_exists
                        .query_row([&obs.fingerprint], |row| row.get::<_, bool>(0))
                        .map_err(|err| err.to_string())?)
            {
                prior.observations.insert(key.clone(), obs.clone());
            }
        }
        Ok(prior)
    }
}

#[derive(Default)]
pub(crate) struct AttentionDatabase {
    connection: Option<rusqlite::Connection>,
    at_reenable: Option<BTreeSet<String>>,
}

pub(crate) type SharedDatabase = Arc<Mutex<AttentionDatabase>>;

impl AttentionDatabase {
    pub(crate) fn set_settings(
        &mut self,
        patch: crate::workorder::AutonomySettingsPatch,
        now: i64,
        livebrief: &LiveBriefService,
        statuses: impl FnOnce() -> Vec<FeedSession>,
    ) -> Result<crate::workorder::AutonomySettings, String> {
        let mut keys = None;
        let settings = crate::workorder::set_autonomy_settings_with_reenable(
            workorders_connection(&mut self.connection)?,
            patch,
            now,
            |conn| {
                // A work order can reach its limit while cards are off without ever
                // having a card. Sample at the toggle, in the same write transaction.
                let snapshot = build_snapshot(&sessions_by_id(statuses()), livebrief, conn)
                    .map_err(crate::workorder::StoreError::Database)?;
                keys = Some(snapshot.observations.into_keys().collect());
                Ok(())
            },
        )
        .map_err(|err| err.to_string())?;
        if keys.is_some() || !settings.attention_cards {
            self.at_reenable = keys;
        }
        Ok(settings)
    }
}

/// Starts one StatusFeed subscription. The initial snapshot is a baseline only;
/// evaluation happens solely after a later status transition.
pub fn start(app_handle: AppHandle, status_feed: StatusFeed, livebrief: LiveBriefService) {
    let (subscription, initial) = status_feed.subscribe();
    let database = SharedDatabase::default();
    app_handle.manage(database.clone());
    tauri::async_runtime::spawn(async move {
        let mut sessions = sessions_by_id(initial.snapshot.sessions);
        let mut server_epoch = initial.snapshot.server_epoch;
        let mut seq = initial.snapshot.seq;
        let mut previous = baseline(&sessions, livebrief.clone(), database.clone()).await;
        let mut pending_change = None;
        let debounce = tokio::time::sleep(Duration::from_secs(60 * 60));
        tokio::pin!(debounce);
        loop {
            tokio::select! {
                event = subscription.recv() => {
                    let Some(event) = event else { break; };
                    match event {
                        StatusEvent::ResyncRequired(_) => {
                            let snapshot = status_feed.resnapshot(&subscription);
                            sessions = sessions_by_id(snapshot.sessions);
                            server_epoch = snapshot.server_epoch;
                            seq = snapshot.seq;
                            previous = baseline(&sessions, livebrief.clone(), database.clone()).await;
                            pending_change = None;
                        }
                        StatusEvent::Changed(change) => {
                            if change.server_epoch != server_epoch || change.seq != seq.saturating_add(1) {
                        let snapshot = status_feed.resnapshot(&subscription);
                        sessions = sessions_by_id(snapshot.sessions);
                        server_epoch = snapshot.server_epoch;
                        seq = snapshot.seq;
                        previous = baseline(&sessions, livebrief.clone(), database.clone()).await;
                                pending_change = None;
                                continue;
                            }
                            server_epoch = change.server_epoch;
                            seq = change.seq;
                            sessions.insert(
                                change.session_id.clone(),
                                FeedSession {
                                    session_id: change.session_id,
                                    session_revision: change.session_revision,
                                    status: change.status,
                                },
                            );
                            pending_change = Some(Instant::now());
                            debounce.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(1));
                        }
                    }
                }
                _ = &mut debounce, if pending_change.is_some() => {
                    let changed_at = pending_change.take().expect("pending status change");
                    let prior = previous.clone();
                    let status_snapshot = sessions.clone();
                    let service = livebrief.clone();
                    let database = database.clone();
                    let result = tauri::async_runtime::spawn_blocking(move || {
                        evaluate_transition(prior, status_snapshot, service, &database, changed_at)
                    })
                    .await;
                    let Ok(Ok((current, result))) = result else {
                        continue;
                    };
                    previous = current;
                    if let Some(result) = result.filter(|result| result.changed) {
                        let _ = app_handle.emit(
                            CHANGED_EVENT,
                            CardsChanged {
                                cards: result.cards,
                            },
                        );
                    }
                }
            }
        }
    });
}

async fn baseline(
    sessions: &BTreeMap<String, FeedSession>,
    livebrief: LiveBriefService,
    database: SharedDatabase,
) -> PreviousObservations {
    let statuses = sessions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut database = database.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        capture_baseline(&statuses, &livebrief, &mut database)
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default()
}

fn capture_baseline(
    sessions: &BTreeMap<String, FeedSession>,
    livebrief: &LiveBriefService,
    database: &mut AttentionDatabase,
) -> Result<PreviousObservations, String> {
    let Some(conn) = enabled_connection(&mut database.connection)? else {
        return Ok(PreviousObservations::disabled(sessions, livebrief));
    };
    livebrief.refresh_for_attention(None);
    let current = build_snapshot(sessions, livebrief, conn)?;
    database.at_reenable = None;
    Ok(PreviousObservations::Full(current))
}

fn evaluate_transition(
    previous: PreviousObservations,
    sessions: BTreeMap<String, FeedSession>,
    livebrief: LiveBriefService,
    database: &Mutex<AttentionDatabase>,
    changed_at: Instant,
) -> Result<(PreviousObservations, Option<store::EvaluationResult>), String> {
    let mut database = database
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let AttentionDatabase {
        connection,
        at_reenable,
    } = &mut *database;
    let Some(conn) = enabled_connection(connection)? else {
        return Ok((PreviousObservations::disabled(&sessions, &livebrief), None));
    };
    livebrief.refresh_for_attention(Some(changed_at));
    let started = Instant::now();
    let result = (|| {
        let current = build_snapshot(&sessions, &livebrief, conn)?;
        let input = AttentionInput {
            previous: previous.for_comparison(&current, conn, at_reenable.as_ref())?,
            current,
            existing_cards: store::list_open_cards(conn)?,
            tracked_pty_sessions: store::list_tracked(conn)?,
            now: now_ms(),
        };
        let result = store::apply_with_connection(conn, &input, true)?;
        *at_reenable = None;
        Ok((PreviousObservations::Full(input.current), Some(result)))
    })();
    crate::diag::cpu::record_attention(started);
    result
}

fn workorders_connection(
    database: &mut Option<rusqlite::Connection>,
) -> Result<&mut rusqlite::Connection, String> {
    if database.is_none() {
        *database = Some(store::open_workorders()?);
    }
    Ok(database.as_mut().expect("workorders database opened"))
}

fn enabled_connection(
    database: &mut Option<rusqlite::Connection>,
) -> Result<Option<&rusqlite::Connection>, String> {
    let conn = workorders_connection(database)?;
    if !crate::workorder::attention_cards_enabled(conn).map_err(|error| error.to_string())? {
        return Ok(None);
    }
    store::ensure_schema(conn)?;
    Ok(Some(conn))
}

fn sessions_by_id(sessions: Vec<FeedSession>) -> BTreeMap<String, FeedSession> {
    sessions
        .into_iter()
        .map(|session| (session.session_id.clone(), session))
        .collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

fn has_stopped(session: &FeedSession) -> bool {
    matches!(session.status.lifecycle, Lifecycle::Exited | Lifecycle::Orphaned)
}

fn stopped_key(session: &FeedSession) -> String {
    format!("work-stopped:{}:{}", session.session_id, session.session_revision)
}

fn pending_question(
    sessions: &BTreeMap<String, FeedSession>,
    brief: &LiveSessionBrief,
) -> Option<(String, String)> {
    let stopped = sessions
        .get(&brief.binding.pty_session_id)
        .is_some_and(|status| {
            status
                .status
                .session_epoch
                .is_none_or(|epoch| epoch == brief.binding.pty_generation)
                && has_stopped(status)
        });
    if stopped || (brief.pending_prompt.is_none() && brief.operational_state != "needsHuman") {
        return None;
    }
    let prompt_id = brief
        .prompt_event_id
        .clone()
        .unwrap_or_else(|| format!("brief:{}", brief.brief_revision));
    Some((
        format!("agent-asked:{}:{prompt_id}", brief.binding.pty_session_id),
        prompt_id,
    ))
}

fn build_snapshot(
    sessions: &BTreeMap<String, FeedSession>,
    livebrief: &LiveBriefService,
    workorder_connection: &rusqlite::Connection,
) -> Result<AttentionSnapshot, String> {
    let cached = livebrief.cached_attention_sessions();
    let briefs_by_pty = cached
        .iter()
        .map(|session| (session.brief.binding.pty_session_id.as_str(), &session.brief))
        .collect::<BTreeMap<_, _>>();
    let mut observations = BTreeMap::new();
    let mut file_changes = BTreeMap::<String, Vec<(String, String)>>::new();

    for session in sessions.values() {
        if has_stopped(session) {
            let last_output = briefs_by_pty
                .get(session.session_id.as_str())
                .and_then(|brief| brief.activity_text.as_deref())
                .map(compact_evidence_detail)
                .filter(|detail| !detail.is_empty())
                .unwrap_or_else(|| "取得できず".into());
            let key = stopped_key(session);
            observations.insert(
                key.clone(),
                session_observation(
                    key.clone(),
                    format!("work-stopped:{}", session.session_id),
                    AttentionKind::WorkStopped,
                    &session.session_id,
                    "作業中のセッションが停止しました",
                    "再開または確認が必要です",
                    stopped_evidence(
                        &session.session_id,
                        &format!("{}:{}", session.session_id, session.session_revision),
                        &format!("{:?}", session.status.lifecycle),
                        last_output,
                    ),
                    PrimaryAction::OpenSession {
                        session: SessionRef::Pty {
                            pty_session_id: session.session_id.clone(),
                        },
                    },
                ),
            );
        }
    }
    for session in cached {
        let brief = session.brief;
        if let Some((key, prompt_id)) = pending_question(sessions, &brief) {
            observations.insert(
                key.clone(),
                session_observation(
                    key.clone(),
                    key.clone(),
                    AttentionKind::AgentAsked,
                    &brief.binding.pty_session_id,
                    "回答または承認を待っています",
                    "回答があるまで次に進めません",
                    vec![EvidenceRef {
                        source: "livebrief".into(),
                        kind: "question".into(),
                        ref_id: prompt_id,
                        detail: format!("質問本文: {}", compact_evidence_detail(
                            session.question_excerpt.as_deref()
                            .or(brief.pending_prompt.as_deref())
                            .unwrap_or("取得できず"),
                        )),
                    }],
                    PrimaryAction::AnswerQuestion {
                        session: SessionRef::Pty {
                            pty_session_id: brief.binding.pty_session_id.clone(),
                        },
                    },
                ),
            );
        }
        if !brief.binding.agent_session_id.is_empty() && !session.file_changes.is_empty() {
            file_changes
                .entry(brief.binding.agent_session_id)
                .or_default()
                .extend(session.file_changes);
        }
    }
    let (workorder_observations, active_workorders) = store::workorder_observations_with_connection(workorder_connection, &file_changes)?;
    for observation in workorder_observations {
        observations.insert(observation.key.clone(), observation);
    }
    Ok(AttentionSnapshot {
        observations,
        active_workorders,
    })
}

fn session_observation(
    key: String,
    fingerprint: String,
    kind: AttentionKind,
    pty_session_id: &str,
    why_now: &str,
    impact: &str,
    evidence: Vec<EvidenceRef>,
    primary_action: PrimaryAction,
) -> AttentionObservation {
    AttentionObservation {
        fingerprint,
        key: key.clone(),
        kind: ObservationKind::Attention(kind),
        workorder_id: None,
        session: Some(SessionRef::Pty {
            pty_session_id: pty_session_id.to_owned(),
        }),
        why_now: why_now.into(),
        impact: impact.into(),
        evidence,
        primary_action: Some(primary_action),
        reply_route: ReplyRoute::Session {
            session: SessionRef::Pty {
                pty_session_id: pty_session_id.to_owned(),
            },
        },
        resolution_predicate: ResolutionPredicate::ObservationMissing {
            observation_key: key,
        },
    }
}

fn compact_evidence_detail(value: &str) -> String {
    let mut detail = value
        .lines()
        .filter(|line| !line.trim().is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join("\n");
    if detail.chars().count() > 200 {
        detail = format!("{}…", detail.chars().take(199).collect::<String>());
    }
    detail
}

fn stopped_evidence(
    session_id: &str,
    lifecycle: &str,
    lifecycle_detail: &str,
    last_output: String,
) -> Vec<EvidenceRef> {
    vec![
        EvidenceRef {
            source: "status".into(),
            kind: "lifecycle".into(),
            ref_id: lifecycle.into(),
            detail: format!("終了状態: {lifecycle_detail}"),
        },
        EvidenceRef {
            source: "status".into(),
            kind: "exit".into(),
            ref_id: format!("{session_id}:exit"),
            detail: "終了コード・終了理由: 取得できず".into(),
        },
        EvidenceRef {
            source: "livebrief".into(),
            kind: "lastOutput".into(),
            ref_id: format!("{session_id}:last-output"),
            detail: format!("最終出力: {last_output}"),
        },
    ]
}

#[cfg(test)]
mod tests;
