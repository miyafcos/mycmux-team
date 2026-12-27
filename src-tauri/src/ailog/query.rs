//! Aggregation queries over the indexed transcripts.
//!
//! Every report is built from a single pass over the `turn` rows that
//! fall inside the requested window, joined to their session. Session-level
//! figures (user messages, wall time) are recorded once per session key rather
//! than summed per turn.
//!
//! Two invariants the whole file preserves:
//!
//! * **Model figures are accumulated per turn, never per session.** A session
//!   that used two models contributes to both, so per-model session counts can
//!   sum to more than the session total. That overlap is reported, not hidden.
//! * **Nothing is pro-rated.** Work-tag costs are non-additive when sessions
//!   carry several tags. The response reports whether that overlap actually
//!   exists in the filtered population instead of inventing a split.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use crate::ailog::price::{normalize, ModelClass, PriceTable};
use crate::ailog::rollup;
use crate::ailog::{Filters, Range, ResolvedRange};

mod presentation;

pub use presentation::{SessionLineage, SessionPresentation};

type SessionKey = (String, String);

// ---------------------------------------------------------------------------
// SQL filter construction
// ---------------------------------------------------------------------------

struct Where {
    sql: String,
    params: Vec<SqlValue>,
}

fn push_in(clauses: &mut Vec<String>, params: &mut Vec<SqlValue>, column: &str, values: &[String]) {
    if values.is_empty() {
        return;
    }
    let holes = vec!["?"; values.len()].join(",");
    clauses.push(format!("{column} IN ({holes})"));
    for value in values {
        params.push(SqlValue::Text(value.clone()));
    }
}

/// Build the shared `WHERE` fragment.
///
/// `force_sidechain` exists for `dimension="agent"`, where excluding
/// sub-agents would empty the report by definition.
fn build_where(range: &ResolvedRange, filters: &Filters, force_sidechain: bool) -> Where {
    build_where_states(range, filters, force_sidechain, false)
}

/// An unfiltered all-history request cannot benefit from the timestamp index;
/// avoid random table lookups through every timestamp entry.
pub(crate) fn sequential_all_range(range: &ResolvedRange, filters: &Filters) -> bool {
    range.from==i64::MIN/4 && filters.kinds.is_empty() && filters.models.is_empty()
        && filters.projects.is_empty() && filters.branches.is_empty() && filters.efforts.is_empty()
        && filters.origins.is_empty() && filters.min_cost.is_none()
        && filters.query.as_deref().unwrap_or_default().is_empty()
}

fn build_where_states(range: &ResolvedRange, filters: &Filters, _force_sidechain: bool, all_states: bool) -> Where {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<SqlValue> = Vec::new();

    if !all_states { clauses.push("t.usage_state IN ('canonical','legacy')".to_string()); }
    clauses.push("t.ts >= ?".to_string());
    params.push(SqlValue::Integer(range.from));
    clauses.push("t.ts <= ?".to_string());
    params.push(SqlValue::Integer(range.to));

    push_in(&mut clauses, &mut params, "t.kind", &filters.kinds);
    push_in(&mut clauses, &mut params, "t.effort", &filters.efforts);
    push_in(&mut clauses, &mut params, "s.git_branch", &filters.branches);
    push_in(&mut clauses, &mut params, "s.origin", &filters.origins);
    if filters.origins.is_empty() {
        clauses.push("COALESCE(s.origin, 'unknown') <> 'ailog-internal'".to_string());
    }

    if !filters.models.is_empty() {
        let holes = vec!["?"; filters.models.len()].join(",");
        clauses.push(format!(
            "(t.model_family IN ({holes}) OR t.model IN ({holes}))"
        ));
        for _ in 0..2 {
            for value in &filters.models {
                params.push(SqlValue::Text(value.clone()));
            }
        }
    }

    if !filters.projects.is_empty() {
        let holes = vec!["?"; filters.projects.len()].join(",");
        clauses.push(format!(
            "(s.project_key IN ({holes}) OR s.project_label IN ({holes}))"
        ));
        for value in &filters.projects {
            params.push(SqlValue::Text(value.to_lowercase()));
        }
        for value in &filters.projects {
            params.push(SqlValue::Text(value.clone()));
        }
    }

    if let Some(min_cost) = filters.min_cost {
        clauses.push("s.cost_usd >= ?".to_string());
        params.push(SqlValue::Real(min_cost));
    }

    if let Some(query) = filters.query.as_ref().filter(|value| !value.is_empty()) {
        clauses.push(
            "(COALESCE(s.ai_title,'') LIKE ? OR COALESCE(s.first_prompt,'') LIKE ? \
             OR COALESCE(s.project_label,'') LIKE ?)"
                .to_string(),
        );
        let pattern = format!("%{query}%");
        for _ in 0..3 {
            params.push(SqlValue::Text(pattern.clone()));
        }
    }

    Where {
        sql: clauses.join(" AND "),
        params,
    }
}

/// Stage-1 accounting input for the subsequent parent/child presentation.
/// Display expansion never changes this total. Unresolved observations remain
/// visible as a separate amount; preserved legacy costs are included.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountingTotals {
    pub cost_usd: f64,
    pub canonical_usd: f64,
    pub legacy_usd: f64,
    pub unresolved_usd: f64,
    #[serde(default)]
    pub unresolved_rows: i64,
    pub suspected_duplicate_rows: i64,
    pub suspected_duplicate_usd: f64,
    pub confirmed_duplicate_rows: i64,
    pub confirmed_duplicate_usd: f64,
    pub turns: i64,
}

pub fn accounting_totals(conn: &Connection, range: &Range, filters: &Filters, now_ms: i64)
    -> Result<AccountingTotals,String> {
    let resolved = range.resolve(now_ms).0;
    accounting_where(conn, build_where_states(&resolved, filters, true, true))
}

fn accounting_report(conn: &Connection, range: &Range, filters: &Filters, now_ms: i64, timings: &mut ReportTimings)
    -> Result<AccountingTotals,String> {
    let resolved=range.resolve(now_ms).0;
    if !rollup_is_eligible(filters) || !matches!(rollup::version_matches(conn), Ok(true)) {
        return measured_accounting_where(conn, build_where_states(&resolved,filters,true,true), timings);
    }
    let (partial, complete) = timed_sql(timings, || hybrid_days(conn, &resolved))?;
    let mut totals = AccountingTotals::default();
    for (from, to) in partial {
        let value = measured_accounting_where(conn, build_where_states(&ResolvedRange { from, to },filters,true,true), timings)?;
        totals.cost_usd += value.cost_usd;
        totals.canonical_usd += value.canonical_usd;
        totals.legacy_usd += value.legacy_usd;
        totals.unresolved_usd += value.unresolved_usd;
        totals.unresolved_rows += value.unresolved_rows;
        totals.suspected_duplicate_rows += value.suspected_duplicate_rows;
        totals.suspected_duplicate_usd += value.suspected_duplicate_usd;
        totals.confirmed_duplicate_rows += value.confirmed_duplicate_rows;
        totals.confirmed_duplicate_usd += value.confirmed_duplicate_usd;
        totals.turns += value.turns;
    }
    if let Some((first, last)) = complete {
        let (filter, mut params) = rollup_where(filters);
        let mut values = vec![SqlValue::Integer(first), SqlValue::Integer(last)];
        values.append(&mut params);
        let suffix = if filter.is_empty() { String::new() } else { format!(" AND {filter}") };
        let session_join = if rollup_needs_session(filters, false) {
            "JOIN session s USING(kind,session_id)"
        } else { "" };
        // Keep the original inner join's existence rule without hydrating a
        // session row when no session fields are part of the filter.
        let session_filter = if rollup_needs_session(filters, false) { "" } else {
            " AND EXISTS (SELECT 1 FROM session s WHERE s.kind=r.kind AND s.session_id=r.session_id)"
        };
        let query_started = Instant::now();
        let mut statement = conn.prepare(&format!("SELECT r.usage_state,SUM(r.turns),SUM(r.cost_usd)
            FROM rollup_turn_session_day_v2 r {session_join}
            WHERE r.day>=? AND r.day<=? AND {CLEAN_ROLLUP_DAY}{suffix}{session_filter} GROUP BY r.usage_state")).map_err(|error|error.to_string())?;
        let rows = statement.query_map(params_from_iter(values.iter()),|row|Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?,row.get::<_,f64>(2)?)))
            .map_err(|error|error.to_string())?;
        let rows=rows.collect::<Result<Vec<_>,_>>().map_err(|error|error.to_string())?;
        timings.sql_ms+=elapsed_ms(query_started);
        timings.rows_scanned+=rows.len() as u64;
        timings.rollup_rows+=rows.len() as u64;
        for (state,count,cost) in rows {
            match state.as_str() {
                "canonical" => { totals.canonical_usd += cost; totals.cost_usd += cost; totals.turns += count; },
                "legacy" => { totals.legacy_usd += cost; totals.cost_usd += cost; totals.turns += count; },
                "unresolved" => { totals.unresolved_usd += cost; totals.unresolved_rows += count; },
                "suspected_duplicate" => { totals.suspected_duplicate_rows += count; totals.suspected_duplicate_usd += cost; },
                "duplicate" => { totals.confirmed_duplicate_rows += count; totals.confirmed_duplicate_usd += cost; },
                _ => {},
            }
        }
    }
    Ok(totals)
}

fn accounting_where(conn: &Connection, where_: Where) -> Result<AccountingTotals,String> {
    accounting_where_rows(conn,where_).map(|(totals,_)|totals)
}

fn measured_accounting_where(conn: &Connection, where_: Where, timings: &mut ReportTimings) -> Result<AccountingTotals,String> {
    let (totals,turns)=timed_sql(timings,||accounting_where_rows(conn,where_))?;
    timings.rows_scanned+=1; timings.raw_rows+=1; timings.raw_turns+=turns;
    Ok(totals)
}

fn accounting_where_rows(conn: &Connection, where_: Where) -> Result<(AccountingTotals,u64),String> {
    let sql=format!("SELECT
        COALESCE(SUM(CASE WHEN t.usage_state IN ('canonical','legacy') THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(CASE WHEN t.usage_state='canonical' THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(CASE WHEN t.usage_state='legacy' THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(CASE WHEN t.usage_state='unresolved' THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(CASE WHEN t.usage_state IN ('canonical','legacy') THEN 1 ELSE 0 END),0),
        COALESCE(SUM(t.usage_state='suspected_duplicate'),0),
        COALESCE(SUM(CASE WHEN t.usage_state='suspected_duplicate' THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(t.usage_state='duplicate'),0),
        COALESCE(SUM(CASE WHEN t.usage_state='duplicate' THEN t.cost_usd ELSE 0 END),0),
        COALESCE(SUM(t.usage_state='unresolved'),0),COUNT(*)
        FROM turn t JOIN session s ON s.kind=t.kind AND s.session_id=t.session_id WHERE {}",where_.sql);
    conn.query_row(&sql,rusqlite::params_from_iter(where_.params.iter()),|r|Ok((AccountingTotals {
        cost_usd:r.get(0)?,canonical_usd:r.get(1)?,legacy_usd:r.get(2)?,unresolved_usd:r.get(3)?,turns:r.get(4)?,
        suspected_duplicate_rows:r.get(5)?,suspected_duplicate_usd:r.get(6)?,
        confirmed_duplicate_rows:r.get(7)?,confirmed_duplicate_usd:r.get(8)?,unresolved_rows:r.get(9)?,
    },r.get::<_,i64>(10)?.max(0) as u64))).map_err(|e|e.to_string())
}

/// The shared `WHERE` fragment, for callers that aggregate in SQL instead of
/// walking `TurnRecord`s. Returned as owned parts so the private `Where` type
/// stays inside this module. The fragment assumes the caller aliases `turn` as
/// `t` and `session` as `s`, exactly like [`TURN_SELECT`].
pub(crate) fn shared_where(range: &ResolvedRange, filters: &Filters) -> (String, Vec<SqlValue>) {
    let built = build_where(range, filters, false);
    (built.sql, built.params)
}

const TURN_SELECT: &str = "SELECT t.kind, t.session_id, t.seq, t.ts, t.model, t.model_family, \
     t.effort, t.input_tokens, t.output_tokens, t.cache_read_tokens, \
     t.cache_write_5m_tokens, t.cache_write_1h_tokens, t.reasoning_tokens, t.duration_ms, \
     t.tool_calls, t.tool_errors, t.cost_usd, t.ingest_cost_usd, t.generate_cost_usd, \
     s.project_key, s.project_label, s.git_branch, s.origin, s.ai_title, s.goal_key, \
     s.is_sidechain, s.work_tags, s.agent_names, s.cost_usd, s.user_msg_count, \
     s.wall_ms, s.active_ms, s.compact_count, COALESCE(r.score, 0), s.first_prompt, s.ends_on_tool \
     FROM turn t \
     JOIN session s ON s.kind = t.kind AND s.session_id = t.session_id \
     LEFT JOIN rework r ON r.kind = t.kind AND r.session_id = t.session_id";

#[derive(Debug, Clone)]
struct TurnRecord {
    kind: String,
    session_id: String,
    seq: i64,
    ts: i64,
    model: Option<String>,
    family: Option<String>,
    effort: Option<String>,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    duration_ms: i64,
    tool_calls: i64,
    tool_errors: i64,
    cost: f64,
    ingest: f64,
    generate: f64,
    project_label: Option<String>,
    branch: Option<String>,
    origin: Option<String>,
    ai_title: Option<String>,
    goal_key: Option<String>,
    is_sidechain: bool,
    work_tags: Option<String>,
    agent_names: Option<String>,
    user_msgs: i64,
    wall_ms: i64,
    active_ms: i64,
    compacts: i64,
    rework: f64,
    first_prompt: Option<String>,
    abandoned: bool,
}

struct TurnCache {
    entries: HashMap<String, Arc<Vec<TurnRecord>>>,
}

thread_local! {
    static TURN_CACHE: RefCell<Option<TurnCache>> = const { RefCell::new(None) };
}

fn turn_cache_key(range: &ResolvedRange, filters: &Filters, force_sidechain: bool) -> String {
    format!(
        "{}:{}:{force_sidechain}:{}",
        range.from,
        range.to,
        serde_json::to_string(filters).unwrap_or_default(),
    )
}

/// Reuse the same filtered turn rows while assembling a dashboard response.
/// The cache is deliberately thread-local and scoped to one request: it avoids
/// repeated scans without retaining a potentially large analytics database in
/// process memory after the response has been sent.
fn with_turn_cache<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    TURN_CACHE.with(|cache| {
        debug_assert!(cache.borrow().is_none(), "turn cache scopes must not nest");
        *cache.borrow_mut() = Some(TurnCache {
            entries: HashMap::new(),
        });
    });
    let result = f();
    TURN_CACHE.with(|cache| *cache.borrow_mut() = None);
    result
}

fn read_turns(
    conn: &Connection,
    range: &ResolvedRange,
    filters: &Filters,
    force_sidechain: bool,
) -> Result<Arc<Vec<TurnRecord>>, String> {
    let cache_key = turn_cache_key(range, filters, force_sidechain);
    if let Some(cached) = TURN_CACHE.with(|cache| {
        cache
            .borrow()
            .as_ref()
            .and_then(|value| value.entries.get(&cache_key).cloned())
    }) {
        return Ok(cached);
    }
    let filter = build_where(range, filters, force_sidechain);
    let sql = format!("{TURN_SELECT} WHERE {}", filter.sql);
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|err| format!("prepare turn query: {err}"))?;
    let rows = stmt
        .query_map(params_from_iter(filter.params.iter()), |row| {
            Ok(TurnRecord {
                kind: row.get(0)?,
                session_id: row.get(1)?,
                seq: row.get(2)?,
                ts: row.get(3)?,
                model: row.get(4)?,
                family: row.get(5)?,
                effort: row.get(6)?,
                input: row.get(7)?,
                output: row.get(8)?,
                cache_read: row.get(9)?,
                cache_write: row.get::<_, i64>(10)? + row.get::<_, i64>(11)?,
                reasoning: row.get(12)?,
                duration_ms: row.get::<_, Option<i64>>(13)?.unwrap_or(0),
                tool_calls: row.get(14)?,
                tool_errors: row.get(15)?,
                cost: row.get(16)?,
                ingest: row.get(17)?,
                generate: row.get(18)?,
                project_label: row.get(20)?,
                branch: row.get(21)?,
                origin: row.get(22)?,
                ai_title: row.get(23)?,
                goal_key: row.get(24)?,
                is_sidechain: row.get::<_, i64>(25)? != 0,
                work_tags: row.get(26)?,
                agent_names: row.get(27)?,
                user_msgs: row.get(29)?,
                wall_ms: row.get::<_, Option<i64>>(30)?.unwrap_or(0),
                active_ms: row.get::<_, Option<i64>>(31)?.unwrap_or(0),
                compacts: row.get(32)?,
                rework: row.get(33)?,
                first_prompt: row.get(34)?,
                abandoned: row.get::<_, i64>(35)? != 0,
            })
        })
        .map_err(|err| format!("run turn query: {err}"))?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| format!("turn row: {err}"))?);
    }
    let turns = Arc::new(out);
    TURN_CACHE.with(|cache| {
        if let Some(cache) = cache.borrow_mut().as_mut() {
            cache.entries.insert(cache_key, turns.clone());
        }
    });
    Ok(turns)
}

// ---------------------------------------------------------------------------
// Accumulators
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
struct TokenAcc {
    turns: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    cost: f64,
    ingest: f64,
    generate: f64,
    duration_ms: i64,
    timed_turns: i64,
    tool_calls: i64,
    tool_errors: i64,
    first_used: Option<i64>,
    last_used: Option<i64>,
}

impl TokenAcc {
    fn add(&mut self, turn: &TurnRecord) {
        self.turns += 1;
        self.input += turn.input;
        self.output += turn.output;
        self.cache_read += turn.cache_read;
        self.cache_write += turn.cache_write;
        self.reasoning += turn.reasoning;
        self.cost += turn.cost;
        self.ingest += turn.ingest;
        self.generate += turn.generate;
        self.tool_calls += turn.tool_calls;
        self.tool_errors += turn.tool_errors;
        if turn.duration_ms > 0 {
            self.duration_ms += turn.duration_ms;
            self.timed_turns += 1;
        }
        self.first_used = Some(self.first_used.map_or(turn.ts, |v| v.min(turn.ts)));
        self.last_used = Some(self.last_used.map_or(turn.ts, |v| v.max(turn.ts)));
    }

    /// `cache_read / (cache_read + input + cache_write)`. Higher is cheaper.
    fn cache_hit_rate(&self) -> f64 {
        let denominator = self.cache_read + self.input + self.cache_write;
        if denominator <= 0 {
            0.0
        } else {
            self.cache_read as f64 / denominator as f64
        }
    }

    /// Output tokens produced per dollar of estimated spend.
    fn output_density(&self) -> f64 {
        if self.cost <= 0.0 {
            0.0
        } else {
            self.output as f64 / self.cost
        }
    }

    fn avg_turn_ms(&self) -> f64 {
        if self.timed_turns == 0 {
            0.0
        } else {
            self.duration_ms as f64 / self.timed_turns as f64
        }
    }
}

fn turn_tokens(turn: &TurnRecord) -> i64 {
    turn.input + turn.output + turn.cache_read + turn.cache_write
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceClassCoverage {
    pub models: Vec<String>,
    pub tokens: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceCoverage {
    pub priced: PriceClassCoverage,
    pub local: PriceClassCoverage,
    pub internal: PriceClassCoverage,
    pub flat: PriceClassCoverage,
    pub reported: PriceClassCoverage,
    pub unknown: PriceClassCoverage,
    pub covered_token_ratio: f64,
}

#[derive(Default)]
pub(crate) struct PriceCoverageAcc {
    priced: (BTreeSet<String>, i64),
    local: (BTreeSet<String>, i64),
    internal: (BTreeSet<String>, i64),
    flat: (BTreeSet<String>, i64),
    reported: (BTreeSet<String>, i64),
    unknown: (BTreeSet<String>, i64),
}

impl PriceCoverageAcc {
    fn add(&mut self, turn: &TurnRecord, prices: &PriceTable) {
        self.add_model_tokens(turn.model.as_deref(), turn_tokens(turn), prices);
    }

    pub(crate) fn add_model_tokens(
        &mut self,
        model: Option<&str>,
        tokens: i64,
        prices: &PriceTable,
    ) {
        let class = model
            .map(|model| prices.classify(model))
            .unwrap_or(ModelClass::Unknown);
        let target = match class {
            ModelClass::Priced => &mut self.priced,
            ModelClass::Local => &mut self.local,
            ModelClass::Internal => &mut self.internal,
            ModelClass::Flat => &mut self.flat,
            ModelClass::Reported => &mut self.reported,
            ModelClass::Unknown => &mut self.unknown,
        };
        if let Some(model) = model {
            target.0.insert(model.to_string());
        }
        target.1 += tokens;
    }

    pub(crate) fn finish(&self) -> PriceCoverage {
        let as_coverage = |entry: &(BTreeSet<String>, i64)| PriceClassCoverage {
            models: entry.0.iter().cloned().collect(),
            tokens: entry.1,
        };
        // Internal rows (<synthetic>) have no cost concept at all, so they sit
        // outside the ratio: the label answers "of the tokens that could carry
        // a cost, how many are priced?"
        let total = self.priced.1 + self.local.1 + self.flat.1 + self.reported.1 + self.unknown.1;
        let covered = self.priced.1 + self.local.1 + self.flat.1 + self.reported.1;
        PriceCoverage {
            priced: as_coverage(&self.priced),
            local: as_coverage(&self.local),
            internal: as_coverage(&self.internal),
            flat: as_coverage(&self.flat),
            reported: as_coverage(&self.reported),
            unknown: as_coverage(&self.unknown),
            covered_token_ratio: if total > 0 {
                covered as f64 / total as f64
            } else {
                1.0
            },
        }
    }
}

fn price_coverage(turns: &[TurnRecord], prices: &PriceTable) -> PriceCoverage {
    let mut coverage = PriceCoverageAcc::default();
    for turn in turns {
        coverage.add(turn, prices);
    }
    coverage.finish()
}

#[derive(Debug, Clone)]
struct SessionAcc {
    project_label: Option<String>,
    ai_title: Option<String>,
    first_prompt: Option<String>,
    tags: Vec<String>,
    user_msgs: i64,
    wall_ms: i64,
    active_ms: i64,
    rework: f64,
    abandoned: bool,
    families: BTreeSet<String>,
    tokens: TokenAcc,
}

fn parse_json_array(value: Option<&str>) -> Vec<String> {
    value
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default()
}

/// One pass over the turn rows, producing everything the reports need.
struct Pass {
    totals: TokenAcc,
    sessions: BTreeMap<SessionKey, SessionAcc>,
    by_provider: BTreeMap<String, TokenAcc>,
    by_family: BTreeMap<String, TokenAcc>,
    by_raw: BTreeMap<String, TokenAcc>,
    provider_sessions: BTreeMap<String, HashSet<SessionKey>>,
    family_sessions: BTreeMap<String, HashSet<SessionKey>>,
    raw_sessions: BTreeMap<String, HashSet<SessionKey>>,
    provider_effort: BTreeMap<(String, String), TokenAcc>,
    family_effort: BTreeMap<(String, String), TokenAcc>,
    price_coverage: PriceCoverageAcc,
    model_classes: BTreeMap<String, ModelClass>,
    provider_model_classes: BTreeMap<String, BTreeSet<ModelClass>>,
    family_model_classes: BTreeMap<String, BTreeSet<ModelClass>>,
    tag_model: BTreeMap<(String, String), TokenAcc>,
    tag_model_sessions: BTreeMap<(String, String), HashSet<SessionKey>>,
}

fn run_pass(turns: &[TurnRecord], prices: &PriceTable) -> Pass {
    let mut pass = Pass {
        totals: TokenAcc::default(),
        sessions: BTreeMap::new(),
        by_provider: BTreeMap::new(),
        by_family: BTreeMap::new(),
        by_raw: BTreeMap::new(),
        provider_sessions: BTreeMap::new(),
        family_sessions: BTreeMap::new(),
        raw_sessions: BTreeMap::new(),
        provider_effort: BTreeMap::new(),
        family_effort: BTreeMap::new(),
        price_coverage: PriceCoverageAcc::default(),
        model_classes: BTreeMap::new(),
        provider_model_classes: BTreeMap::new(),
        family_model_classes: BTreeMap::new(),
        tag_model: BTreeMap::new(),
        tag_model_sessions: BTreeMap::new(),
    };
    for turn in turns {
        let key: SessionKey = (turn.kind.clone(), turn.session_id.clone());
        pass.totals.add(turn);
        pass.price_coverage.add(turn, prices);

        let entry = pass
            .sessions
            .entry(key.clone())
            .or_insert_with(|| SessionAcc {
                project_label: turn.project_label.clone(),
                ai_title: turn.ai_title.clone(),
                first_prompt: turn.first_prompt.clone(),
                tags: parse_json_array(turn.work_tags.as_deref()),
                user_msgs: turn.user_msgs,
                wall_ms: turn.wall_ms,
                active_ms: turn.active_ms,
                rework: turn.rework,
                abandoned: turn.abandoned,
                families: BTreeSet::new(),
                tokens: TokenAcc::default(),
            });
        entry.tokens.add(turn);

        let provider = turn
            .model
            .as_deref()
            .map(|model| prices.provider(model).as_str().to_string())
            .unwrap_or_else(|| "other".to_string());
        let model_class = turn
            .model
            .as_deref()
            .map(|model| prices.classify(model))
            .unwrap_or(ModelClass::Unknown);
        pass.by_provider
            .entry(provider.clone())
            .or_default()
            .add(turn);
        pass.provider_sessions
            .entry(provider.clone())
            .or_default()
            .insert(key.clone());
        pass.provider_model_classes
            .entry(provider.clone())
            .or_default()
            .insert(model_class);
        let effort = turn.effort.clone().unwrap_or_else(|| "(none)".to_string());
        pass.provider_effort
            .entry((provider, effort.clone()))
            .or_default()
            .add(turn);

        if let Some(model) = &turn.model {
            pass.model_classes.insert(model.clone(), model_class);
            pass.by_raw.entry(model.clone()).or_default().add(turn);
            pass.raw_sessions
                .entry(model.clone())
                .or_default()
                .insert(key.clone());
        }

        if let Some(family) = &turn.family {
            pass.family_model_classes
                .entry(family.clone())
                .or_default()
                .insert(model_class);
            entry.families.insert(family.clone());
            pass.by_family.entry(family.clone()).or_default().add(turn);
            pass.family_sessions
                .entry(family.clone())
                .or_default()
                .insert(key.clone());

            pass.family_effort
                .entry((family.clone(), effort))
                .or_default()
                .add(turn);

            let tags = entry.tags.clone();
            for tag in tags {
                pass.tag_model
                    .entry((tag.clone(), family.clone()))
                    .or_default()
                    .add(turn);
                pass.tag_model_sessions
                    .entry((tag, family.clone()))
                    .or_default()
                    .insert(key.clone());
            }
        }
    }

    pass
}

fn stable_avg_rework<F>(keys: &HashSet<SessionKey>, mut value_for: F) -> f64
where
    F: FnMut(&SessionKey) -> Option<f64>,
{
    if keys.is_empty() {
        return 0.0;
    }

    let mut ordered_keys: Vec<&SessionKey> = keys.iter().collect();
    ordered_keys.sort_unstable();
    let sum: f64 = ordered_keys
        .into_iter()
        .filter_map(&mut value_for)
        .sum();
    sum / keys.len() as f64
}

fn avg_rework(sessions: &BTreeMap<SessionKey, SessionAcc>, keys: &HashSet<SessionKey>) -> f64 {
    stable_avg_rework(keys, |key| sessions.get(key).map(|session| session.rework))
}

#[cfg(test)]
mod stable_rework_tests {
    use super::{stable_avg_rework, SessionKey};
    use std::collections::{HashMap, HashSet};

    #[test]
    fn average_is_independent_of_hash_set_iteration_order() {
        let a: SessionKey = ("codex".into(), "a".into());
        let b: SessionKey = ("codex".into(), "b".into());
        let c: SessionKey = ("codex".into(), "c".into());
        let values = HashMap::from([(a.clone(), 1.0), (b.clone(), 1.0), (c.clone(), 1.0e16)]);
        let first = HashSet::from([a.clone(), b.clone(), c.clone()]);
        let second = HashSet::from([c, b, a]);

        let average = |keys: &HashSet<SessionKey>| {
            stable_avg_rework(keys, |key| values.get(key).copied())
        };
        assert_eq!(average(&first).to_bits(), average(&second).to_bits());
        assert_eq!(average(&first).to_bits(), ((1.0_f64 + 1.0 + 1.0e16) / 3.0).to_bits());
    }
}

// ---------------------------------------------------------------------------
// Shared response pieces
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeOut {
    pub from: i64,
    pub to: i64,
    pub label: String,
}

/// Execution measurements attached to every top-level report response.
///
/// `sql_ms` is the time spent materialising the filtered turn rows (or, for
/// SQL-native reports, their report queries); `build_ms` is the remaining
/// report assembly time. `path` records whether a report read a day rollup.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimings {
    pub sql_ms: u64,
    pub rows_scanned: u64,
    /// Logical report-row units and raw aggregate/stream turns, not physical I/O.
    /// Report-specific counting units are documented in ailog-usage-grass.md.
    pub raw_rows: u64,
    pub rollup_rows: u64,
    pub raw_turns: u64,
    /// False when a DISTINCT-key query did not count its input turns.
    pub raw_turns_measured: bool,
    pub build_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_prepare: Option<SessionPreparationTimings>,
    pub path: &'static str,
}

/// Measured once when a session period is prepared, never copied into cache hits.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreparationTimings {
    pub aggregate_us: u64,
    pub node_sql_us: u64,
    pub path_us: u64,
}

// Deserialize the path into an owned string before mapping to known static
// values. Deriving over &'static str would require a borrowed 'static input
// and prevent reports from implementing DeserializeOwned.
impl<'de> Deserialize<'de> for ReportTimings {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct StoredTimings {
            sql_ms: u64,
            rows_scanned: u64,
            #[serde(default)] raw_rows: u64,
            #[serde(default)] rollup_rows: u64,
            #[serde(default)] raw_turns: u64,
            #[serde(default)] raw_turns_measured: bool,
            build_ms: u64,
            path: String,
            #[serde(default)] session_prepare: Option<SessionPreparationTimings>,
        }
        let stored = StoredTimings::deserialize(d)?;
        let path = match stored.path.as_str() {
            "raw" => "raw",
            "rollup" => "rollup",
            "hybrid" => "hybrid",
            value => return Err(serde::de::Error::custom(format!("unknown report path: {value}"))),
        };
        Ok(Self { sql_ms: stored.sql_ms, rows_scanned: stored.rows_scanned, raw_rows: stored.raw_rows, rollup_rows: stored.rollup_rows, raw_turns: stored.raw_turns, raw_turns_measured: stored.raw_turns_measured, build_ms: stored.build_ms, path, session_prepare: stored.session_prepare })
    }
}

impl Default for ReportTimings {
    fn default() -> Self {
        Self {
            sql_ms: 0,
            rows_scanned: 0,
            raw_rows: 0,
            rollup_rows: 0,
            raw_turns: 0,
            raw_turns_measured: true,
            build_ms: 0,
            session_prepare: None,
            path: "raw",
        }
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

/// SQLite's aggregate order and a raw Rust scan can differ by one floating
/// point ulp.  Cost is a display/reporting value, so normalise it at the two
/// migrated response boundaries to retain byte-for-byte report equivalence.
fn report_cost(value: f64) -> f64 {
    (value * 1_000_000_000_000.0).round() / 1_000_000_000_000.0
}

fn measured_turns(
    conn: &Connection,
    range: &ResolvedRange,
    filters: &Filters,
    force_sidechain: bool,
    timings: &mut ReportTimings,
) -> Result<Arc<Vec<TurnRecord>>, String> {
    let started = Instant::now();
    let turns = read_turns(conn, range, filters, force_sidechain)?;
    timings.sql_ms = timings.sql_ms.saturating_add(elapsed_ms(started));
    timings.rows_scanned = timings.rows_scanned.saturating_add(turns.len() as u64);
    timings.raw_rows += turns.len() as u64;
    timings.raw_turns += turns.len() as u64;
    Ok(turns)
}

fn timed_sql<T>(timings: &mut ReportTimings, query: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let started = Instant::now();
    let result = query();
    timings.sql_ms = timings.sql_ms.saturating_add(elapsed_ms(started));
    result
}

fn measured_raw_aggregate_span(conn: &Connection, from: i64, to: i64, filters: &Filters,
    timings: &mut ReportTimings) -> Result<Vec<AggregateRow>, String> {
    let rows = timed_sql(timings, || aggregate_raw_span(conn, from, to, filters))?;
    timings.raw_rows += rows.len() as u64;
    timings.raw_turns += rows.iter().map(|row| row.turns.max(0) as u64).sum::<u64>();
    timings.rows_scanned += rows.len() as u64;
    Ok(rows)
}

fn finish_timings(mut timings: ReportTimings, started: Instant) -> ReportTimings {
    timings.build_ms = elapsed_ms(started).saturating_sub(timings.sql_ms);
    timings
}

pub fn log_report_timings(report: &str, timings: ReportTimings) {
    crate::diag::log(&format!(
        "[ailog] report={report} path={} sql_ms={} rows_scanned={} build_ms={} raw_rows={} rollup_rows={} raw_turns={} raw_turns_measured={}",
        timings.path, timings.sql_ms, timings.rows_scanned, timings.build_ms, timings.raw_rows, timings.rollup_rows, timings.raw_turns, timings.raw_turns_measured
    ));
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub sessions: i64,
    pub turns: i64,
    pub user_messages: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
    pub cost_usd: f64,
    pub wall_ms: i64,
    pub active_ms: i64,
    pub projects: i64,
    pub models: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparePrevious {
    pub sessions_pct: Option<f64>,
    pub cost_pct: Option<f64>,
    pub tokens_pct: Option<f64>,
    pub rework_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    pub model: String,
    pub family: String,
    pub sessions: i64,
    pub turns: i64,
    pub user_messages: i64,
    pub cost_usd: f64,
    pub ingest_cost_usd: f64,
    pub generate_cost_usd: f64,
    pub share_pct: f64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
    pub cache_hit_rate: f64,
    pub output_density: f64,
    pub duration_ms: i64,
    pub avg_turn_ms: f64,
    pub avg_rework: f64,
    pub tool_error_rate: f64,
    pub abandoned_rate: f64,
    pub first_used_at: i64,
    pub last_used_at: i64,
    pub by_effort: Vec<EffortRow>,
    pub model_class: ModelClass,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortRow {
    pub effort: String,
    pub turns: i64,
    pub cost_usd: f64,
    pub input: i64,
    pub output: i64,
    pub avg_turn_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub project_label: String,
    pub sessions: i64,
    pub cost_usd: f64,
    pub share_pct: f64,
    pub top_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TitleRow {
    pub title: String,
    pub kind: String,
    pub session_id: String,
    pub cost_usd: f64,
    pub turns: i64,
    pub rework_score: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReworkSummary {
    pub avg_score: f64,
    pub tool_error_rate: f64,
    pub correction_hits: i64,
    pub churn_files: i64,
    pub abandoned_sessions: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexFreshness {
    pub last_indexed_at: i64,
    pub stale_files: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub range: RangeOut,
    pub totals: Totals,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_totals: Option<Totals>,
    #[serde(default)]
    pub accounting: AccountingTotals,
    pub compare_previous: ComparePrevious,
    pub top_models: Vec<ModelRow>,
    pub mixed_model_sessions: i64,
    pub top_projects: Vec<ProjectRow>,
    pub top_titles: Vec<TitleRow>,
    pub rework: ReworkSummary,
    pub excluded_internal: ExcludedInternal,
    pub cache_hit_rate: f64,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub index_freshness: IndexFreshness,
    pub timings: ReportTimings,
    /// Reminder for the UI: these are metered-equivalent estimates, not bills.
    pub cost_note: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedInternal {
    pub sessions: i64,
    pub cost_usd: f64,
}

pub const COST_NOTE: &str = "コスト相当は実際の請求額とは別の目安です。単価のあるモデルは定額プランでも公表単価か手入力の単価で換算し、Grok は記録された金額を使います。定額専用モデルとローカル実行は利用量だけを集計し、価格不明の分は推定せず金額から除きます。円表示には設定したドル円レートを使います。";

// ---------------------------------------------------------------------------
// Rework aggregation helper
// ---------------------------------------------------------------------------

fn rework_summary(
    conn: &Connection,
    sessions: &BTreeMap<SessionKey, SessionAcc>,
) -> Result<ReworkSummary, String> {
    if sessions.is_empty() {
        return Ok(ReworkSummary::default());
    }
    let mut summary = ReworkSummary::default();
    let mut total_errors = 0;
    let mut total_calls = 0;
    let keys: Vec<_> = sessions.keys().cloned().collect();
    for chunk in keys.chunks(200) {
        let requested = std::iter::repeat("(?, ?)")
            .take(chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "WITH requested(kind, session_id) AS (VALUES {requested}) \
             SELECT COALESCE(SUM(r.tool_error_count), 0), COALESCE(SUM(r.tool_call_count), 0), \
                    COALESCE(SUM(r.correction_count), 0), COALESCE(SUM(r.churn_files), 0), \
                    COALESCE(SUM(r.abandoned <> 0), 0), \
                    COALESCE(AVG(COALESCE(r.score, 0.0)), 0.0) \
             FROM requested q LEFT JOIN rework r \
             ON r.kind = q.kind AND r.session_id = q.session_id"
        );
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for (kind, session_id) in chunk {
            params.push(SqlValue::Text(kind.clone()));
            params.push(SqlValue::Text(session_id.clone()));
        }
        let (errors, calls, correction_hits, churn_files, abandoned_sessions, avg_score) = conn
            .query_row(&sql, params_from_iter(params.iter()), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, f64>(5)?,
                ))
            })
            .map_err(|err| format!("aggregate rework: {err}"))?;
        summary.correction_hits += correction_hits;
        summary.churn_files += churn_files;
        summary.abandoned_sessions += abandoned_sessions;
        summary.avg_score += avg_score * chunk.len() as f64;
        total_errors += errors;
        total_calls += calls;
    }
    summary.avg_score /= sessions.len() as f64;
    summary.tool_error_rate = if total_calls > 0 { total_errors as f64 / total_calls as f64 } else { 0.0 };
    Ok(summary)
}

fn pct_change(current: f64, previous: f64) -> Option<f64> {
    if previous.abs() < f64::EPSILON {
        None
    } else {
        Some((current - previous) / previous * 100.0)
    }
}

#[cfg(test)]
mod pct_change_tests {
    use super::pct_change;

    #[test]
    fn zero_baseline_has_no_defined_percentage() {
        assert_eq!(pct_change(0.0, 0.0), None);
        assert_eq!(pct_change(10.0, 0.0), None);
        assert_eq!(pct_change(15.0, 10.0), Some(50.0));
    }
}

fn build_model_rows(pass: &Pass, granularity: &str, prices: &PriceTable) -> Vec<ModelRow> {
    let (source, session_index) = match granularity {
        "raw" => (&pass.by_raw, &pass.raw_sessions),
        "provider" => (&pass.by_provider, &pass.provider_sessions),
        _ => (&pass.by_family, &pass.family_sessions),
    };
    let total_cost: f64 = pass.totals.cost;

    let mut rows: Vec<ModelRow> = source
        .iter()
        .map(|(name, acc)| {
            let keys = session_index.get(name).cloned().unwrap_or_default();
            let user_messages: i64 = keys
                .iter()
                .filter_map(|key| pass.sessions.get(key))
                .map(|session| session.user_msgs)
                .sum();
            // "Abandoned" means the transcript ends on a tool invocation with
            // no closing message — the stored flag, not a rework proxy.
            let abandoned = keys
                .iter()
                .filter_map(|key| pass.sessions.get(key))
                .filter(|session| session.abandoned)
                .count();
            let family = if granularity == "raw" {
                normalize(name).family
            } else {
                name.clone()
            };
            let effort_index = if granularity == "provider" {
                &pass.provider_effort
            } else {
                &pass.family_effort
            };
            let effort_key = if granularity == "provider" {
                name
            } else {
                &family
            };
            let by_effort = effort_index
                .iter()
                .filter(|((model, _), _)| model == effort_key)
                .map(|((_, effort), acc)| EffortRow {
                    effort: effort.clone(),
                    turns: acc.turns,
                    cost_usd: acc.cost,
                    input: acc.input,
                    output: acc.output,
                    avg_turn_ms: acc.avg_turn_ms(),
                })
                .collect();

            let model_class = if granularity == "raw" {
                pass.model_classes
                    .get(name)
                    .copied()
                    .unwrap_or_else(|| prices.classify(name))
            } else {
                let classes = if granularity == "provider" {
                    pass.provider_model_classes.get(name)
                } else {
                    pass.family_model_classes.get(name)
                };
                match classes {
                    Some(classes) if classes.len() == 1 => {
                        *classes.iter().next().expect("non-empty class set")
                    }
                    Some(classes) if classes.contains(&ModelClass::Unknown) => ModelClass::Unknown,
                    _ => ModelClass::Priced,
                }
            };

            ModelRow {
                model: name.clone(),
                family,
                sessions: keys.len() as i64,
                turns: acc.turns,
                user_messages,
                cost_usd: acc.cost,
                ingest_cost_usd: acc.ingest,
                generate_cost_usd: acc.generate,
                share_pct: if total_cost > 0.0 {
                    acc.cost / total_cost * 100.0
                } else {
                    0.0
                },
                input: acc.input,
                output: acc.output,
                cache_read: acc.cache_read,
                cache_write: acc.cache_write,
                reasoning: acc.reasoning,
                cache_hit_rate: acc.cache_hit_rate(),
                output_density: acc.output_density(),
                duration_ms: acc.duration_ms,
                avg_turn_ms: acc.avg_turn_ms(),
                avg_rework: avg_rework(&pass.sessions, &keys),
                tool_error_rate: if acc.tool_calls > 0 {
                    acc.tool_errors as f64 / acc.tool_calls as f64
                } else {
                    0.0
                },
                abandoned_rate: if keys.is_empty() {
                    0.0
                } else {
                    abandoned as f64 / keys.len() as f64
                },
                first_used_at: acc.first_used.unwrap_or(0),
                last_used_at: acc.last_used.unwrap_or(0),
                by_effort,
                model_class,
            }
        })
        .collect();

    rows.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.turns.cmp(&a.turns))
            .then_with(|| a.model.cmp(&b.model))
    });
    rows
}

pub(crate) fn index_freshness(conn: &Connection) -> IndexFreshness {
    let last_indexed_at = conn
        .query_row(
            "SELECT value FROM index_state WHERE key = 'last_finished_at'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let stale_files = conn
        .query_row(
            "SELECT COUNT(*) FROM source_file WHERE parsed_bytes < size_bytes \
             OR parse_error IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0);
    IndexFreshness {
        last_indexed_at,
        stale_files,
    }
}

static PRICE_CACHE: OnceLock<Mutex<(u64, Arc<PriceTable>)>> = OnceLock::new();

fn price_cache_generation(conn: &Connection) -> Result<u64, String> {
    let generation = conn
        .query_row(
            "SELECT value FROM index_state WHERE key = 'price_generation'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let database_path = conn
        .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
        .map_err(|err| format!("read price cache database path: {err}"))?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    database_path.hash(&mut hasher);
    generation.hash(&mut hasher);
    Ok(hasher.finish())
}

fn cached_prices(conn: &Connection) -> Result<Arc<PriceTable>, String> {
    let generation = price_cache_generation(conn)?;
    let cache = PRICE_CACHE.get_or_init(|| Mutex::new((u64::MAX, Arc::new(PriceTable::default()))));
    let mut cached = cache.lock().unwrap_or_else(|err| err.into_inner());
    if cached.0 != generation {
        *cached = (generation, Arc::new(PriceTable::load(conn)?));
    }
    Ok(cached.1.clone())
}

// ---------------------------------------------------------------------------
// ailog_overview
// ---------------------------------------------------------------------------

fn pass_totals(pass: &Pass) -> Totals {
    let sessions_count = pass.sessions.len() as i64;
    let projects: BTreeSet<String> = pass
        .sessions
        .values()
        .filter_map(|session| session.project_label.clone())
        .collect();

    Totals {
        sessions: sessions_count,
        turns: pass.totals.turns,
        user_messages: pass.sessions.values().map(|s| s.user_msgs).sum(),
        input: pass.totals.input,
        output: pass.totals.output,
        cache_read: pass.totals.cache_read,
        cache_write: pass.totals.cache_write,
        reasoning: pass.totals.reasoning,
        cost_usd: pass.totals.cost,
        wall_ms: pass.sessions.values().map(|s| s.wall_ms).sum(),
        active_ms: pass.sessions.values().map(|s| s.active_ms).sum(),
        projects: projects.len() as i64,
        models: pass.by_family.len() as i64,
    }
}

fn overview_from_pass(
    conn: &Connection,
    resolved: ResolvedRange,
    label: String,
    prices: Arc<PriceTable>,
    pass: Pass,
    previous: Pass,
    internal_pass: Pass,
    timings: ReportTimings,
    started: Instant,
) -> Result<Overview, String> {
    let totals = pass_totals(&pass);
    let sessions_count = totals.sessions;
    let previous_totals = Some(pass_totals(&previous));

    let previous_rework = rework_summary(conn, &previous.sessions)?;
    let current_rework = rework_summary(conn, &pass.sessions)?;

    let compare_previous = ComparePrevious {
        sessions_pct: pct_change(sessions_count as f64, previous.sessions.len() as f64),
        cost_pct: pct_change(pass.totals.cost, previous.totals.cost),
        tokens_pct: pct_change(
            (pass.totals.input + pass.totals.output + pass.totals.cache_read) as f64,
            (previous.totals.input + previous.totals.output + previous.totals.cache_read) as f64,
        ),
        rework_pct: pct_change(current_rework.avg_score, previous_rework.avg_score),
    };

    // Projects, ranked by cost, with their most expensive title attached.
    let mut project_cost: BTreeMap<String, (f64, i64, Option<(f64, String)>)> = BTreeMap::new();
    for session in pass.sessions.values() {
        let Some(label) = &session.project_label else {
            continue;
        };
        let entry = project_cost.entry(label.clone()).or_insert((0.0, 0, None));
        entry.0 += session.tokens.cost;
        entry.1 += 1;
        let title = session
            .ai_title
            .clone()
            .or_else(|| session.first_prompt.clone());
        if let Some(title) = title {
            if entry
                .2
                .as_ref()
                .map_or(true, |(cost, _)| session.tokens.cost > *cost)
            {
                entry.2 = Some((session.tokens.cost, title));
            }
        }
    }
    let mut top_projects: Vec<ProjectRow> = project_cost
        .into_iter()
        .map(|(label, (cost, count, title))| ProjectRow {
            project_label: label,
            sessions: count,
            cost_usd: cost,
            share_pct: if pass.totals.cost > 0.0 {
                cost / pass.totals.cost * 100.0
            } else {
                0.0
            },
            top_title: title.map(|(_, value)| value),
        })
        .collect();
    top_projects.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    top_projects.truncate(20);

    let mut top_titles: Vec<TitleRow> = pass
        .sessions
        .iter()
        .filter_map(|((kind, session_id), session)| {
            let title = session
                .ai_title
                .clone()
                .or_else(|| session.first_prompt.clone())?;
            Some(TitleRow {
                title,
                kind: kind.clone(),
                session_id: session_id.clone(),
                cost_usd: session.tokens.cost,
                turns: session.tokens.turns,
                rework_score: session.rework,
            })
        })
        .collect();
    top_titles.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    top_titles.truncate(20);

    let timings = finish_timings(timings, started);
    Ok(Overview {
        cache: None,
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        totals,
        previous_totals,
        accounting: AccountingTotals::default(),
        compare_previous,
        top_models: build_model_rows(&pass, "family", &prices),
        mixed_model_sessions: pass
            .sessions
            .values()
            .filter(|session| session.families.len() >= 2)
            .count() as i64,
        top_projects,
        top_titles,
        rework: current_rework,
        excluded_internal: ExcludedInternal {
            sessions: internal_pass.sessions.len() as i64,
            cost_usd: internal_pass.totals.cost,
        },
        cache_hit_rate: pass.totals.cache_hit_rate(),
        price_source: prices.source_summary(),
        price_coverage: pass.price_coverage.finish(),
        index_freshness: index_freshness(conn),
        timings,
        cost_note: COST_NOTE.to_string(),
    })
}

fn overview_raw(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<Overview, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    let turns = measured_turns(conn, &resolved, filters, false, &mut timings)?;
    let pass = run_pass(&turns, &prices);
    let span = (resolved.to - resolved.from).max(0).saturating_add(1);
    let previous_range = ResolvedRange {
        from: resolved.from.saturating_sub(span),
        to: resolved.from.saturating_sub(1),
    };
    let previous_turns = measured_turns(conn, &previous_range, filters, false, &mut timings)?;
    let previous = run_pass(&previous_turns, &prices);
    let mut internal_filters = filters.clone();
    internal_filters.origins = vec!["ailog-internal".to_string()];
    let internal_turns = measured_turns(conn, &resolved, &internal_filters, false, &mut timings)?;
    let internal_pass = run_pass(&internal_turns, &prices);
    overview_from_pass(
        conn,
        resolved,
        label,
        prices,
        pass,
        previous,
        internal_pass,
        timings,
        started,
    )
}

// ---------------------------------------------------------------------------
// ailog_series
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct SeriesOptions {
    pub bucket: String,
    pub group_by: String,
}

impl Default for SeriesOptions {
    fn default() -> Self {
        Self {
            bucket: "day".to_string(),
            group_by: "none".to_string(),
        }
    }
}

#[cfg(test)]
mod camel_case_ipc_tests {
    use super::SeriesOptions;
    use crate::ailog::Filters;
    use serde_json::json;

    #[test]
    fn series_options_reads_camel_case_group_by() {
        let options: SeriesOptions =
            serde_json::from_value(json!({"groupBy": "model_raw"})).expect("SeriesOptions");
        assert_eq!(options.group_by, "model_raw");
    }

    #[test]
    fn filters_reads_camel_case_include_sidechain() {
        let filters: Filters =
            serde_json::from_value(json!({"includeSidechain": true})).expect("Filters");
        assert!(filters.include_sidechain);
    }

    #[test]
    fn pivot_options_reads_camel_case_axes() {
        let options: super::PivotOptions = serde_json::from_value(json!({
            "rowBy": "project",
            "colBy": "model_raw"
        }))
        .expect("PivotOptions");
        assert_eq!(options.row_by, "project");
        assert_eq!(options.col_by, "model_raw");
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesGroup {
    pub group: String,
    pub turns: i64,
    pub sessions: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    /// 5m and 1h cache writes combined. Reasoning tokens are deliberately not
    /// exposed here: Codex counts them inside `output`, and Claude folds them
    /// into `output` too, so a "total tokens" view that added them would
    /// double-count. See `price::cost_for_turn`.
    pub cache_write: i64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesBucket {
    pub bucket: i64,
    pub turns: i64,
    pub sessions: i64,
    pub cost_usd: f64,
    pub groups: Vec<SeriesGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub range: RangeOut,
    pub bucket: String,
    pub group_by: String,
    pub buckets: Vec<SeriesBucket>,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub cost_note: String,
    pub timings: ReportTimings,
}

/// Minutes east of UTC used to cut day/week/month boundaries (JST).
///
/// 17.2% of recorded turns land in the 15:00-23:59 UTC window, which is already
/// the next day locally; cutting at UTC files them under the previous day. This
/// is a single constant rather than a per-request option so that every ailog
/// surface — series, models, heatmap, digest — agrees on what "a day" is. If
/// one of them read a different offset the same session would appear on two
/// different dates depending on which tab you opened.
pub const DAY_BOUNDARY_OFFSET_MIN: i64 = 9 * 60;

/// Snap a timestamp to the start of its bucket, `offset_min` east of UTC.
/// Pass 0 to get plain UTC bucketing.
pub fn bucket_start_at(ts: i64, bucket: &str, offset_min: i64) -> i64 {
    use chrono::{Datelike, TimeZone, Utc};
    let shift = offset_min * 60_000;
    // Translate into local time, reuse the UTC truncation, translate back.
    let Some(dt) = Utc.timestamp_millis_opt(ts + shift).single() else {
        return ts;
    };
    let day = Utc
        .with_ymd_and_hms(dt.year(), dt.month(), dt.day(), 0, 0, 0)
        .single();
    let local = match bucket {
        "week" => {
            // ISO weeks start on Monday.
            let offset = dt.weekday().num_days_from_monday() as i64;
            day.map(|d| d.timestamp_millis() - offset * 86_400_000)
        }
        "month" => Utc
            .with_ymd_and_hms(dt.year(), dt.month(), 1, 0, 0, 0)
            .single()
            .map(|d| d.timestamp_millis()),
        _ => day.map(|d| d.timestamp_millis()),
    };
    local.map(|ms| ms - shift).unwrap_or(ts)
}

/// Snap a timestamp to the start of its bucket, in local time (JST).
pub fn bucket_start(ts: i64, bucket: &str) -> i64 {
    bucket_start_at(ts, bucket, DAY_BOUNDARY_OFFSET_MIN)
}

fn model_group_value(turn: &TurnRecord, granularity: &str, prices: &PriceTable) -> Option<String> {
    match granularity {
        "raw" => turn.model.clone(),
        "provider" => Some(
            turn.model
                .as_deref()
                .map(|model| prices.provider(model).as_str().to_string())
                .unwrap_or_else(|| "other".to_string()),
        ),
        _ => turn.family.clone(),
    }
}

fn group_value(turn: &TurnRecord, group_by: &str, prices: &PriceTable) -> String {
    match group_by {
        "model" => {
            model_group_value(turn, "family", prices).unwrap_or_else(|| "(unknown)".to_string())
        }
        // Raw model names keep sol / terra / luna apart, which the `gpt-5.6`
        // family bucket hides. Turns with no model recorded (Codex emits
        // `token_count` events without one) share the `(unknown)` label with
        // the family grouping so the two modes stay comparable.
        "model_raw" => {
            model_group_value(turn, "raw", prices).unwrap_or_else(|| "(unknown)".to_string())
        }
        "provider" => model_group_value(turn, "provider", prices)
            .expect("provider grouping always has an other bucket"),
        "kind" => turn.kind.clone(),
        "project" => turn
            .project_label
            .clone()
            .unwrap_or_else(|| "(unknown)".to_string()),
        "effort" => turn.effort.clone().unwrap_or_else(|| "(none)".to_string()),
        "origin" => turn.origin.clone().unwrap_or_else(|| "unknown".to_string()),
        "branch" => turn.branch.clone().unwrap_or_else(|| "(none)".to_string()),
        _ => "all".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Daily-rollup reader
// ---------------------------------------------------------------------------

const DAY_MS: i64 = 86_400_000;

/// The common input shape used for complete days from the rollup table and the
/// at-most-two partial days read from `turn`.  Keeping the session key here is
/// what preserves distinct-session and rework semantics after day aggregation.
#[derive(Debug, Clone)]
struct AggregateRow {
    day: i64,
    kind: String,
    session_id: String,
    model: Option<String>,
    family: Option<String>,
    effort: Option<String>,
    origin: Option<String>,
    project_label: Option<String>,
    branch: Option<String>,
    rework: f64,
    turns: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    cost: f64,
    ingest: f64,
    generate: f64,
    duration_ms: i64,
    timed_turns: i64,
    tool_calls: i64,
    tool_errors: i64,
    first_ts: i64,
    last_ts: i64,
}

impl TokenAcc {
    fn add_aggregate(&mut self, row: &AggregateRow) {
        self.turns += row.turns;
        self.input += row.input;
        self.output += row.output;
        self.cache_read += row.cache_read;
        self.cache_write += row.cache_write;
        self.reasoning += row.reasoning;
        self.cost += row.cost;
        self.ingest += row.ingest;
        self.generate += row.generate;
        self.duration_ms += row.duration_ms;
        self.timed_turns += row.timed_turns;
        self.tool_calls += row.tool_calls;
        self.tool_errors += row.tool_errors;
        self.first_used = Some(
            self.first_used
                .map_or(row.first_ts, |value| value.min(row.first_ts)),
        );
        self.last_used = Some(
            self.last_used
                .map_or(row.last_ts, |value| value.max(row.last_ts)),
        );
    }
}

fn empty_to_none(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}

fn aggregate_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AggregateRow> {
    Ok(AggregateRow {
        day: row.get(0)?,
        kind: row.get(1)?,
        session_id: row.get(2)?,
        model: empty_to_none(row.get(3)?),
        family: empty_to_none(row.get(4)?),
        effort: empty_to_none(row.get(5)?),
        origin: empty_to_none(row.get(6)?),
        project_label: row.get(7)?,
        branch: row.get(8)?,
        rework: row.get(9)?,
        turns: row.get(10)?,
        input: row.get(11)?,
        output: row.get(12)?,
        cache_read: row.get(13)?,
        cache_write: row.get(14)?,
        reasoning: row.get(15)?,
        cost: row.get(16)?,
        ingest: row.get(17)?,
        generate: row.get(18)?,
        duration_ms: row.get(19)?,
        timed_turns: row.get(20)?,
        tool_calls: row.get(21)?,
        tool_errors: row.get(22)?,
        first_ts: row.get(23)?,
        last_ts: row.get(24)?,
    })
}

// Share completed reads across report workers. Never hold the mutex over SQL.
// A transactional source revision and database identity are required; scratch
// databases without that identity and oversized results simply bypass reuse.
struct AggregateCacheEntry {
    revision: String,
    key: String,
    bytes: usize,
    rows: Vec<AggregateRow>,
}

fn aggregate_cache() -> &'static Mutex<Vec<AggregateCacheEntry>> {
    static CACHE: OnceLock<Mutex<Vec<AggregateCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn aggregate_bytes(rows: &[AggregateRow]) -> usize {
    rows.iter().map(|row| std::mem::size_of::<AggregateRow>() + row.kind.len() + row.session_id.len()
        + [&row.model, &row.family, &row.effort, &row.origin, &row.project_label, &row.branch]
            .iter().map(|s| s.as_ref().map_or(0, String::len)).sum::<usize>()).sum()
}

const AGGREGATE_CACHE_BYTES: usize = 32 * 1024 * 1024;

fn collect_aggregate_rows(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
) -> Result<Vec<AggregateRow>, String> {
    let revision = if conn.path().is_some_and(|path| !path.is_empty()) {
        super::report_cache::fingerprint(conn)
    } else { None };
    let key = format!("{}:{sql}:{params:?}", conn.path().unwrap_or_default());
    if let Some(revision) = &revision {
        let mut cache = aggregate_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|entry| &entry.revision == revision);
        if let Some(entry) = cache.iter().find(|entry| entry.key == key) { return Ok(entry.rows.clone()); }
    }
    let mut stmt = conn
        .prepare(sql)
        .map_err(|err| format!("prepare rollup aggregate query: {err}"))?;
    let rows = stmt
        .query_map(params_from_iter(params.iter()), aggregate_row)
        .map_err(|err| format!("run rollup aggregate query: {err}"))?;
    let rows = rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("read rollup aggregate row: {err}"))?;
    let bytes = aggregate_bytes(&rows);
    if let Some(revision) = revision.filter(|before| super::report_cache::fingerprint(conn).as_ref() == Some(before)) {
        if bytes > 0 && bytes <= AGGREGATE_CACHE_BYTES {
            let mut cache = aggregate_cache().lock().unwrap_or_else(|e| e.into_inner());
            cache.retain(|entry| entry.revision == revision && entry.key != key);
            while !cache.is_empty() && (cache.len() >= 4 || cache.iter().map(|entry| entry.bytes).sum::<usize>() + bytes > AGGREGATE_CACHE_BYTES) {
                cache.remove(0);
            }
            cache.push(AggregateCacheEntry { revision, key, bytes, rows: rows.clone() });
        }
    }
    Ok(rows)
}

fn rollup_where(filters: &Filters) -> (String, Vec<SqlValue>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<SqlValue> = Vec::new();
    push_in(&mut clauses, &mut params, "r.kind", &filters.kinds);
    push_in(&mut clauses, &mut params, "r.effort", &filters.efforts);
    push_in(&mut clauses, &mut params, "s.git_branch", &filters.branches);
    push_in(&mut clauses, &mut params, "r.origin", &filters.origins);
    if filters.origins.is_empty() {
        clauses.push("r.origin <> 'ailog-internal'".to_string());
    }
    if !filters.models.is_empty() {
        let holes = vec!["?"; filters.models.len()].join(",");
        clauses.push(format!(
            "(r.model_family IN ({holes}) OR r.model IN ({holes}))"
        ));
        for _ in 0..2 {
            for value in &filters.models {
                params.push(SqlValue::Text(value.clone()));
            }
        }
    }
    if !filters.projects.is_empty() {
        let holes = vec!["?"; filters.projects.len()].join(",");
        clauses.push(format!(
            "(s.project_key IN ({holes}) OR s.project_label IN ({holes}))"
        ));
        for value in &filters.projects {
            params.push(SqlValue::Text(value.to_lowercase()));
        }
        for value in &filters.projects {
            params.push(SqlValue::Text(value.clone()));
        }
    }
    (clauses.join(" AND "), params)
}

fn aggregate_raw_span(
    conn: &Connection,
    from: i64,
    to: i64,
    filters: &Filters,
) -> Result<Vec<AggregateRow>, String> {
    let filter = build_where(&ResolvedRange { from, to }, filters, false);
    let day_expression = format!("((t.ts + {}) / {DAY_MS})", DAY_BOUNDARY_OFFSET_MIN * 60_000);
    let sql = format!(
        "SELECT {day_expression}, t.kind, t.session_id, COALESCE(t.model, ''), \
                COALESCE(t.model_family, ''), COALESCE(t.effort, ''), \
                COALESCE(s.origin, 'unknown'), s.project_label, s.git_branch, COALESCE(r.score, 0), \
                COUNT(*), COALESCE(SUM(t.input_tokens), 0), COALESCE(SUM(t.output_tokens), 0), \
                COALESCE(SUM(t.cache_read_tokens), 0), \
                COALESCE(SUM(t.cache_write_5m_tokens + t.cache_write_1h_tokens), 0), \
                COALESCE(SUM(t.reasoning_tokens), 0), COALESCE(SUM(t.cost_usd), 0), \
                COALESCE(SUM(t.ingest_cost_usd), 0), COALESCE(SUM(t.generate_cost_usd), 0), \
                COALESCE(SUM(COALESCE(t.duration_ms, 0)), 0), \
                COALESCE(SUM(CASE WHEN COALESCE(t.duration_ms, 0) > 0 THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(t.tool_calls), 0), COALESCE(SUM(t.tool_errors), 0), MIN(t.ts), MAX(t.ts) \
           FROM turn t \
           JOIN session s ON s.kind = t.kind AND s.session_id = t.session_id \
           LEFT JOIN rework r ON r.kind = t.kind AND r.session_id = t.session_id \
          WHERE {} \
          GROUP BY {day_expression}, t.kind, t.session_id, COALESCE(t.model, ''), \
                   COALESCE(t.model_family, ''), COALESCE(t.effort, ''), \
                   COALESCE(s.origin, 'unknown'), s.project_label, s.git_branch, COALESCE(r.score, 0)",
        filter.sql
    );
    collect_aggregate_rows(conn, &sql, &filter.params)
}

#[derive(Default)]
struct SeriesDaySummary {
    turns: i64,
    sessions: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cost: f64,
}

impl SeriesDaySummary {
    fn add(&mut self, other: SeriesDaySummary) {
        self.turns += other.turns;
        self.sessions += other.sessions;
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.cost += other.cost;
    }
}

fn collect_series_day_summaries(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
) -> Result<Vec<(i64, SeriesDaySummary)>, String> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|err| format!("prepare rollup series summary: {err}"))?;
    let rows = stmt
        .query_map(params_from_iter(params.iter()), |row| {
            Ok((
                row.get(0)?,
                SeriesDaySummary {
                    turns: row.get(1)?,
                    sessions: row.get(2)?,
                    input: row.get(3)?,
                    output: row.get(4)?,
                    cache_read: row.get(5)?,
                    cache_write: row.get(6)?,
                    cost: row.get(7)?,
                },
            ))
        })
        .map_err(|err| format!("run rollup series summary: {err}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("read rollup series summary: {err}"))
}

fn model_token_coverage_rows(conn: &Connection, sql: &str, params: &[SqlValue]) -> Result<Vec<(String,i64)>,String> {
    let mut statement = conn.prepare(sql).map_err(|error|error.to_string())?;
    let rows = statement.query_map(params_from_iter(params.iter()), |row| Ok((row.get(0)?,row.get(1)?)))
        .map_err(|error|error.to_string())?;
    rows.collect::<Result<_,_>>().map_err(|error|error.to_string())
}

fn measured_coverage(conn: &Connection, sql: &str, params: &[SqlValue], prices: &PriceTable,
    coverage: &mut PriceCoverageAcc, timings: &mut ReportTimings) -> Result<(),String> {
    let rows = timed_sql(timings, || model_token_coverage_rows(conn, sql, params))?;
    timings.rows_scanned += rows.len() as u64;
    for (model,tokens) in rows { coverage.add_model_tokens((!model.is_empty()).then_some(model.as_str()),tokens,prices); }
    Ok(())
}

fn measured_rollup_series_day_none(
    conn: &Connection,
    range: &ResolvedRange,
    filters: &Filters,
    options: &SeriesOptions,
    prices: &PriceTable,
    timings: &mut ReportTimings,
) -> Result<Option<(BTreeMap<i64, SeriesDaySummary>, PriceCoverage)>, String> {
    if options.bucket != "day"
        || options.group_by != "none"
        || !filters.branches.is_empty()
        || !filters.projects.is_empty()
        || !rollup_is_eligible(filters)
        || !matches!(rollup::version_matches(conn), Ok(true))
    {
        return Ok(None);
    }
    let (partial_spans, complete_days) = timed_sql(timings, || hybrid_days(conn, range))?;
    let Some((first_day, last_day)) = complete_days else {
        return Ok(None);
    };

    let mut summaries = BTreeMap::new();
    let mut coverage = PriceCoverageAcc::default();
    let mut raw_sessions: BTreeMap<i64, HashSet<SessionKey>> = BTreeMap::new();
    for (from, to) in partial_spans {
        for row in measured_raw_aggregate_span(conn, from, to, filters, timings)? {
            let day = row.day;
            summaries
                .entry(day)
                .or_insert_with(SeriesDaySummary::default)
                .add(SeriesDaySummary {
                    turns: row.turns,
                    sessions: 0,
                    input: row.input,
                    output: row.output,
                    cache_read: row.cache_read,
                    cache_write: row.cache_write,
                    cost: row.cost,
                });
            raw_sessions
                .entry(day)
                .or_default()
                .insert((row.kind.clone(), row.session_id.clone()));
            coverage.add_model_tokens(
                row.model.as_deref(),
                row.input + row.output + row.cache_read + row.cache_write,
                prices,
            );
        }
    }
    for (day, sessions) in raw_sessions {
        if let Some(summary) = summaries.get_mut(&day) {
            summary.sessions = sessions.len() as i64;
        }
    }

    let (filter_sql, mut filter_params) = rollup_where(filters);
    let mut params = vec![SqlValue::Integer(first_day), SqlValue::Integer(last_day)];
    params.append(&mut filter_params);
    let where_sql = if filter_sql.is_empty() {
        "r.day >= ? AND r.day <= ?".to_string()
    } else {
        format!("r.day >= ? AND r.day <= ? AND {filter_sql}")
    };
    let where_sql = format!("{where_sql} AND {CLEAN_ROLLUP_DAY}");
    let summary_sql = format!(
        "SELECT r.day, COALESCE(SUM(r.turns), 0), \
                COUNT(DISTINCT r.kind || char(31) || r.session_id), \
                COALESCE(SUM(r.input_tokens), 0), COALESCE(SUM(r.output_tokens), 0), \
                COALESCE(SUM(r.cache_read_tokens), 0), COALESCE(SUM(r.cache_write_tokens), 0), \
                COALESCE(SUM(r.cost_usd), 0) \
           FROM rollup_turn_session_day r WHERE {where_sql} GROUP BY r.day"
    );
    let rows = timed_sql(timings, || collect_series_day_summaries(conn, &summary_sql, &params))?;
    timings.rows_scanned += rows.len() as u64;
    timings.rollup_rows += rows.len() as u64;
    for (day, summary) in rows {
        summaries
            .entry(day)
            .or_insert_with(SeriesDaySummary::default)
            .add(summary);
    }
    let coverage_sql = format!(
        "SELECT r.model, COALESCE(SUM(r.input_tokens + r.output_tokens + r.cache_read_tokens + \
                                       r.cache_write_tokens), 0) \
           FROM rollup_turn_session_day r WHERE {where_sql} GROUP BY r.model"
    );
    measured_coverage(conn, &coverage_sql, &params, prices, &mut coverage, timings)?;

    timings.path = if timings.path == "hybrid" { "hybrid" } else { hybrid_path(conn, first_day, last_day)? };
    Ok(Some((summaries, coverage.finish())))
}

fn series_day_none_report(
    summaries: BTreeMap<i64, SeriesDaySummary>,
    range: RangeOut,
    options: &SeriesOptions,
    prices: &PriceTable,
    price_coverage: PriceCoverage,
    timings: ReportTimings,
) -> SeriesReport {
    let buckets = summaries
        .into_iter()
        .map(|(day, summary)| {
            let cost_usd = report_cost(summary.cost);
            SeriesBucket {
                bucket: day_start(day),
                turns: summary.turns,
                sessions: summary.sessions,
                cost_usd,
                groups: vec![SeriesGroup {
                    group: "all".to_string(),
                    turns: summary.turns,
                    sessions: summary.sessions,
                    input: summary.input,
                    output: summary.output,
                    cache_read: summary.cache_read,
                    cache_write: summary.cache_write,
                    cost_usd,
                }],
            }
        })
        .collect();
    SeriesReport {
        cache: None,
        range,
        bucket: options.bucket.clone(),
        group_by: options.group_by.clone(),
        buckets,
        price_source: prices.source_summary(),
        price_coverage,
        cost_note: COST_NOTE.to_string(),
        timings,
    }
}

fn aggregate_rollup_days(
    conn: &Connection,
    first_day: i64,
    last_day: i64,
    filters: &Filters,
    include_session: bool,
    include_rework: bool,
) -> Result<Vec<AggregateRow>, String> {
    // Filter predicates can require session columns even if the output does not.
    let include_session = rollup_needs_session(filters, include_session);
    let (filter_sql, mut params) = rollup_where(filters);
    let mut clauses = vec!["r.day >= ?".to_string(), "r.day <= ?".to_string(), CLEAN_ROLLUP_DAY.to_string()];
    let mut all_params = vec![SqlValue::Integer(first_day), SqlValue::Integer(last_day)];
    if !filter_sql.is_empty() {
        clauses.push(filter_sql);
    }
    all_params.append(&mut params);
    let session_columns = if include_session {
        "s.project_label, s.git_branch"
    } else {
        "NULL, NULL"
    };
    let session_join = if include_session {
        "JOIN session s ON s.kind = r.kind AND s.session_id = r.session_id"
    } else {
        ""
    };
    let rework_column = if include_rework {
        "COALESCE(w.score, 0)"
    } else {
        "0"
    };
    let rework_join = if include_rework {
        "LEFT JOIN rework w ON w.kind = r.kind AND w.session_id = r.session_id"
    } else {
        ""
    };
    let sql = format!(
        "SELECT r.day, r.kind, r.session_id, r.model, r.model_family, r.effort, r.origin, \
                {session_columns}, {rework_column}, \
                r.turns, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, \
                r.reasoning_tokens, r.cost_usd, r.ingest_cost_usd, r.generate_cost_usd, r.duration_ms, \
                r.timed_turns, r.tool_calls, r.tool_errors, r.first_ts, r.last_ts \
            FROM rollup_turn_session_day r \
            {session_join} {rework_join} \
           WHERE {}",
        clauses.join(" AND ")
    );
    collect_aggregate_rows(conn, &sql, &all_params)
}

fn day_of(ts: i64) -> i64 {
    (ts + DAY_BOUNDARY_OFFSET_MIN * 60_000) / DAY_MS
}

fn day_start(day: i64) -> i64 {
    day * DAY_MS - DAY_BOUNDARY_OFFSET_MIN * 60_000
}

fn hybrid_days(conn: &Connection, range: &ResolvedRange) -> Result<(Vec<(i64, i64)>, Option<(i64, i64)>), String> {
    let mut range = *range;
    // An unbounded lower end is not a partially covered ancient day. Start at
    // the first indexed day's boundary so "all" uses its complete days too.
    if range.from == i64::MIN / 4 {
        let first: Option<i64> = conn.query_row("SELECT MIN(ts) FROM turn", [], |row| row.get(0))
            .map_err(|error| format!("read first indexed day: {error}"))?;
        let Some(first) = first else { return Ok((vec![(range.from, range.to)], None)); };
        range.from = day_start(day_of(first));
    }
    let first = day_of(range.from);
    let last = day_of(range.to);
    if first == last {
        let full_day = range.from == day_start(first) && range.to == day_start(first) + DAY_MS - 1;
        if full_day {
            return add_dirty_days(conn, Vec::new(), Some((first, first)));
        }
        return Ok((vec![(range.from, range.to)], None));
    }
    let mut partial = Vec::new();
    let mut full_first = first;
    let mut full_last = last;
    if range.from != day_start(first) {
        partial.push((range.from, day_start(first) + DAY_MS - 1));
        full_first += 1;
    }
    if range.to != day_start(last) + DAY_MS - 1 {
        partial.push((day_start(last), range.to));
        full_last -= 1;
    }
    let complete = (full_first <= full_last).then_some((full_first, full_last));
    add_dirty_days(conn, partial, complete)
}

// Keep complete clean days in the indexed range, exclude dirty days from all
// rollup SQL, and read those exact days from canonical turns. End days are
// already raw and are never added twice.
fn add_dirty_days(conn: &Connection, mut raw: Vec<(i64, i64)>, complete: Option<(i64, i64)>)
    -> Result<(Vec<(i64, i64)>, Option<(i64, i64)>), String> {
    if let Some((first, last)) = complete {
        let mut statement = conn.prepare("SELECT day FROM rollup_dirty WHERE day>=?1 AND day<=?2 ORDER BY day")
            .map_err(|error| format!("prepare dirty report days: {error}"))?;
        let days = statement.query_map(rusqlite::params![first, last], |row| row.get::<_, i64>(0))
            .map_err(|error| format!("read dirty report days: {error}"))?;
        for day in days {
            let start = day_start(day.map_err(|error| error.to_string())?);
            raw.push((start, start + DAY_MS - 1));
        }
    }
    raw.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (from, to) in raw {
        if let Some(previous) = merged.last_mut() {
            if from <= previous.1.saturating_add(1) {
                previous.1 = previous.1.max(to);
                continue;
            }
        }
        merged.push((from, to));
    }
    Ok((merged, complete))
}

const CLEAN_ROLLUP_DAY: &str = "NOT EXISTS (SELECT 1 FROM rollup_dirty d WHERE d.day=r.day)";

fn hybrid_path(conn: &Connection, first: i64, last: i64) -> Result<&'static str, String> {
    let dirty: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM rollup_dirty WHERE day>=?1 AND day<=?2)",
        rusqlite::params![first, last], |row| row.get(0)).map_err(|error| error.to_string())?;
    Ok(if dirty { "hybrid" } else { "rollup" })
}

fn rollup_is_eligible(filters: &Filters) -> bool {
    filters.min_cost.is_none() && filters.query.as_deref().unwrap_or_default().is_empty()
}

fn rollup_needs_session(filters: &Filters, output_needs_session: bool) -> bool {
    output_needs_session || !filters.branches.is_empty() || !filters.projects.is_empty()
}

fn measured_hybrid_rows(
    conn: &Connection,
    range: &ResolvedRange,
    filters: &Filters,
    timings: &mut ReportTimings,
    include_session: bool,
    include_rework: bool,
) -> Result<Option<Vec<AggregateRow>>, String> {
    // A read-only connection can legitimately point at a pre-v2 database.  It
    // cannot migrate it, so a missing rollup schema is a safe raw fallback.
    let ready = matches!(rollup::version_matches(conn), Ok(true));
    if !rollup_is_eligible(filters) || !ready {
        return Ok(None);
    }
    let (partial_spans, complete_days) = timed_sql(timings, || hybrid_days(conn, range))?;
    // Do not label a range as rollup when it contains no complete JST day.
    // The normal raw path preserves both the work and the timing contract.
    let Some((first_day, last_day)) = complete_days else {
        return Ok(None);
    };
    let mut rows = Vec::new();
    for (from, to) in partial_spans {
        rows.extend(measured_raw_aggregate_span(conn, from, to, filters, timings)?);
    }
    let rolled = timed_sql(timings, || aggregate_rollup_days(
        conn,
        first_day,
        last_day,
        filters,
        include_session,
        include_rework,
    ))?;
    timings.rollup_rows += rolled.len() as u64;
    timings.rows_scanned += rolled.len() as u64;
    rows.extend(rolled);
    timings.path = if timings.path == "hybrid" { "hybrid" } else { hybrid_path(conn, first_day, last_day)? };
    Ok(Some(rows))
}

fn empty_pass() -> Pass {
    Pass {
        totals: TokenAcc::default(),
        sessions: BTreeMap::new(),
        by_provider: BTreeMap::new(),
        by_family: BTreeMap::new(),
        by_raw: BTreeMap::new(),
        provider_sessions: BTreeMap::new(),
        family_sessions: BTreeMap::new(),
        raw_sessions: BTreeMap::new(),
        provider_effort: BTreeMap::new(),
        family_effort: BTreeMap::new(),
        price_coverage: PriceCoverageAcc::default(),
        model_classes: BTreeMap::new(),
        provider_model_classes: BTreeMap::new(),
        family_model_classes: BTreeMap::new(),
        tag_model: BTreeMap::new(),
        tag_model_sessions: BTreeMap::new(),
    }
}

/// Rebuild the overview/model accumulator from day rows without recreating a
/// synthetic turn per original record.  Session-only fields are filled by the
/// companion `hydrate_aggregate_sessions` query below.
fn run_aggregate_pass(rows: &[AggregateRow], prices: &PriceTable) -> Pass {
    let mut pass = empty_pass();
    for row in rows {
        let key = (row.kind.clone(), row.session_id.clone());
        pass.totals.add_aggregate(row);
        pass.price_coverage.add_model_tokens(
            row.model.as_deref(),
            row.input + row.output + row.cache_read + row.cache_write,
            prices,
        );
        let entry = pass
            .sessions
            .entry(key.clone())
            .or_insert_with(|| SessionAcc {
                project_label: row.project_label.clone(),
                ai_title: None,
                first_prompt: None,
                tags: Vec::new(),
                user_msgs: 0,
                wall_ms: 0,
                active_ms: 0,
                rework: row.rework,
                abandoned: false,
                families: BTreeSet::new(),
                tokens: TokenAcc::default(),
            });
        entry.tokens.add_aggregate(row);

        let provider = row
            .model
            .as_deref()
            .map(|model| prices.provider(model).as_str().to_string())
            .unwrap_or_else(|| "other".to_string());
        let class = row
            .model
            .as_deref()
            .map(|model| prices.classify(model))
            .unwrap_or(ModelClass::Unknown);
        pass.by_provider
            .entry(provider.clone())
            .or_default()
            .add_aggregate(row);
        pass.provider_sessions
            .entry(provider.clone())
            .or_default()
            .insert(key.clone());
        pass.provider_model_classes
            .entry(provider.clone())
            .or_default()
            .insert(class);
        let effort = row.effort.clone().unwrap_or_else(|| "(none)".to_string());
        pass.provider_effort
            .entry((provider, effort.clone()))
            .or_default()
            .add_aggregate(row);

        if let Some(model) = &row.model {
            pass.model_classes.insert(model.clone(), class);
            pass.by_raw
                .entry(model.clone())
                .or_default()
                .add_aggregate(row);
            pass.raw_sessions
                .entry(model.clone())
                .or_default()
                .insert(key.clone());
        }
        if let Some(family) = &row.family {
            pass.family_model_classes
                .entry(family.clone())
                .or_default()
                .insert(class);
            entry.families.insert(family.clone());
            pass.by_family
                .entry(family.clone())
                .or_default()
                .add_aggregate(row);
            pass.family_sessions
                .entry(family.clone())
                .or_default()
                .insert(key);
            pass.family_effort
                .entry((family.clone(), effort))
                .or_default()
                .add_aggregate(row);
        }
    }
    pass
}

fn hydrate_aggregate_sessions(
    conn: &Connection,
    sessions: &mut BTreeMap<SessionKey, SessionAcc>,
) -> Result<(), String> {
    if sessions.is_empty() {
        return Ok(());
    }
    let keys: Vec<_> = sessions.keys().cloned().collect();
    for chunk in keys.chunks(200) {
        let requested = std::iter::repeat("(?, ?)")
            .take(chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "WITH requested(kind, session_id) AS (VALUES {requested}) \
             SELECT s.kind, s.session_id, s.project_label, s.ai_title, s.first_prompt, s.work_tags, \
                    s.user_msg_count, COALESCE(s.wall_ms, 0), COALESCE(s.active_ms, 0), \
                    COALESCE(r.score, 0), COALESCE(s.ends_on_tool, 0) \
               FROM requested q JOIN session s ON s.kind = q.kind AND s.session_id = q.session_id \
               LEFT JOIN rework r ON r.kind = s.kind AND r.session_id = s.session_id"
        );
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for (kind, session_id) in chunk {
            params.push(SqlValue::Text(kind.clone()));
            params.push(SqlValue::Text(session_id.clone()));
        }
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|err| format!("prepare aggregate sessions: {err}"))?;
        let rows = stmt
            .query_map(params_from_iter(params.iter()), |row| {
                Ok((
                    (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, f64>(9)?,
                    row.get::<_, i64>(10)? != 0,
                ))
            })
            .map_err(|err| format!("query aggregate sessions: {err}"))?;
        for row in rows {
            let (
                key,
                project_label,
                ai_title,
                first_prompt,
                work_tags,
                user_msgs,
                wall_ms,
                active_ms,
                rework,
                abandoned,
            ) = row.map_err(|err| format!("read aggregate session: {err}"))?;
            if let Some(session) = sessions.get_mut(&key) {
                session.project_label = project_label;
                session.ai_title = ai_title;
                session.first_prompt = first_prompt;
                session.tags = parse_json_array(work_tags.as_deref());
                session.user_msgs = user_msgs;
                session.wall_ms = wall_ms;
                session.active_ms = active_ms;
                session.rework = rework;
                session.abandoned = abandoned;
            }
        }
    }
    Ok(())
}

fn fill_tag_model_from_aggregates(pass: &mut Pass, rows: &[AggregateRow]) {
    for row in rows {
        let Some(family) = &row.family else { continue };
        let key = (row.kind.clone(), row.session_id.clone());
        let tags = match pass.sessions.get(&key) {
            Some(session) => session.tags.clone(),
            None => continue,
        };
        for tag in tags {
            pass.tag_model
                .entry((tag.clone(), family.clone()))
                .or_default()
                .add_aggregate(row);
            pass.tag_model_sessions
                .entry((tag, family.clone()))
                .or_default()
                .insert(key.clone());
        }
    }
}

/// Uses daily rows for complete JST days and the existing raw edge query for
/// the two partial days.  Text and min-cost filters deliberately retain the
/// raw path because their session predicates are not represented by the rollup.
pub fn overview(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<Overview, String> {
    super::report_cache::report(
        conn,
        range,
        filters,
        "overview",
        &[],
        now_ms,
        || {
            let started = Instant::now();
            let mut report = overview_fresh(conn, range, filters, now_ms)?;
            report.accounting = accounting_report(conn, range, filters, now_ms, &mut report.timings)?;
            report.timings = finish_timings(report.timings, started);
            log_report_timings("overview", report.timings);
            Ok(report)
        },
    )
}

fn overview_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<Overview, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    let Some(current_rows) =
        measured_hybrid_rows(conn, &resolved, filters, &mut timings, true, true)?
    else {
        return overview_raw(conn, range, filters, now_ms);
    };
    let mut pass = run_aggregate_pass(&current_rows, &prices);
    timed_sql(&mut timings, || hydrate_aggregate_sessions(conn, &mut pass.sessions))?;

    let span = (resolved.to - resolved.from).max(0).saturating_add(1);
    let previous_range = ResolvedRange {
        from: resolved.from.saturating_sub(span),
        to: resolved.from.saturating_sub(1),
    };
    let previous = if let Some(rows) =
        measured_hybrid_rows(conn, &previous_range, filters, &mut timings, true, true)?
    {
        let mut pass = run_aggregate_pass(&rows, &prices);
        timed_sql(&mut timings, || hydrate_aggregate_sessions(conn, &mut pass.sessions))?;
        pass
    } else {
        let turns = measured_turns(conn, &previous_range, filters, false, &mut timings)?;
        run_pass(&turns, &prices)
    };

    let mut internal_filters = filters.clone();
    internal_filters.origins = vec!["ailog-internal".to_string()];
    let internal_pass = if let Some(rows) = measured_hybrid_rows(
        conn,
        &resolved,
        &internal_filters,
        &mut timings,
        false,
        false,
    )? {
        run_aggregate_pass(&rows, &prices)
    } else {
        let turns = measured_turns(conn, &resolved, &internal_filters, false, &mut timings)?;
        run_pass(&turns, &prices)
    };
    overview_from_pass(
        conn,
        resolved,
        label,
        prices,
        pass,
        previous,
        internal_pass,
        timings,
        started,
    )
}

fn aggregate_group_value(row: &AggregateRow, group_by: &str, prices: &PriceTable) -> String {
    match group_by {
        "model" => row
            .family
            .clone()
            .unwrap_or_else(|| "(unknown)".to_string()),
        "model_raw" => row.model.clone().unwrap_or_else(|| "(unknown)".to_string()),
        "provider" => row
            .model
            .as_deref()
            .map(|model| prices.provider(model).as_str().to_string())
            .unwrap_or_else(|| "other".to_string()),
        "kind" => row.kind.clone(),
        "project" => row
            .project_label
            .clone()
            .unwrap_or_else(|| "(unknown)".to_string()),
        "effort" => row.effort.clone().unwrap_or_else(|| "(none)".to_string()),
        "origin" => row.origin.clone().unwrap_or_else(|| "unknown".to_string()),
        "branch" => row.branch.clone().unwrap_or_else(|| "(none)".to_string()),
        _ => "all".to_string(),
    }
}

fn aggregate_price_coverage(rows: &[AggregateRow], prices: &PriceTable) -> PriceCoverage {
    let mut coverage = PriceCoverageAcc::default();
    for row in rows {
        coverage.add_model_tokens(
            row.model.as_deref(),
            row.input + row.output + row.cache_read + row.cache_write,
            prices,
        );
    }
    coverage.finish()
}

fn aggregate_series_report(
    rows: &[AggregateRow],
    range: RangeOut,
    options: &SeriesOptions,
    prices: &PriceTable,
    timings: ReportTimings,
) -> SeriesReport {
    let mut buckets: BTreeMap<i64, BTreeMap<String, TokenAcc>> = BTreeMap::new();
    let mut bucket_sessions: BTreeMap<i64, HashSet<SessionKey>> = BTreeMap::new();
    let mut group_sessions: BTreeMap<(i64, String), HashSet<SessionKey>> = BTreeMap::new();
    for row in rows {
        let bucket = bucket_start(day_start(row.day), &options.bucket);
        let group = aggregate_group_value(row, &options.group_by, prices);
        let key = (row.kind.clone(), row.session_id.clone());
        buckets
            .entry(bucket)
            .or_default()
            .entry(group.clone())
            .or_default()
            .add_aggregate(row);
        bucket_sessions
            .entry(bucket)
            .or_default()
            .insert(key.clone());
        group_sessions
            .entry((bucket, group))
            .or_default()
            .insert(key);
    }
    let buckets = buckets
        .into_iter()
        .map(|(bucket, groups)| {
            let groups: Vec<SeriesGroup> = groups
                .iter()
                .map(|(group, acc)| SeriesGroup {
                    group: group.clone(),
                    turns: acc.turns,
                    sessions: group_sessions
                        .get(&(bucket, group.clone()))
                        .map(|set| set.len() as i64)
                        .unwrap_or(0),
                    input: acc.input,
                    output: acc.output,
                    cache_read: acc.cache_read,
                    cache_write: acc.cache_write,
                    cost_usd: report_cost(acc.cost),
                })
                .collect();
            SeriesBucket {
                bucket,
                turns: groups.iter().map(|group| group.turns).sum(),
                sessions: bucket_sessions
                    .get(&bucket)
                    .map(|set| set.len() as i64)
                    .unwrap_or(0),
                cost_usd: report_cost(groups.iter().map(|group| group.cost_usd).sum()),
                groups,
            }
        })
        .collect();
    SeriesReport {
        cache: None,
        range,
        bucket: options.bucket.clone(),
        group_by: options.group_by.clone(),
        buckets,
        price_source: prices.source_summary(),
        price_coverage: aggregate_price_coverage(rows, prices),
        cost_note: COST_NOTE.to_string(),
        timings,
    }
}

fn aggregate_breakdown_key(row: &AggregateRow, dimension: &str) -> String {
    match dimension {
        "model" => row
            .family
            .clone()
            .unwrap_or_else(|| "(unknown)".to_string()),
        "project" => row
            .project_label
            .clone()
            .unwrap_or_else(|| "(unknown)".to_string()),
        "branch" => row.branch.clone().unwrap_or_else(|| "(none)".to_string()),
        "effort" => row.effort.clone().unwrap_or_else(|| "(none)".to_string()),
        "origin" => row.origin.clone().unwrap_or_else(|| "unknown".to_string()),
        _ => "(all)".to_string(),
    }
}

fn aggregate_breakdown_report(
    source_rows: &[AggregateRow],
    range: RangeOut,
    dimension: &str,
    prices: &PriceTable,
    timings: ReportTimings,
) -> BreakdownReport {
    let mut groups: BTreeMap<String, TokenAcc> = BTreeMap::new();
    let mut sessions: BTreeMap<String, HashSet<SessionKey>> = BTreeMap::new();
    let mut session_rework: HashMap<SessionKey, f64> = HashMap::new();
    for row in source_rows {
        let session_key = (row.kind.clone(), row.session_id.clone());
        session_rework.insert(session_key.clone(), row.rework);
        let key = aggregate_breakdown_key(row, dimension);
        groups.entry(key.clone()).or_default().add_aggregate(row);
        sessions.entry(key).or_default().insert(session_key);
    }
    // Sum the final group accumulators in their stable key order.  This keeps
    // the floating-point path identical whether a complete day came from
    // individual turns or from one rollup row.
    let total_cost: f64 = groups.values().map(|acc| report_cost(acc.cost)).sum();
    let mut breakdown_rows: Vec<BreakdownRow> = groups
        .into_iter()
        .map(|(key, acc)| {
            let session_keys = sessions.get(&key).cloned().unwrap_or_default();
            let avg_rework =
                stable_avg_rework(&session_keys, |item| session_rework.get(item).copied());
            BreakdownRow {
                key,
                sessions: session_keys.len() as i64,
                turns: acc.turns,
                input: acc.input,
                output: acc.output,
                cache_read: acc.cache_read,
                cache_write: acc.cache_write,
                cost_usd: report_cost(acc.cost),
                share_pct: if total_cost > 0.0 {
                    report_cost(acc.cost) / total_cost * 100.0
                } else {
                    0.0
                },
                cache_hit_rate: acc.cache_hit_rate(),
                avg_rework,
            }
        })
        .collect();
    breakdown_rows.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.key.cmp(&b.key))
    });
    BreakdownReport {
        cache: None,
        range,
        dimension: dimension.to_string(),
        rows: breakdown_rows,
        overlapping: false,
        price_source: prices.source_summary(),
        price_coverage: aggregate_price_coverage(source_rows, prices),
        cost_note: COST_NOTE.to_string(),
        timings,
    }
}

pub fn series(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &SeriesOptions,
    now_ms: i64,
) -> Result<SeriesReport, String> {
    super::report_cache::report(
        conn,
        range,
        filters,
        "series",
        &[&options.bucket, &options.group_by],
        now_ms,
        || series_fresh(conn, range, filters, options, now_ms),
    )
}

/// The grass needs day/model totals, not one row per day/model/session.
/// Keep the day-wide distinct count separate: a session may use several models.
fn measured_series_day_raw_model(
    conn: &Connection,
    range: &ResolvedRange,
    filters: &Filters,
    options: &SeriesOptions,
    prices: &PriceTable,
    timings: &mut ReportTimings,
) -> Result<Option<(Vec<SeriesBucket>, PriceCoverage)>, String> {
    if options.bucket != "day" || options.group_by != "model_raw"
        || !filters.branches.is_empty() || !filters.projects.is_empty()
        || !rollup_is_eligible(filters) || !matches!(rollup::version_matches(conn), Ok(true)) {
        return Ok(None);
    }
    let (partial, complete) = timed_sql(timings, || hybrid_days(conn, range))?;
    let Some((first, last)) = complete else { return Ok(None) };
    let mut coverage = PriceCoverageAcc::default();
    let mut buckets = BTreeMap::new();
    for (from, to) in partial {
        let rows = measured_raw_aggregate_span(conn, from, to, filters, timings)?;
        for row in &rows {
            coverage.add_model_tokens(row.model.as_deref(), row.input + row.output + row.cache_read + row.cache_write, prices);
        }
        let report = aggregate_series_report(&rows, RangeOut { from, to, label: String::new() }, options, prices, ReportTimings::default());
        for bucket in report.buckets { buckets.insert(bucket.bucket, bucket); }
    }
    let (filter, mut rest) = rollup_where(filters);
    let mut params = vec![SqlValue::Integer(first), SqlValue::Integer(last)];
    params.append(&mut rest);
    let suffix = if filter.is_empty() { String::new() } else { format!(" AND {filter}") };
    let sql = format!(
        "SELECT r.day, COALESCE(NULLIF(r.model, ''), '(unknown)'), SUM(r.turns), \
                COUNT(DISTINCT r.kind || char(31) || r.session_id), \
                SUM(r.input_tokens), SUM(r.output_tokens), SUM(r.cache_read_tokens), \
                SUM(r.cache_write_tokens), SUM(r.cost_usd) \
         FROM rollup_turn_session_day r WHERE r.day>=? AND r.day<=? AND {CLEAN_ROLLUP_DAY}{suffix} \
         GROUP BY r.day, COALESCE(NULLIF(r.model, ''), '(unknown)') ORDER BY r.day, 2"
    );
    let query_started = Instant::now();
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, SeriesGroup {
            group: String::new(), turns: row.get(2)?, sessions: row.get(3)?, input: row.get(4)?,
            output: row.get(5)?, cache_read: row.get(6)?, cache_write: row.get(7)?,
            cost_usd: report_cost(row.get(8)?),
        }))
    }).map_err(|e| e.to_string())?;
    let rows = rows.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
    timings.sql_ms += elapsed_ms(query_started);
    timings.rows_scanned += rows.len() as u64;
    timings.rollup_rows += rows.len() as u64;
    for (day, model, mut group) in rows {
        group.group = model;
        let bucket = buckets.entry(day_start(day)).or_insert_with(|| SeriesBucket {
            bucket: day_start(day), turns: 0, sessions: 0, cost_usd: 0.0, groups: Vec::new(),
        });
        bucket.turns += group.turns;
        bucket.cost_usd += group.cost_usd;
        bucket.groups.push(group);
    }
    let sql = format!(
        "SELECT r.day, COUNT(DISTINCT r.kind || char(31) || r.session_id) \
         FROM rollup_turn_session_day r WHERE r.day>=? AND r.day<=? AND {CLEAN_ROLLUP_DAY}{suffix} GROUP BY r.day"
    );
    let query_started = Instant::now();
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| Ok((row.get::<_, i64>(0)?,row.get::<_, i64>(1)?)))
        .map_err(|e| e.to_string())?;
    let rows = rows.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
    timings.sql_ms += elapsed_ms(query_started);
    timings.rows_scanned += rows.len() as u64;
    for (day, count) in rows {
        if let Some(bucket) = buckets.get_mut(&day_start(day)) { bucket.sessions = count; }
    }
    let coverage_sql = format!(
        "SELECT r.model, COALESCE(SUM(r.input_tokens + r.output_tokens + r.cache_read_tokens + \
                                       r.cache_write_tokens), 0) \
         FROM rollup_turn_session_day r WHERE r.day>=? AND r.day<=? AND {CLEAN_ROLLUP_DAY}{suffix} GROUP BY r.model"
    );
    measured_coverage(conn, &coverage_sql, &params, prices, &mut coverage, timings)?;
    for bucket in buckets.values_mut() {
        bucket.cost_usd = report_cost(bucket.cost_usd);
        bucket.groups.sort_by(|a,b| a.group.cmp(&b.group));
    }
    timings.path = hybrid_path(conn, first, last)?;
    Ok(Some((buckets.into_values().collect(),coverage.finish())))
}

fn series_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &SeriesOptions,
    now_ms: i64,
) -> Result<SeriesReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    if let Some((buckets, price_coverage)) = measured_series_day_raw_model(conn, &resolved, filters, options, &prices, &mut timings)? {
        let timings = finish_timings(timings, started);
        log_report_timings("series", timings);
        return Ok(SeriesReport { cache: None, range: RangeOut { from: resolved.from, to: resolved.to, label },
            bucket: options.bucket.clone(), group_by: options.group_by.clone(), buckets,
            price_source: prices.source_summary(), price_coverage, cost_note: COST_NOTE.to_string(), timings });
    }
    if let Some((summaries, price_coverage)) =
        measured_rollup_series_day_none(conn, &resolved, filters, options, &prices, &mut timings)?
    {
        let timings = finish_timings(timings, started);
        log_report_timings("series", timings);
        return Ok(series_day_none_report(
            summaries,
            RangeOut {
                from: resolved.from,
                to: resolved.to,
                label: label.clone(),
            },
            options,
            &prices,
            price_coverage,
            timings,
        ));
    }
    let include_session = rollup_needs_session(filters, options.group_by == "project");
    if let Some(rows) = measured_hybrid_rows(
        conn,
        &resolved,
        filters,
        &mut timings,
        include_session,
        false,
    )? {
        let timings = finish_timings(timings, started);
        log_report_timings("series", timings);
        return Ok(aggregate_series_report(
            &rows,
            RangeOut {
                from: resolved.from,
                to: resolved.to,
                label,
            },
            options,
            &prices,
            timings,
        ));
    }
    let turns = measured_turns(conn, &resolved, filters, false, &mut timings)?;

    let mut buckets: BTreeMap<i64, BTreeMap<String, TokenAcc>> = BTreeMap::new();
    let mut bucket_sessions: BTreeMap<i64, HashSet<SessionKey>> = BTreeMap::new();
    let mut group_sessions: BTreeMap<(i64, String), HashSet<SessionKey>> = BTreeMap::new();

    for turn in turns.iter() {
        let bucket = bucket_start(turn.ts, &options.bucket);
        let group = group_value(turn, &options.group_by, &prices);
        let key: SessionKey = (turn.kind.clone(), turn.session_id.clone());
        buckets
            .entry(bucket)
            .or_default()
            .entry(group.clone())
            .or_default()
            .add(turn);
        bucket_sessions
            .entry(bucket)
            .or_default()
            .insert(key.clone());
        group_sessions
            .entry((bucket, group))
            .or_default()
            .insert(key);
    }

    let out = buckets
        .into_iter()
        .map(|(bucket, groups)| {
            let rows: Vec<SeriesGroup> = groups
                .iter()
                .map(|(group, acc)| SeriesGroup {
                    group: group.clone(),
                    turns: acc.turns,
                    sessions: group_sessions
                        .get(&(bucket, group.clone()))
                        .map(|set| set.len() as i64)
                        .unwrap_or(0),
                    input: acc.input,
                    output: acc.output,
                    cache_read: acc.cache_read,
                    cache_write: acc.cache_write,
                    cost_usd: report_cost(acc.cost),
                })
                .collect();
            SeriesBucket {
                bucket,
                turns: rows.iter().map(|row| row.turns).sum(),
                sessions: bucket_sessions
                    .get(&bucket)
                    .map(|set| set.len() as i64)
                    .unwrap_or(0),
                cost_usd: report_cost(rows.iter().map(|row| row.cost_usd).sum()),
                groups: rows,
            }
        })
        .collect();

    let timings = finish_timings(timings, started);
    log_report_timings("series", timings);
    Ok(SeriesReport {
        cache: None,
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        bucket: options.bucket.clone(),
        group_by: options.group_by.clone(),
        buckets: out,
        price_source: prices.source_summary(),
        price_coverage: price_coverage(&turns, &prices),
        cost_note: COST_NOTE.to_string(),
        timings,
    })
}

// ---------------------------------------------------------------------------
// ailog_breakdown
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakdownRow {
    pub key: String,
    pub sessions: i64,
    pub turns: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost_usd: f64,
    pub share_pct: f64,
    pub cache_hit_rate: f64,
    pub avg_rework: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakdownReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub range: RangeOut,
    pub dimension: String,
    pub rows: Vec<BreakdownRow>,
    /// True when one turn can land in several rows (`agent`, `title` via
    /// multi-agent sessions), so the rows deliberately sum above the total.
    pub overlapping: bool,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub cost_note: String,
    pub timings: ReportTimings,
}

pub fn breakdown(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    dimension: &str,
    now_ms: i64,
) -> Result<BreakdownReport, String> {
    super::report_cache::report(
        conn,
        range,
        filters,
        "breakdown",
        &[dimension],
        now_ms,
        || breakdown_fresh(conn, range, filters, dimension, now_ms),
    )
}

fn breakdown_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    dimension: &str,
    now_ms: i64,
) -> Result<BreakdownReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    // Sub-agent turns are the entire subject of the agent dimension, so the
    // default exclusion is overridden there.
    let force_sidechain = dimension == "agent";
    if matches!(
        dimension,
        "model" | "project" | "branch" | "effort" | "origin"
    ) {
        let include_session =
            rollup_needs_session(filters, matches!(dimension, "project" | "branch"));
        if let Some(rows) = measured_hybrid_rows(
            conn,
            &resolved,
            filters,
            &mut timings,
            include_session,
            true,
        )? {
            let timings = finish_timings(timings, started);
            log_report_timings("breakdown", timings);
            return Ok(aggregate_breakdown_report(
                &rows,
                RangeOut {
                    from: resolved.from,
                    to: resolved.to,
                    label,
                },
                dimension,
                &prices,
                timings,
            ));
        }
    }
    let turns = measured_turns(conn, &resolved, filters, force_sidechain, &mut timings)?;

    let mut groups: BTreeMap<String, TokenAcc> = BTreeMap::new();
    let mut sessions: BTreeMap<String, HashSet<SessionKey>> = BTreeMap::new();
    let mut session_rework: HashMap<SessionKey, f64> = HashMap::new();
    let mut overlapping = false;

    for turn in turns.iter() {
        let key: SessionKey = (turn.kind.clone(), turn.session_id.clone());
        session_rework.insert(key.clone(), turn.rework);

        let keys: Vec<String> = match dimension {
            "model" => vec![turn.family.clone().unwrap_or_else(|| "(unknown)".into())],
            "project" => vec![turn
                .project_label
                .clone()
                .unwrap_or_else(|| "(unknown)".into())],
            "branch" => vec![turn.branch.clone().unwrap_or_else(|| "(none)".into())],
            "effort" => vec![turn.effort.clone().unwrap_or_else(|| "(none)".into())],
            "origin" => vec![turn.origin.clone().unwrap_or_else(|| "unknown".into())],
            "title" => vec![turn.goal_key.clone().unwrap_or_else(|| "(untitled)".into())],
            "agent" => {
                let names = parse_json_array(turn.agent_names.as_deref());
                if names.len() > 1 {
                    overlapping = true;
                }
                if names.is_empty() {
                    vec!["(main)".to_string()]
                } else {
                    names
                }
            }
            _ => vec!["(all)".to_string()],
        };

        for group in keys {
            groups.entry(group.clone()).or_default().add(turn);
            sessions.entry(group).or_default().insert(key.clone());
        }
    }
    let total_cost: f64 = groups.values().map(|acc| report_cost(acc.cost)).sum();

    let mut rows: Vec<BreakdownRow> = groups
        .into_iter()
        .map(|(key, acc)| {
            let session_keys = sessions.get(&key).cloned().unwrap_or_default();
            let rework =
                stable_avg_rework(&session_keys, |item| session_rework.get(item).copied());
            BreakdownRow {
                key,
                sessions: session_keys.len() as i64,
                turns: acc.turns,
                input: acc.input,
                output: acc.output,
                cache_read: acc.cache_read,
                cache_write: acc.cache_write,
                cost_usd: report_cost(acc.cost),
                share_pct: if total_cost > 0.0 {
                    report_cost(acc.cost) / total_cost * 100.0
                } else {
                    0.0
                },
                cache_hit_rate: acc.cache_hit_rate(),
                avg_rework: rework,
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.key.cmp(&b.key))
    });

    let timings = finish_timings(timings, started);
    log_report_timings("breakdown", timings);
    Ok(BreakdownReport {
        cache: None,
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        dimension: dimension.to_string(),
        rows,
        overlapping,
        price_source: prices.source_summary(),
        price_coverage: price_coverage(&turns, &prices),
        cost_note: COST_NOTE.to_string(),
        timings,
    })
}

// ---------------------------------------------------------------------------
// ailog_pivot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PivotOptions {
    pub row_by: String,
    pub col_by: String,
}

impl Default for PivotOptions {
    fn default() -> Self {
        Self {
            row_by: "project".to_string(),
            col_by: "model_raw".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PivotRow {
    pub key: String,
    pub total: SeriesGroup,
    pub cells: Vec<SeriesGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PivotReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub range: RangeOut,
    pub row_by: String,
    pub col_by: String,
    pub cols: Vec<String>,
    pub rows: Vec<PivotRow>,
    pub col_totals: Vec<SeriesGroup>,
    pub grand_total: SeriesGroup,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub cost_note: String,
    pub timings: ReportTimings,
}

fn axis_needs_session(axis: &str) -> bool {
    matches!(axis, "project" | "branch")
}

fn series_group_from(label: String, acc: Option<&TokenAcc>, sessions: i64) -> SeriesGroup {
    match acc {
        Some(acc) => SeriesGroup {
            group: label,
            turns: acc.turns,
            sessions,
            input: acc.input,
            output: acc.output,
            cache_read: acc.cache_read,
            cache_write: acc.cache_write,
            cost_usd: report_cost(acc.cost),
        },
        None => SeriesGroup {
            group: label,
            turns: 0,
            sessions: 0,
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            cost_usd: 0.0,
        },
    }
}

fn sort_cost_then_key(left_cost: f64, left_key: &str, right_cost: f64, right_key: &str) -> std::cmp::Ordering {
    right_cost
        .partial_cmp(&left_cost)
        .unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| left_key.cmp(right_key))
}

struct PivotAcc {
    cells: BTreeMap<(String, String), TokenAcc>,
    cell_sessions: HashMap<(String, String), HashSet<SessionKey>>,
    rows: BTreeMap<String, TokenAcc>,
    row_sessions: HashMap<String, HashSet<SessionKey>>,
    cols: BTreeMap<String, TokenAcc>,
    col_sessions: HashMap<String, HashSet<SessionKey>>,
    grand: TokenAcc,
    grand_sessions: HashSet<SessionKey>,
}

impl PivotAcc {
    fn new() -> Self {
        Self {
            cells: BTreeMap::new(),
            cell_sessions: HashMap::new(),
            rows: BTreeMap::new(),
            row_sessions: HashMap::new(),
            cols: BTreeMap::new(),
            col_sessions: HashMap::new(),
            grand: TokenAcc::default(),
            grand_sessions: HashSet::new(),
        }
    }

    fn add_turn(&mut self, turn: &TurnRecord, row_key: String, col_key: String) {
        let session = (turn.kind.clone(), turn.session_id.clone());
        self.cells
            .entry((row_key.clone(), col_key.clone()))
            .or_default()
            .add(turn);
        self.cell_sessions
            .entry((row_key.clone(), col_key.clone()))
            .or_default()
            .insert(session.clone());
        self.rows.entry(row_key.clone()).or_default().add(turn);
        self.row_sessions
            .entry(row_key)
            .or_default()
            .insert(session.clone());
        self.cols.entry(col_key.clone()).or_default().add(turn);
        self.col_sessions
            .entry(col_key)
            .or_default()
            .insert(session.clone());
        self.grand.add(turn);
        self.grand_sessions.insert(session);
    }

    fn add_row(&mut self, row: &AggregateRow, row_key: String, col_key: String) {
        let session = (row.kind.clone(), row.session_id.clone());
        self.cells
            .entry((row_key.clone(), col_key.clone()))
            .or_default()
            .add_aggregate(row);
        self.cell_sessions
            .entry((row_key.clone(), col_key.clone()))
            .or_default()
            .insert(session.clone());
        self.rows.entry(row_key.clone()).or_default().add_aggregate(row);
        self.row_sessions
            .entry(row_key)
            .or_default()
            .insert(session.clone());
        self.cols.entry(col_key.clone()).or_default().add_aggregate(row);
        self.col_sessions
            .entry(col_key)
            .or_default()
            .insert(session.clone());
        self.grand.add_aggregate(row);
        self.grand_sessions.insert(session);
    }

    fn into_report(
        self,
        range: RangeOut,
        options: &PivotOptions,
        prices: &PriceTable,
        price_coverage: PriceCoverage,
        timings: ReportTimings,
    ) -> PivotReport {
        let mut col_keys: Vec<String> = self.cols.keys().cloned().collect();
        col_keys.sort_by(|left, right| {
            let left_cost = self.cols.get(left).map(|acc| report_cost(acc.cost)).unwrap_or(0.0);
            let right_cost = self.cols.get(right).map(|acc| report_cost(acc.cost)).unwrap_or(0.0);
            sort_cost_then_key(left_cost, left, right_cost, right)
        });
        let mut row_keys: Vec<String> = self.rows.keys().cloned().collect();
        row_keys.sort_by(|left, right| {
            let left_cost = self.rows.get(left).map(|acc| report_cost(acc.cost)).unwrap_or(0.0);
            let right_cost = self.rows.get(right).map(|acc| report_cost(acc.cost)).unwrap_or(0.0);
            sort_cost_then_key(left_cost, left, right_cost, right)
        });

        let rows = row_keys
            .into_iter()
            .map(|key| {
                let cells = col_keys
                    .iter()
                    .map(|col| {
                        let pair = (key.clone(), col.clone());
                        series_group_from(
                            col.clone(),
                            self.cells.get(&pair),
                            self.cell_sessions
                                .get(&pair)
                                .map(|set| set.len() as i64)
                                .unwrap_or(0),
                        )
                    })
                    .collect();
                let total = series_group_from(
                    key.clone(),
                    self.rows.get(&key),
                    self.row_sessions
                        .get(&key)
                        .map(|set| set.len() as i64)
                        .unwrap_or(0),
                );
                PivotRow { key, total, cells }
            })
            .collect();
        let col_totals = col_keys
            .iter()
            .map(|col| {
                series_group_from(
                    col.clone(),
                    self.cols.get(col),
                    self.col_sessions
                        .get(col)
                        .map(|set| set.len() as i64)
                        .unwrap_or(0),
                )
            })
            .collect();
        PivotReport {
            cache: None,
            range,
            row_by: options.row_by.clone(),
            col_by: options.col_by.clone(),
            cols: col_keys,
            rows,
            col_totals,
            grand_total: series_group_from(
                "total".to_string(),
                Some(&self.grand),
                self.grand_sessions.len() as i64,
            ),
            price_source: prices.source_summary(),
            price_coverage,
            cost_note: COST_NOTE.to_string(),
            timings,
        }
    }
}

pub fn pivot(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &PivotOptions,
    now_ms: i64,
) -> Result<PivotReport, String> {
    super::report_cache::report(
        conn,
        range,
        filters,
        "pivot",
        &[&options.row_by, &options.col_by],
        now_ms,
        || pivot_fresh(conn, range, filters, options, now_ms),
    )
}

fn pivot_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &PivotOptions,
    now_ms: i64,
) -> Result<PivotReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    let include_session = rollup_needs_session(
        filters,
        axis_needs_session(&options.row_by) || axis_needs_session(&options.col_by),
    );
    let range_out = RangeOut {
        from: resolved.from,
        to: resolved.to,
        label,
    };
    if let Some(rows) = measured_hybrid_rows(
        conn,
        &resolved,
        filters,
        &mut timings,
        include_session,
        false,
    )? {
        let mut acc = PivotAcc::new();
        for row in &rows {
            acc.add_row(
                row,
                aggregate_group_value(row, &options.row_by, &prices),
                aggregate_group_value(row, &options.col_by, &prices),
            );
        }
        let coverage = aggregate_price_coverage(&rows, &prices);
        let timings = finish_timings(timings, started);
        log_report_timings("pivot", timings);
        return Ok(acc.into_report(range_out, options, &prices, coverage, timings));
    }

    let turns = measured_turns(conn, &resolved, filters, false, &mut timings)?;
    let mut acc = PivotAcc::new();
    for turn in turns.iter() {
        acc.add_turn(
            turn,
            group_value(turn, &options.row_by, &prices),
            group_value(turn, &options.col_by, &prices),
        );
    }
    let coverage = price_coverage(&turns, &prices);
    let timings = finish_timings(timings, started);
    log_report_timings("pivot", timings);
    Ok(acc.into_report(range_out, options, &prices, coverage, timings))
}

// ---------------------------------------------------------------------------
// ailog_models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct ModelsOptions {
    pub granularity: String,
    pub bucket: String,
}

impl Default for ModelsOptions {
    fn default() -> Self {
        Self {
            granularity: "raw".to_string(),
            bucket: "day".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSeriesEntry {
    pub model: String,
    pub cost_usd: f64,
    pub tokens: i64,
    pub sessions: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSeriesBucket {
    pub bucket: i64,
    pub per_model: Vec<ModelSeriesEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub from: String,
    pub to: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagModelEntry {
    pub model: String,
    pub sessions: i64,
    pub turns: i64,
    pub cost_usd: f64,
    pub ingest_cost: f64,
    pub generate_cost: f64,
    pub avg_rework: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkTagRow {
    pub work_tag: String,
    pub per_model: Vec<TagModelEntry>,
    pub session_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsReport {
    pub range: RangeOut,
    pub granularity: String,
    pub rows: Vec<ModelRow>,
    pub series: Vec<ModelSeriesBucket>,
    pub mixed_sessions: i64,
    pub handoffs: Vec<Handoff>,
    pub by_work_tag: Vec<WorkTagRow>,
    /// True when at least one included session has two or more distinct work
    /// tags. Tagged costs are never pro-rated.
    pub overlapping: bool,
    pub total_sessions: i64,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub cost_note: String,
    pub timings: ReportTimings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffsReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub range: RangeOut,
    pub granularity: String,
    pub handoffs: Vec<Handoff>,
    pub timings: ReportTimings,
}

fn aggregate_model_group_value(
    row: &AggregateRow,
    granularity: &str,
    prices: &PriceTable,
) -> Option<String> {
    match granularity {
        "raw" => row.model.clone(),
        "provider" => Some(
            row.model
                .as_deref()
                .map(|model| prices.provider(model).as_str().to_string())
                .unwrap_or_else(|| "other".to_string()),
        ),
        _ => row.family.clone(),
    }
}

fn finish_model_series(
    series_map: BTreeMap<i64, BTreeMap<String, TokenAcc>>,
    series_sessions: BTreeMap<(i64, String), HashSet<SessionKey>>,
) -> Vec<ModelSeriesBucket> {
    series_map
        .into_iter()
        .map(|(bucket, per_model)| ModelSeriesBucket {
            bucket,
            per_model: per_model
                .into_iter()
                .map(|(model, acc)| ModelSeriesEntry {
                    cost_usd: acc.cost,
                    tokens: acc.input + acc.output + acc.cache_read + acc.cache_write,
                    sessions: series_sessions
                        .get(&(bucket, model.clone()))
                        .map(|set| set.len() as i64)
                        .unwrap_or(0),
                    model,
                })
                .collect(),
        })
        .collect()
}

fn model_series_from_turns(
    turns: &[TurnRecord],
    granularity: &str,
    bucket: &str,
    prices: &PriceTable,
) -> Vec<ModelSeriesBucket> {
    let mut series_map: BTreeMap<i64, BTreeMap<String, TokenAcc>> = BTreeMap::new();
    let mut series_sessions: BTreeMap<(i64, String), HashSet<SessionKey>> = BTreeMap::new();
    for turn in turns {
        let name = model_group_value(turn, granularity, prices);
        let Some(name) = name else { continue };
        let bucket_ts = bucket_start(turn.ts, bucket);
        series_map
            .entry(bucket_ts)
            .or_default()
            .entry(name.clone())
            .or_default()
            .add(turn);
        series_sessions
            .entry((bucket_ts, name))
            .or_default()
            .insert((turn.kind.clone(), turn.session_id.clone()));
    }
    finish_model_series(series_map, series_sessions)
}

fn model_series_from_aggregates(
    rows: &[AggregateRow],
    granularity: &str,
    bucket: &str,
    prices: &PriceTable,
) -> Vec<ModelSeriesBucket> {
    let mut series_map: BTreeMap<i64, BTreeMap<String, TokenAcc>> = BTreeMap::new();
    let mut series_sessions: BTreeMap<(i64, String), HashSet<SessionKey>> = BTreeMap::new();
    for row in rows {
        let name = aggregate_model_group_value(row, granularity, prices);
        let Some(name) = name else { continue };
        let bucket_ts = bucket_start(day_start(row.day), bucket);
        series_map
            .entry(bucket_ts)
            .or_default()
            .entry(name.clone())
            .or_default()
            .add_aggregate(row);
        series_sessions
            .entry((bucket_ts, name))
            .or_default()
            .insert((row.kind.clone(), row.session_id.clone()));
    }
    finish_model_series(series_map, series_sessions)
}

fn work_tag_rows(pass: &Pass) -> Vec<WorkTagRow> {
    let mut tag_session_keys: BTreeMap<String, HashSet<SessionKey>> = BTreeMap::new();
    for ((tag, _), keys) in &pass.tag_model_sessions {
        tag_session_keys
            .entry(tag.clone())
            .or_default()
            .extend(keys.iter().cloned());
    }
    let mut tags: BTreeMap<String, Vec<TagModelEntry>> = BTreeMap::new();
    for ((tag, model), acc) in &pass.tag_model {
        let keys = pass
            .tag_model_sessions
            .get(&(tag.clone(), model.clone()))
            .cloned()
            .unwrap_or_default();
        tags.entry(tag.clone()).or_default().push(TagModelEntry {
            model: model.clone(),
            sessions: keys.len() as i64,
            turns: acc.turns,
            cost_usd: acc.cost,
            ingest_cost: acc.ingest,
            generate_cost: acc.generate,
            avg_rework: avg_rework(&pass.sessions, &keys),
        });
    }
    tags.into_iter()
        .map(|(work_tag, mut per_model)| {
            per_model.sort_by(|a, b| {
                b.cost_usd
                    .partial_cmp(&a.cost_usd)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            let session_count = tag_session_keys
                .get(&work_tag)
                .map(|set| set.len() as i64)
                .unwrap_or(0);
            WorkTagRow {
                work_tag,
                per_model,
                session_count,
            }
        })
        .collect()
}

fn models_report_from_pass(
    options: &ModelsOptions,
    prices: &PriceTable,
    pass: Pass,
    series: Vec<ModelSeriesBucket>,
    range: RangeOut,
    timings: ReportTimings,
    started: Instant,
) -> ModelsReport {
    let rows = build_model_rows(&pass, &options.granularity, prices);
    let mixed_sessions = pass
        .sessions
        .values()
        .filter(|session| session.families.len() >= 2)
        .count() as i64;
    let overlapping = pass.sessions.values().any(|session| {
        session
            .tags
            .iter()
            .filter(|tag| !tag.is_empty())
            .collect::<HashSet<_>>()
            .len()
            >= 2
    });
    let by_work_tag = work_tag_rows(&pass);
    let timings = finish_timings(timings, started);
    log_report_timings("models", timings);
    ModelsReport {
        range,
        granularity: options.granularity.clone(),
        rows,
        series,
        mixed_sessions,
        handoffs: Vec::new(),
        by_work_tag,
        overlapping,
        total_sessions: pass.sessions.len() as i64,
        price_source: prices.source_summary(),
        price_coverage: pass.price_coverage.finish(),
        cost_note: COST_NOTE.to_string(),
        timings,
    }
}

fn count_handoffs(turns: &[TurnRecord], granularity: &str, prices: &PriceTable) -> Vec<Handoff> {
    // A model change between consecutive turns of one session is a hand-off.
    // Counted at the requested granularity so a terra -> sol switch is visible
    // in `raw` mode even though both share the `gpt-5.6` family. Counts only;
    // no claim about whether the switch helped.
    let mut handoff_counts: BTreeMap<(String, String), i64> = BTreeMap::new();
    let mut models_by_session: BTreeMap<SessionKey, Vec<(i64, String)>> = BTreeMap::new();
    for turn in turns {
        let name = model_group_value(turn, granularity, prices);
        let Some(name) = name else { continue };
        let key: SessionKey = (turn.kind.clone(), turn.session_id.clone());
        models_by_session
            .entry(key)
            .or_default()
            .push((turn.seq, name));
    }
    for models in models_by_session.values_mut() {
        models.sort_unstable_by_key(|(seq, _)| *seq);
        for pair in models.windows(2) {
            let (previous, current) = (&pair[0].1, &pair[1].1);
            if previous != current {
                *handoff_counts
                    .entry((previous.clone(), current.clone()))
                    .or_insert(0) += 1;
            }
        }
    }
    let mut handoffs: Vec<Handoff> = handoff_counts
        .iter()
        .map(|((from, to), count)| Handoff {
            from: from.clone(),
            to: to.clone(),
            count: *count,
        })
        .collect();
    handoffs.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.from.cmp(&b.from)));
    handoffs
}

pub fn models(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &ModelsOptions,
    now_ms: i64,
) -> Result<ModelsReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    let range_out = RangeOut {
        from: resolved.from,
        to: resolved.to,
        label,
    };
    if let Some(rows) = measured_hybrid_rows(conn, &resolved, filters, &mut timings, true, true)? {
        let mut pass = run_aggregate_pass(&rows, &prices);
        timed_sql(&mut timings, || hydrate_aggregate_sessions(conn, &mut pass.sessions))?;
        fill_tag_model_from_aggregates(&mut pass, &rows);
        let series = model_series_from_aggregates(
            &rows,
            &options.granularity,
            &options.bucket,
            &prices,
        );
        return Ok(models_report_from_pass(
            options, &prices, pass, series, range_out, timings, started,
        ));
    }

    let turns = measured_turns(conn, &resolved, filters, false, &mut timings)?;
    let pass = run_pass(&turns, &prices);
    let series = model_series_from_turns(&turns, &options.granularity, &options.bucket, &prices);
    Ok(models_report_from_pass(
        options, &prices, pass, series, range_out, timings, started,
    ))
}

pub fn model_handoffs(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &ModelsOptions,
    now_ms: i64,
) -> Result<HandoffsReport, String> {
    super::report_cache::report(conn, range, filters, "model_handoffs", &[&options.granularity], now_ms, || model_handoffs_fresh(conn, range, filters, options, now_ms))
}

fn model_handoffs_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &ModelsOptions,
    now_ms: i64,
) -> Result<HandoffsReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    if options.granularity != "provider" && super::heavy_aggregate::eligible_for_range(conn,filters,&resolved) {
        let (handoffs,timings)=super::heavy_aggregate::read_handoffs(conn,&resolved,&options.granularity)?;
        let timings=finish_timings(timings,started);
        log_report_timings("model_handoffs",timings);
        return Ok(HandoffsReport { cache:None,range:RangeOut { from:resolved.from,to:resolved.to,label },
            granularity:options.granularity.clone(),handoffs,timings });
    }
    if options.granularity != "provider" {
        let filter=build_where(&resolved,filters,false);
        let column=if options.granularity=="raw" { "t.model" } else { "t.model_family" };
        let source=if sequential_all_range(&resolved,filters) { "turn t NOT INDEXED" } else { "turn t" };
        // Skip absent names before adjacency, exactly like count_handoffs.
        // Keep self-pairs until Rust so their counts also expose raw work.
        let sql=format!("WITH sequence AS (
            SELECT {column} AS name,LAG({column}) OVER(PARTITION BY t.kind,t.session_id ORDER BY t.seq) AS previous
            FROM {source} JOIN session s USING(kind,session_id) WHERE {} AND {column} IS NOT NULL)
            SELECT previous,name,COUNT(*) AS count FROM sequence GROUP BY previous,name ORDER BY count DESC,previous,name",filter.sql);
        let rows=timed_sql(&mut timings,|| {
            let mut statement=conn.prepare(&sql).map_err(|error|error.to_string())?;
            let rows=statement.query_map(params_from_iter(filter.params.iter()),|row|Ok((row.get::<_,Option<String>>(0)?,row.get::<_,String>(1)?,row.get::<_,i64>(2)?)))
                .map_err(|error|error.to_string())?;
            rows.collect::<Result<Vec<_>,_>>().map_err(|error|error.to_string())
        })?;
        timings.rows_scanned=rows.len() as u64;
        timings.raw_rows=rows.len() as u64;
        timings.raw_turns=rows.iter().map(|row|row.2.max(0) as u64).sum();
        let handoffs=rows.into_iter().filter_map(|(from,to,count)| {
            from.filter(|from|from!=&to).map(|from|Handoff { from,to,count })
        }).collect();
        let timings=finish_timings(timings,started);
        log_report_timings("model_handoffs",timings);
        return Ok(HandoffsReport { cache:None,range:RangeOut { from:resolved.from,to:resolved.to,label },granularity:options.granularity.clone(),handoffs,timings });
    }
    let prices = cached_prices(conn)?;
    let filter = build_where(&resolved, filters, false);
    let sql = format!("SELECT t.kind,t.session_id,t.seq,t.model,t.model_family FROM turn t
        JOIN session s USING(kind,session_id) WHERE {} ORDER BY t.kind,t.session_id,t.seq", filter.sql);
    let sql_started = Instant::now();
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let mut rows = statement.query_map(params_from_iter(filter.params.iter()), |row| Ok((
        (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
        row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?
    ))).map_err(|error| error.to_string())?;
    let mut counts = BTreeMap::<(String,String), i64>::new();
    let mut previous: Option<(SessionKey,String)> = None;
    let mut providers = HashMap::<Option<String>, String>::new();
    let mut sql_time = sql_started.elapsed();
    loop {
        super::report_runtime::checkpoint()?;
        let next_started = Instant::now();
        let row = rows.next();
        sql_time += next_started.elapsed();
        let Some(row) = row else { break; };
        let (key, model, family) = row.map_err(|error| error.to_string())?;
        timings.rows_scanned += 1;
        let name = match options.granularity.as_str() {
            "raw" => model,
            "provider" => Some(providers.entry(model.clone()).or_insert_with(|| model.as_deref()
                .map(|model| prices.provider(model).as_str().to_string()).unwrap_or_else(|| "other".into())).clone()),
            _ => family,
        };
        // Missing models/families are skipped before adjacency, as in the old
        // per-session vectors; null provider names still mean "other".
        let Some(name) = name else { continue; };
        if let Some((old_key, old_name)) = &previous {
            if old_key == &key && old_name != &name { *counts.entry((old_name.clone(),name.clone())).or_default() += 1; }
        }
        previous = Some((key,name));
    }
    timings.sql_ms = sql_time.as_millis().try_into().unwrap_or(u64::MAX);
    timings.raw_rows = timings.rows_scanned;
    timings.raw_turns = timings.rows_scanned;
    let mut handoffs: Vec<_> = counts.into_iter().map(|((from,to),count)| Handoff { from,to,count }).collect();
    handoffs.sort_by(|a,b| b.count.cmp(&a.count).then_with(|| a.from.cmp(&b.from)));
    let timings = finish_timings(timings, started);
    log_report_timings("model_handoffs", timings);
    Ok(HandoffsReport {
        cache: None,
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        granularity: options.granularity.clone(),
        handoffs,
        timings,
    })
}

// ---------------------------------------------------------------------------
// ailog_sessions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct SessionsOptions {
    pub sort: String,
    pub limit: i64,
    pub offset: i64,
}

impl Default for SessionsOptions {
    fn default() -> Self {
        Self {
            sort: "cost".to_string(),
            limit: 50,
            offset: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub kind: String,
    pub session_id: String,
    pub title: Option<String>,
    pub project_label: Option<String>,
    pub git_branch: Option<String>,
    pub origin: Option<String>,
    pub primary_model: Option<String>,
    pub model_count: i64,
    /// 期間内に使われた生モデル名。入出力トークンの多い順、最大3件。
    pub range_models: Vec<String>,
    /// 期間内の distinct 生モデル数。
    pub range_model_count: i64,
    pub is_sidechain: bool,
    #[serde(default)]
    pub lineage: SessionLineage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<SessionPresentation>,
    pub work_tags: Vec<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub wall_ms: Option<i64>,
    pub active_ms: Option<i64>,
    pub turn_count: i64,
    pub user_msg_count: i64,
    pub compact_count: i64,
    pub cost_usd: f64,
    pub rework_score: f64,
    pub goal_summary: Option<String>,
    pub goal_cluster: Option<String>,
}

/// Compact display title shared by the session list and detail response.
/// A first prompt is deliberately reduced to its opening sentence so the API
/// never turns a 300-character raw instruction into a heading.
fn display_title(
    ai_title: Option<String>,
    goal_summary: Option<String>,
    first_prompt: Option<String>,
) -> Option<String> {
    ai_title
        .and_then(non_blank)
        .or_else(|| goal_summary.and_then(non_blank))
        .or_else(|| first_prompt.and_then(first_sentence))
}

fn non_blank(value: String) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn first_sentence(value: String) -> Option<String> {
    let value = value.trim();
    let end = value
        .char_indices()
        .find_map(|(index, ch)| {
            matches!(ch, '。' | '！' | '？' | '.' | '!' | '?' | '\n' | '\r')
                .then_some(index + ch.len_utf8())
        })
        .unwrap_or(value.len());
    non_blank(value[..end].to_string())
}

const UNKNOWN_RANGE_MODEL: &str = "(unknown)";
const RANGE_MODEL_LIMIT: usize = 3;

fn range_model_key(model: Option<&str>) -> String {
    match model {
        Some(name) if !name.is_empty() => name.to_string(),
        _ => UNKNOWN_RANGE_MODEL.to_string(),
    }
}

/// Rank models by in+out tokens (desc), then raw name (asc). Returns the top
/// three names and the distinct count. Shared by the rollup and raw session
/// list so the two paths cannot drift.
fn top_range_models(tokens_by_model: &BTreeMap<String, i64>) -> (Vec<String>, i64) {
    let mut ranked: Vec<(&str, i64)> = tokens_by_model
        .iter()
        .map(|(name, tokens)| (name.as_str(), *tokens))
        .collect();
    ranked.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(right.0)));
    let models = ranked
        .into_iter()
        .take(RANGE_MODEL_LIMIT)
        .map(|(name, _)| name.to_string())
        .collect();
    (models, tokens_by_model.len() as i64)
}

fn apply_range_models(
    row: &mut SessionRow,
    tokens_by_model: Option<&BTreeMap<String, i64>>,
) {
    let empty = BTreeMap::new();
    let (models, count) = top_range_models(tokens_by_model.unwrap_or(&empty));
    row.range_models = models;
    row.range_model_count = count;
}

#[cfg(test)]
mod display_title_tests {
    use super::display_title;

    #[test]
    fn title_priority_uses_ai_then_summary_then_first_sentence() {
        assert_eq!(
            display_title(
                Some(" AI title ".to_string()),
                Some("goal summary".to_string()),
                Some("first sentence。second sentence".to_string()),
            ),
            Some("AI title".to_string()),
        );
        assert_eq!(
            display_title(
                Some("  ".to_string()),
                Some(" goal summary ".to_string()),
                Some("first sentence。second sentence".to_string()),
            ),
            Some("goal summary".to_string()),
        );
        assert_eq!(
            display_title(
                None,
                None,
                Some(" first sentence。second sentence".to_string())
            ),
            Some("first sentence。".to_string()),
        );
    }
}

#[cfg(test)]
mod range_model_tests {
    use super::{top_range_models, UNKNOWN_RANGE_MODEL};
    use std::collections::BTreeMap;

    #[test]
    fn ranks_by_tokens_then_name_and_caps_at_three() {
        let mut tokens = BTreeMap::new();
        tokens.insert("high-cost-low-tokens".to_string(), 20);
        tokens.insert("zero-cost-high-tokens".to_string(), 20_000);
        tokens.insert("mid-b".to_string(), 100);
        tokens.insert("mid-a".to_string(), 100);
        let (models, count) = top_range_models(&tokens);
        assert_eq!(
            models,
            vec![
                "zero-cost-high-tokens".to_string(),
                "mid-a".to_string(),
                "mid-b".to_string()
            ]
        );
        assert_eq!(count, 4);
    }

    #[test]
    fn unknown_sentinel_is_the_usage_group_key() {
        assert_eq!(UNKNOWN_RANGE_MODEL, "(unknown)");
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsReport {
    pub range: RangeOut,
    pub rows: Vec<SessionRow>,
    pub total: i64,
    pub price_source: String,
    pub cost_note: String,
    pub timings: ReportTimings,
}

/// The five reports rendered by the dashboard share the same range and
/// filters. Returning them together lets the query layer share its filtered
/// turn rows rather than scanning the same window once per card.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardReport {
    pub overview: Overview,
    pub series: SeriesReport,
    pub models: ModelsReport,
    pub projects: BreakdownReport,
    pub sessions: SessionsReport,
    pub timings: ReportTimings,
}

#[derive(Default)]
struct SessionSortAcc {
    cost: f64,
    turns: i64,
    recent: i64,
}

pub fn sessions(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &SessionsOptions,
    now_ms: i64,
) -> Result<SessionsReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    let (rows, total, page_sql_ms) = presentation::cached_session_page(conn, &resolved, filters, options, &mut timings)?;
    timings.sql_ms = timings.sql_ms.saturating_add(page_sql_ms);
    let timings = finish_timings(timings, started);
    log_report_timings("sessions", timings);
    Ok(SessionsReport {
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        rows,
        total,
        price_source: prices.source_summary(),
        cost_note: COST_NOTE.to_string(),
        timings,
    })
}

// ---------------------------------------------------------------------------
// Learning feed and rework rankings (Phase 2)
// ---------------------------------------------------------------------------

const FINDING_REPEAT_THRESHOLD: f64 = 0.55;
const MAX_REPEAT_ROWS: usize = 20_000;
const MINHASH_COUNT: usize = 16;
const LSH_BANDS: usize = 8;
const LSH_ROWS: usize = 2;

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct FindingsOptions {
    pub kind: Option<String>,
    pub query: Option<String>,
    pub limit: i64,
    pub offset: i64,
}

impl Default for FindingsOptions {
    fn default() -> Self {
        Self {
            kind: None,
            query: None,
            limit: 50,
            offset: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingRow {
    pub text: String,
    pub kind: String,
    pub session_id: String,
    pub session_kind: String,
    pub date: i64,
    pub goal_summary: Option<String>,
    pub project_label: Option<String>,
    pub cost_usd: f64,
    pub repeat_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingsReport {
    pub rows: Vec<FindingRow>,
    pub total: i64,
    pub repeat_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRankingRow {
    pub name: String,
    pub target: Option<String>,
    pub executions: i64,
    pub failures: i64,
    pub failure_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRankingRow {
    pub path: String,
    pub edit_count: i64,
    pub session_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReworkRankingsReport {
    pub range: RangeOut,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::report_cache::SnapshotInfo>,
    pub failed_commands: Vec<ToolRankingRow>,
    pub rewritten_files: Vec<FileRankingRow>,
    pub timings: ReportTimings,
}

#[derive(Debug, Deserialize)]
struct StoredFinding {
    text: String,
    kind: String,
}

fn learning_keys(
    conn: &Connection,
    resolved: &ResolvedRange,
    filters: &Filters,
) -> Result<BTreeSet<SessionKey>, String> {
    Ok(learning_keys_with_timings(conn, resolved, filters)?.0)
}

fn learning_keys_with_timings(
    conn: &Connection,
    resolved: &ResolvedRange,
    filters: &Filters,
) -> Result<(BTreeSet<SessionKey>, ReportTimings), String> {
    let mut timings = ReportTimings::default();
    let keys = if let Some(rows) = measured_hybrid_rows(conn, resolved, filters, &mut timings, false, false)? {
        rows.into_iter().filter(|row| row.origin.as_deref() != Some("ailog-internal"))
            .map(|row| (row.kind,row.session_id)).collect()
    } else {
        let filter = build_where(resolved, filters, false);
        let started = Instant::now();
        let sql = format!("SELECT DISTINCT t.kind,t.session_id FROM turn t JOIN session s USING(kind,session_id)
            WHERE {} AND COALESCE(s.origin,'unknown')<>'ailog-internal'", filter.sql);
        let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
        let rows = statement.query_map(params_from_iter(filter.params.iter()), |row| Ok((row.get(0)?,row.get(1)?)))
            .map_err(|error| error.to_string())?;
        let keys: BTreeSet<SessionKey> = rows.collect::<Result<_,_>>().map_err(|error| error.to_string())?;
        timings.sql_ms = elapsed_ms(started);
        timings.rows_scanned = keys.len() as u64;
        timings.raw_rows = keys.len() as u64;
        timings.raw_turns_measured = false;
        keys
    };
    Ok((keys, timings))
}

fn normalized_ngrams(text: &str) -> HashSet<String> {
    let normalized: String = text
        .chars()
        .filter(|ch| !ch.is_whitespace() && !ch.is_ascii_punctuation())
        .flat_map(char::to_lowercase)
        .collect();
    let chars: Vec<char> = normalized.chars().collect();
    chars.windows(3).map(|gram| gram.iter().collect()).collect()
}

fn jaccard(left: &HashSet<String>, right: &HashSet<String>) -> f64 {
    let union = left.union(right).count();
    if union == 0 {
        return 0.0;
    }
    left.intersection(right).count() as f64 / union as f64
}

fn hash64(bytes: &[u8], seed: u64) -> u64 {
    // Fixed FNV-1a variant: repeat grouping must never depend on process RNG.
    let mut value = 0xcbf2_9ce4_8422_2325u64 ^ seed;
    for byte in bytes {
        value ^= u64::from(*byte);
        value = value.wrapping_mul(0x0000_0100_0000_01b3);
    }
    value ^ (value >> 32)
}

fn minhash(grams: &HashSet<String>) -> [u64; MINHASH_COUNT] {
    let mut signature = [u64::MAX; MINHASH_COUNT];
    for gram in grams {
        for (index, slot) in signature.iter_mut().enumerate() {
            let seed = 0x9e37_79b9_7f4a_7c15u64.wrapping_mul((index + 1) as u64);
            *slot = (*slot).min(hash64(gram.as_bytes(), seed));
        }
    }
    signature
}

fn apply_repeat_counts_exact(rows: &mut [FindingRow]) {
    let grams: Vec<HashSet<String>> = rows
        .iter()
        .map(|row| normalized_ngrams(&row.text))
        .collect();
    let mut parents: Vec<usize> = (0..rows.len()).collect();
    fn root(parents: &mut [usize], node: usize) -> usize {
        if parents[node] != node {
            let parent = root(parents, parents[node]);
            parents[node] = parent;
        }
        parents[node]
    }
    for left in 0..rows.len() {
        for right in (left + 1)..rows.len() {
            if rows[left].session_kind == rows[right].session_kind
                && rows[left].session_id == rows[right].session_id
            {
                continue;
            }
            if jaccard(&grams[left], &grams[right]) >= FINDING_REPEAT_THRESHOLD {
                let left_root = root(&mut parents, left);
                let right_root = root(&mut parents, right);
                if left_root != right_root {
                    parents[right_root] = left_root;
                }
            }
        }
    }
    let mut counts: HashMap<usize, i64> = HashMap::new();
    for index in 0..rows.len() {
        let group = root(&mut parents, index);
        *counts.entry(group).or_default() += 1;
    }
    for index in 0..rows.len() {
        rows[index].repeat_count = counts[&root(&mut parents, index)];
    }
}

fn apply_repeat_counts(rows: &mut [FindingRow]) -> bool {
    if rows.len() > MAX_REPEAT_ROWS {
        return true;
    }
    let grams: Vec<HashSet<String>> = rows
        .iter()
        .map(|row| normalized_ngrams(&row.text))
        .collect();
    let signatures: Vec<[u64; MINHASH_COUNT]> = grams.iter().map(minhash).collect();
    let mut candidates: HashMap<(usize, u64, u64), Vec<usize>> = HashMap::new();
    let mut parents: Vec<usize> = (0..rows.len()).collect();
    fn root(parents: &mut [usize], node: usize) -> usize {
        if parents[node] != node {
            let parent = root(parents, parents[node]);
            parents[node] = parent;
        }
        parents[node]
    }
    for (index, signature) in signatures.iter().enumerate() {
        for band in 0..LSH_BANDS {
            let start = band * LSH_ROWS;
            let key = (band, signature[start], signature[start + 1]);
            if let Some(previous) = candidates.get(&key) {
                for &left in previous {
                    if rows[left].session_kind == rows[index].session_kind
                        && rows[left].session_id == rows[index].session_id
                    {
                        continue;
                    }
                    // Threshold-neighbour pairs are intentionally approximate: an LSH miss
                    // can only under-count repeats, never create an unverified repeat.
                    if jaccard(&grams[left], &grams[index]) >= FINDING_REPEAT_THRESHOLD {
                        let left_root = root(&mut parents, left);
                        let right_root = root(&mut parents, index);
                        if left_root != right_root {
                            parents[right_root] = left_root;
                        }
                    }
                }
            }
            candidates.entry(key).or_default().push(index);
        }
    }
    let mut counts: HashMap<usize, i64> = HashMap::new();
    for index in 0..rows.len() {
        let group = root(&mut parents, index);
        *counts.entry(group).or_default() += 1;
    }
    for index in 0..rows.len() {
        rows[index].repeat_count = counts[&root(&mut parents, index)];
    }
    false
}

#[cfg(test)]
mod repeat_tests {
    use super::*;

    fn row(group: &str, index: usize) -> FindingRow {
        let words = if group == "alpha" {
            "alpha bravo charlie delta echo foxtrot"
        } else {
            "uniform victor whiskey xray yankee zulu"
        };
        FindingRow {
            text: format!("{words} {index}"),
            kind: "gotcha".into(),
            session_id: format!("s-{group}-{index}"),
            session_kind: "codex".into(),
            date: index as i64,
            goal_summary: None,
            project_label: None,
            cost_usd: 0.0,
            repeat_count: 1,
        }
    }

    #[test]
    fn lsh_matches_exact_for_threshold_separated_300_row_fixture() {
        let mut approximate = (0..150).map(|i| row("alpha", i)).collect::<Vec<_>>();
        approximate.extend((0..150).map(|i| row("omega", i + 150)));
        let mut exact = approximate.clone();
        // Same-group strings share every 3-gram except the numeric suffix;
        // group vocabularies are disjoint, so this fixture is away from .55.
        assert!(
            jaccard(
                &normalized_ngrams(&approximate[0].text),
                &normalized_ngrams(&approximate[1].text)
            ) >= 0.7
        );
        assert!(
            jaccard(
                &normalized_ngrams(&approximate[0].text),
                &normalized_ngrams(&approximate[151].text)
            ) <= 0.35
        );
        assert!(!apply_repeat_counts(&mut approximate));
        apply_repeat_counts_exact(&mut exact);
        assert_eq!(
            approximate
                .iter()
                .map(|r| r.repeat_count)
                .collect::<Vec<_>>(),
            exact.iter().map(|r| r.repeat_count).collect::<Vec<_>>()
        );
    }

    #[test]
    fn repeat_detection_reports_truncation_over_limit() {
        let mut rows = (0..=MAX_REPEAT_ROWS)
            .map(|i| row("unique", i))
            .collect::<Vec<_>>();
        assert!(apply_repeat_counts(&mut rows));
        assert!(rows.iter().all(|row| row.repeat_count == 1));
    }
}

pub fn findings(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    options: &FindingsOptions,
    now_ms: i64,
) -> Result<FindingsReport, String> {
    let (resolved, _) = range.resolve(now_ms);
    let keys = learning_keys(conn, &resolved, filters)?;
    if keys.is_empty() {
        return Ok(FindingsReport {
            rows: Vec::new(),
            total: 0,
            repeat_truncated: false,
        });
    }
    let kind_filter = options.kind.as_deref().filter(|value| !value.is_empty());
    let query_filter = options
        .query
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    let mut stmt = conn.prepare(
        "SELECT sm.kind, sm.session_id, sm.findings, s.started_at, COALESCE(sm.goal_summary, s.goal_summary), s.project_label, COALESCE(s.cost_usd, 0) \
         FROM summary sm JOIN session s ON s.kind = sm.kind AND s.session_id = sm.session_id \
         WHERE COALESCE(s.origin, 'unknown') <> 'ailog-internal'"
    ).map_err(|err| format!("prepare findings: {err}"))?;
    let records = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, f64>(6)?,
            ))
        })
        .map_err(|err| format!("query findings: {err}"))?;
    let mut rows = Vec::new();
    for record in records {
        let (session_kind, session_id, raw, date, goal_summary, project_label, cost_usd) =
            record.map_err(|err| format!("read finding: {err}"))?;
        if !keys.contains(&(session_kind.clone(), session_id.clone())) {
            continue;
        }
        let stored: Vec<StoredFinding> = raw
            .as_deref()
            .and_then(|value| serde_json::from_str(value).ok())
            .unwrap_or_default();
        for finding in stored {
            if finding.text.trim().is_empty()
                || kind_filter.is_some_and(|kind| kind != finding.kind)
                || query_filter
                    .as_ref()
                    .is_some_and(|query| !finding.text.to_lowercase().contains(query))
            {
                continue;
            }
            rows.push(FindingRow {
                text: finding.text,
                kind: finding.kind,
                session_id: session_id.clone(),
                session_kind: session_kind.clone(),
                date,
                goal_summary: goal_summary.clone(),
                project_label: project_label.clone(),
                cost_usd,
                repeat_count: 1,
            });
        }
    }
    rows.sort_by(|left, right| {
        right
            .date
            .cmp(&left.date)
            .then_with(|| left.session_kind.cmp(&right.session_kind))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    let repeat_truncated = apply_repeat_counts(&mut rows);
    let total = rows.len() as i64;
    let offset = options.offset.max(0) as usize;
    let limit = options.limit.clamp(0, 50) as usize;
    Ok(FindingsReport {
        rows: rows.into_iter().skip(offset).take(limit).collect(),
        total,
        repeat_truncated,
    })
}

pub fn rework_rankings(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<ReworkRankingsReport, String> {
    super::report_cache::report(conn, range, filters, "rework_rankings", &[], now_ms, || rework_rankings_fresh(conn, range, filters, now_ms))
}

fn rework_rankings_fresh(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<ReworkRankingsReport, String> {
    let started = Instant::now();
    let (resolved, label) = range.resolve(now_ms);
    if super::heavy_aggregate::eligible_for_range(conn,filters,&resolved) {
        let (failed_commands,rewritten_files,timings)=super::heavy_aggregate::read_rework(conn,&resolved)?;
        let timings=finish_timings(timings,started);
        log_report_timings("rework_rankings",timings);
        return Ok(ReworkRankingsReport { range:RangeOut { from:resolved.from,to:resolved.to,label },
            cache:None,failed_commands,rewritten_files,timings });
    }
    let (keys, mut timings) = learning_keys_with_timings(conn, &resolved, filters)?;
    if keys.is_empty() {
        let timings = finish_timings(timings, started);
        log_report_timings("rework_rankings", timings);
        return Ok(ReworkRankingsReport {
            range: RangeOut { from: resolved.from, to: resolved.to, label },
        cache: None,
            failed_commands: Vec::new(),
            rewritten_files: Vec::new(),
            timings,
        });
    }
    let mut tool_params = vec![
        SqlValue::Integer(resolved.from),
        SqlValue::Integer(resolved.to),
    ];
    let (turn_join, model_clause) = if filters.models.is_empty() {
        (String::new(), String::new())
    } else {
        let holes = vec!["?"; filters.models.len()].join(",");
        for _ in 0..2 {
            for model in &filters.models {
                tool_params.push(SqlValue::Text(model.clone()));
            }
        }
        (
            "JOIN turn t ON t.kind = te.kind AND t.session_id = te.session_id AND t.request_id = te.turn_key".to_string(),
            format!("AND (t.model_family IN ({holes}) OR t.model IN ({holes}))"),
        )
    };
    let encoded=serde_json::to_string(&keys).map_err(|error|error.to_string())?;
    let requested="WITH requested(kind,session_id) AS (
        SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))";
    let mut params=vec![SqlValue::Text(encoded.clone())];
    params.extend(tool_params);
    let sql=format!("{requested}
        SELECT te.name,NULLIF(TRIM(te.target),''),COUNT(*) AS executions,SUM(COALESCE(te.is_error,0)<>0) AS failures
        FROM requested q JOIN tool_event te ON te.kind=q.kind AND te.session_id=q.session_id
        JOIN session s ON s.kind=te.kind AND s.session_id=te.session_id {turn_join}
        WHERE te.ts>=? AND te.ts<=? AND COALESCE(s.origin,'unknown')<>'ailog-internal' {model_clause}
        GROUP BY te.name,NULLIF(TRIM(te.target),'') HAVING failures>0
        ORDER BY failures DESC,executions DESC,te.name,NULLIF(TRIM(te.target),'') LIMIT 10");
    let failed_commands=timed_sql(&mut timings,|| {
        let mut statement=conn.prepare(&sql).map_err(|error|error.to_string())?;
        let rows=statement.query_map(params_from_iter(params.iter()),|row| {
            let executions:i64=row.get(2)?; let failures:i64=row.get(3)?;
            Ok(ToolRankingRow { name:row.get(0)?,target:row.get(1)?,executions,failures,failure_rate:failures as f64/executions as f64 })
        }).map_err(|error|error.to_string())?;
        rows.collect::<Result<Vec<_>,_>>().map_err(|error|error.to_string())
    })?;
    super::report_runtime::checkpoint()?;
    // file_touch's primary key gives one row per requested session and path.
    let sql=format!("{requested}
        SELECT ft.path,SUM(COALESCE(ft.edit_count,0)) AS edits,COUNT(*) AS sessions
        FROM requested q JOIN file_touch ft ON ft.kind=q.kind AND ft.session_id=q.session_id
        JOIN session s ON s.kind=ft.kind AND s.session_id=ft.session_id
        WHERE COALESCE(ft.edit_count,0)>=3 AND COALESCE(s.origin,'unknown')<>'ailog-internal'
        GROUP BY ft.path ORDER BY edits DESC,sessions DESC,ft.path LIMIT 10");
    let rewritten_files=timed_sql(&mut timings,|| {
        let mut statement=conn.prepare(&sql).map_err(|error|error.to_string())?;
        let rows=statement.query_map([encoded],|row|Ok(FileRankingRow { path:row.get(0)?,edit_count:row.get(1)?,session_count:row.get(2)? }))
            .map_err(|error|error.to_string())?;
        rows.collect::<Result<Vec<_>,_>>().map_err(|error|error.to_string())
    })?;
    timings.rows_scanned+=(failed_commands.len()+rewritten_files.len()) as u64;
    timings.raw_rows+=(failed_commands.len()+rewritten_files.len()) as u64;
    let timings=finish_timings(timings,started);
    log_report_timings("rework_rankings",timings);
    Ok(ReworkRankingsReport { range:RangeOut { from:resolved.from,to:resolved.to,label },cache:None,failed_commands,rewritten_files,timings })
}

/// Assemble the dashboard from one connection and a request-scoped turn-row
/// cache. The report functions remain public for the drill-down surfaces and
/// for parity testing, while the dashboard only reads the current and
/// comparison windows once each.
pub fn dashboard(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    granularity: &str,
    now_ms: i64,
) -> Result<DashboardReport, String> {
    with_turn_cache(|| {
        let started = Instant::now();
        let overview = overview(conn, range, filters, now_ms)?;
        let series = series(
            conn,
            range,
            filters,
            &SeriesOptions {
                bucket: "day".to_string(),
                group_by: "none".to_string(),
            },
            now_ms,
        )?;
        let models = models(
            conn,
            range,
            filters,
            &ModelsOptions {
                granularity: granularity.to_string(),
                bucket: "day".to_string(),
            },
            now_ms,
        )?;
        let projects = breakdown(conn, range, filters, "project", now_ms)?;
        let sessions = sessions(
            conn,
            range,
            filters,
            &SessionsOptions {
                // Keep the first screen bounded. Search, sorting, and later
                // pages use the dedicated ailog_sessions endpoint.
                sort: "rework".to_string(),
                limit: 100,
                offset: 0,
            },
            now_ms,
        )?;
        let sql_ms = overview
            .timings
            .sql_ms
            .saturating_add(series.timings.sql_ms)
            .saturating_add(models.timings.sql_ms)
            .saturating_add(projects.timings.sql_ms)
            .saturating_add(sessions.timings.sql_ms);
        let rows_scanned = overview
            .timings
            .rows_scanned
            .saturating_add(series.timings.rows_scanned)
            .saturating_add(models.timings.rows_scanned)
            .saturating_add(projects.timings.rows_scanned)
            .saturating_add(sessions.timings.rows_scanned);
        let timings = ReportTimings {
            sql_ms,
            rows_scanned,
            raw_rows: overview.timings.raw_rows + series.timings.raw_rows + models.timings.raw_rows + projects.timings.raw_rows + sessions.timings.raw_rows,
            rollup_rows: overview.timings.rollup_rows + series.timings.rollup_rows + models.timings.rollup_rows + projects.timings.rollup_rows + sessions.timings.rollup_rows,
            raw_turns: overview.timings.raw_turns + series.timings.raw_turns + models.timings.raw_turns + projects.timings.raw_turns + sessions.timings.raw_turns,
            raw_turns_measured: overview.timings.raw_turns_measured && series.timings.raw_turns_measured && models.timings.raw_turns_measured && projects.timings.raw_turns_measured && sessions.timings.raw_turns_measured,
            build_ms: elapsed_ms(started).saturating_sub(sql_ms),
            session_prepare: sessions.timings.session_prepare,
            path: "raw",
        };
        log_report_timings("dashboard", timings);
        Ok(DashboardReport {
            overview,
            series,
            models,
            projects,
            sessions,
            timings,
        })
    })
}

// ---------------------------------------------------------------------------
// ailog_session_detail
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestSide {
    pub tokens: i64,
    pub cost_usd: f64,
    pub input: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateSide {
    pub tokens: i64,
    pub cost_usd: f64,
    pub output: i64,
    pub reasoning: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IoChars {
    pub read: i64,
    pub exec: i64,
    pub write: i64,
    pub fetch: i64,
    pub prompt: i64,
    pub other: i64,
    /// Marks the block as a character count, never converted to tokens.
    pub estimation: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IoFiles {
    pub read_files: i64,
    pub written_files: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCostBreakdown {
    pub ingest: IngestSide,
    pub generate: GenerateSide,
    pub ingest_ratio: f64,
    pub cache_hit_rate: f64,
    pub io_chars: IoChars,
    pub io_files: IoFiles,
    pub note: String,
}

pub const BREAKDOWN_NOTE: &str = "「取り込み側（読み）」の額は、会話履歴やシステムの指示、ファイルの内容、ツールの結果など、モデルに送った入力全体のコスト相当です。ファイルを読んだ分だけの額は分からないため、入力全体の額をその上限としています。文字数は別に推定し、トークンには換算しません。";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDetail {
    pub seq: i64,
    pub request_id: Option<String>,
    pub ts: i64,
    pub model: Option<String>,
    pub model_family: Option<String>,
    pub effort: Option<String>,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
    pub duration_ms: Option<i64>,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSummary {
    pub name: String,
    pub calls: i64,
    pub errors: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReworkDetail {
    pub tool_error_count: i64,
    pub tool_call_count: i64,
    pub tool_error_rate: f64,
    pub correction_hits: i64,
    pub max_file_edits: i64,
    pub churn_files: i64,
    pub retry_bash: i64,
    pub abandoned: bool,
    pub score: f64,
    pub score_note: String,
}

pub const SCORE_NOTE: &str =
    "score is a 0-100 composite for relative comparison between sessions, not an \
     absolute quality judgement.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryRow {
    pub created_at: i64,
    pub model_used: Option<String>,
    pub findings: Option<String>,
    pub rework_note: Option<String>,
    pub cost_note: Option<String>,
    pub outcome: Option<String>,
    pub confidence: Option<String>,
    pub rework_category: Option<String>,
    pub prompt_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub session: SessionRow,
    pub cwd: Option<String>,
    pub ai_title: Option<String>,
    pub first_prompt: Option<String>,
    pub goal_key: Option<String>,
    pub agent_names: Vec<String>,
    pub cli_version: Option<String>,
    pub plan_type: Option<String>,
    pub turns: Vec<TurnDetail>,
    pub tools: Vec<ToolSummary>,
    pub rework: ReworkDetail,
    pub cost_breakdown: SessionCostBreakdown,
    pub accounting: AccountingTotals,
    pub summary: Option<SummaryRow>,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    pub cost_note: String,
}

pub fn session_detail(
    conn: &Connection,
    kind: &str,
    session_id: &str,
) -> Result<SessionDetail, String> {
    let prices = cached_prices(conn)?;

    let (
        ai_title,
        first_prompt,
        project_label,
        git_branch,
        origin,
        primary_model,
        model_count,
        is_sidechain,
        work_tags,
        started_at,
        ended_at,
        wall_ms,
        active_ms,
        turn_count,
        user_msg_count,
        compact_count,
        cost_usd,
        cwd,
        goal_key,
        agent_names,
        cli_version,
        plan_type,
        read_chars,
        exec_chars,
        write_chars,
        fetch_chars,
        other_chars,
        prompt_chars,
        read_files,
        written_files,
        goal_summary,
        goal_cluster,
    ) = conn
        .query_row(
            "SELECT ai_title, first_prompt, project_label, git_branch, origin, primary_model, \
             model_count, is_sidechain, work_tags, started_at, ended_at, wall_ms, active_ms, \
             turn_count, user_msg_count, compact_count, cost_usd, cwd, goal_key, agent_names, \
             cli_version, plan_type, read_chars, exec_chars, write_chars, fetch_chars, \
             other_chars, prompt_chars, read_files, written_files, goal_summary, goal_cluster \
             FROM session WHERE kind = ?1 AND session_id = ?2",
            rusqlite::params![kind, session_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)? != 0,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<i64>>(9)?,
                    row.get::<_, Option<i64>>(10)?,
                    row.get::<_, Option<i64>>(11)?,
                    row.get::<_, Option<i64>>(12)?,
                    row.get::<_, i64>(13)?,
                    row.get::<_, i64>(14)?,
                    row.get::<_, i64>(15)?,
                    row.get::<_, f64>(16)?,
                    row.get::<_, Option<String>>(17)?,
                    row.get::<_, Option<String>>(18)?,
                    row.get::<_, Option<String>>(19)?,
                    row.get::<_, Option<String>>(20)?,
                    row.get::<_, Option<String>>(21)?,
                    row.get::<_, i64>(22)?,
                    row.get::<_, i64>(23)?,
                    row.get::<_, i64>(24)?,
                    row.get::<_, i64>(25)?,
                    row.get::<_, i64>(26)?,
                    row.get::<_, i64>(27)?,
                    row.get::<_, i64>(28)?,
                    row.get::<_, i64>(29)?,
                    row.get::<_, Option<String>>(30)?,
                    row.get::<_, Option<String>>(31)?,
                ))
            },
        )
        .map_err(|err| format!("session {kind}/{session_id} not found: {err}"))?;

    let mut turns = Vec::new();
    let mut price_coverage = PriceCoverageAcc::default();
    let mut ingest = IngestSide {
        tokens: 0,
        cost_usd: 0.0,
        input: 0,
        cache_read: 0,
        cache_write: 0,
    };
    let mut generate = GenerateSide {
        tokens: 0,
        cost_usd: 0.0,
        output: 0,
        reasoning: 0,
    };
    {
        let mut stmt = conn
            .prepare(
                "SELECT seq, request_id, ts, model, model_family, effort, input_tokens, \
                 output_tokens, cache_read_tokens, cache_write_5m_tokens, \
                 cache_write_1h_tokens, reasoning_tokens, duration_ms, tool_calls, \
                 tool_errors, cost_usd, ingest_cost_usd, generate_cost_usd \
                 FROM turn WHERE kind = ?1 AND session_id = ?2 AND usage_state IN ('canonical','legacy') ORDER BY seq",
            )
            .map_err(|err| format!("prepare turns: {err}"))?;
        let rows = stmt
            .query_map(rusqlite::params![kind, session_id], |row| {
                let cache_write = row.get::<_, i64>(9)? + row.get::<_, i64>(10)?;
                Ok((
                    TurnDetail {
                        seq: row.get(0)?,
                        request_id: row.get(1)?,
                        ts: row.get(2)?,
                        model: row.get(3)?,
                        model_family: row.get(4)?,
                        effort: row.get(5)?,
                        input: row.get(6)?,
                        output: row.get(7)?,
                        cache_read: row.get(8)?,
                        cache_write,
                        reasoning: row.get(11)?,
                        duration_ms: row.get(12)?,
                        tool_calls: row.get(13)?,
                        tool_errors: row.get(14)?,
                        cost_usd: row.get(15)?,
                    },
                    row.get::<_, f64>(16)?,
                    row.get::<_, f64>(17)?,
                ))
            })
            .map_err(|err| format!("read turns: {err}"))?;
        for row in rows {
            let (turn, ingest_cost, generate_cost) = row.map_err(|err| format!("turn: {err}"))?;
            ingest.input += turn.input;
            ingest.cache_read += turn.cache_read;
            ingest.cache_write += turn.cache_write;
            ingest.cost_usd += ingest_cost;
            generate.output += turn.output;
            generate.reasoning += turn.reasoning;
            generate.cost_usd += generate_cost;
            price_coverage.add_model_tokens(
                turn.model.as_deref(),
                turn.input + turn.output + turn.cache_read + turn.cache_write,
                &prices,
            );
            turns.push(turn);
        }
    }
    ingest.tokens = ingest.input + ingest.cache_read + ingest.cache_write;
    generate.tokens = generate.output;

    let mut tools = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT name, COUNT(*), SUM(is_error) FROM tool_event \
                 WHERE kind = ?1 AND session_id = ?2 GROUP BY name ORDER BY COUNT(*) DESC",
            )
            .map_err(|err| format!("prepare tools: {err}"))?;
        let rows = stmt
            .query_map(rusqlite::params![kind, session_id], |row| {
                Ok(ToolSummary {
                    name: row.get(0)?,
                    calls: row.get(1)?,
                    errors: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                })
            })
            .map_err(|err| format!("read tools: {err}"))?;
        for row in rows {
            tools.push(row.map_err(|err| format!("tool: {err}"))?);
        }
    }

    let rework = conn
        .query_row(
            "SELECT tool_error_count, tool_call_count, tool_error_rate, correction_count, \
             max_file_edits, churn_files, retry_bash, abandoned, score FROM rework \
             WHERE kind = ?1 AND session_id = ?2",
            rusqlite::params![kind, session_id],
            |row| {
                Ok(ReworkDetail {
                    tool_error_count: row.get(0)?,
                    tool_call_count: row.get(1)?,
                    tool_error_rate: row.get(2)?,
                    correction_hits: row.get(3)?,
                    max_file_edits: row.get(4)?,
                    churn_files: row.get(5)?,
                    retry_bash: row.get(6)?,
                    abandoned: row.get::<_, i64>(7)? != 0,
                    score: row.get(8)?,
                    score_note: SCORE_NOTE.to_string(),
                })
            },
        )
        .unwrap_or(ReworkDetail {
            tool_error_count: 0,
            tool_call_count: 0,
            tool_error_rate: 0.0,
            correction_hits: 0,
            max_file_edits: 0,
            churn_files: 0,
            retry_bash: 0,
            abandoned: false,
            score: 0.0,
            score_note: SCORE_NOTE.to_string(),
        });

    let summary = conn
        .query_row(
            "SELECT created_at, model_used, findings, rework_note, cost_note, outcome, confidence, rework_category, prompt_version FROM summary \
             WHERE kind = ?1 AND session_id = ?2 AND (parse_error IS NULL OR last_ok_at IS NOT NULL)",
            rusqlite::params![kind, session_id],
            |row| {
                Ok(SummaryRow {
                    created_at: row.get(0)?,
                    model_used: row.get(1)?,
                    findings: row.get(2)?,
                    rework_note: row.get(3)?,
                    cost_note: row.get(4)?,
                    outcome: row.get(5)?,
                    confidence: row.get(6)?,
                    rework_category: row.get(7)?,
                    prompt_version: row.get(8)?,
                })
            },
        )
        .ok();

    let total_cost = ingest.cost_usd + generate.cost_usd;
    let cache_denominator = ingest.tokens;
    let cost_breakdown = SessionCostBreakdown {
        ingest_ratio: if total_cost > 0.0 {
            ingest.cost_usd / total_cost
        } else {
            0.0
        },
        cache_hit_rate: if cache_denominator > 0 {
            ingest.cache_read as f64 / cache_denominator as f64
        } else {
            0.0
        },
        io_chars: IoChars {
            read: read_chars,
            exec: exec_chars,
            write: write_chars,
            fetch: fetch_chars,
            prompt: prompt_chars,
            other: other_chars,
            estimation: "char_count_only".to_string(),
        },
        io_files: IoFiles {
            read_files,
            written_files,
        },
        note: BREAKDOWN_NOTE.to_string(),
        ingest,
        generate,
    };

    Ok(SessionDetail {
        session: SessionRow {
            kind: kind.to_string(),
            session_id: session_id.to_string(),
            title: display_title(ai_title.clone(), goal_summary.clone(), first_prompt.clone()),
            project_label,
            git_branch,
            origin,
            primary_model,
            model_count,
            range_models: Vec::new(),
            range_model_count: 0,
            is_sidechain,
            lineage: presentation::lineage(conn, kind, session_id)?,
            presentation: None,
            work_tags: parse_json_array(work_tags.as_deref()),
            started_at,
            ended_at,
            wall_ms,
            active_ms,
            turn_count,
            user_msg_count,
            compact_count,
            cost_usd,
            rework_score: rework.score,
            goal_summary,
            goal_cluster,
        },
        cwd,
        ai_title,
        first_prompt,
        goal_key,
        agent_names: parse_json_array(agent_names.as_deref()),
        cli_version,
        plan_type,
        turns,
        tools,
        rework,
        cost_breakdown,
        accounting: accounting_where(conn, Where {
            sql: "t.kind = ? AND t.session_id = ?".into(),
            params: vec![SqlValue::Text(kind.into()), SqlValue::Text(session_id.into())],
        })?,
        summary,
        price_source: prices.source_summary(),
        price_coverage: price_coverage.finish(),
        cost_note: COST_NOTE.to_string(),
    })
}

// ---------------------------------------------------------------------------
// ailog_efficiency
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EfficiencyRow {
    pub key: String,
    pub sessions: i64,
    pub turns: i64,
    pub avg_session_cost: f64,
    pub avg_rework: f64,
    pub cache_hit_rate: f64,
    pub output_density: f64,
    pub abandoned_rate: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuantileRow {
    pub quantile: String,
    pub min_turns: i64,
    pub max_turns: i64,
    pub sessions: i64,
    pub avg_cost: f64,
    pub avg_rework: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EfficiencyReport {
    pub range: RangeOut,
    pub by_model: Vec<EfficiencyRow>,
    pub by_effort: Vec<EfficiencyRow>,
    pub by_subagent: Vec<EfficiencyRow>,
    pub by_compaction: Vec<EfficiencyRow>,
    pub turn_quantiles: Vec<QuantileRow>,
    pub price_source: String,
    pub price_coverage: PriceCoverage,
    /// Everything here is a side-by-side comparison. No causal claim is made
    /// or implied by any field.
    pub interpretation_note: String,
    pub cost_note: String,
    pub timings: ReportTimings,
}

pub const INTERPRETATION_NOTE: &str = "各グループは並べて表示しているだけで、差は因果の証拠ではありません。モデル・effort・compact の選択は、作業内容そのものにも影響する理由で行われています。";

// user rule: split sessions beyond 300k context
pub const LARGE_CONTEXT_THRESHOLD: i64 = 300_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCheckSession {
    pub kind: String,
    pub session_id: String,
    pub title: Option<String>,
    pub project_label: Option<String>,
    pub cost_usd: f64,
    pub max_context_tokens: i64,
    pub compact_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCheckFinding {
    pub count: i64,
    pub sessions: Vec<RuleCheckSession>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCheckReport {
    pub range: RangeOut,
    pub large_context: RuleCheckFinding,
    pub compacted: RuleCheckFinding,
    pub timings: ReportTimings,
}

#[derive(Default)]
struct RuleCheckAcc {
    title: Option<String>,
    project_label: Option<String>,
    cost_usd: f64,
    max_context_tokens: i64,
    compact_count: i64,
}

pub fn rule_check(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<RuleCheckReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let turns = measured_turns(conn, &resolved, filters, false, &mut timings)?;
    let mut sessions: BTreeMap<SessionKey, RuleCheckAcc> = BTreeMap::new();
    for turn in turns
        .iter()
        .filter(|turn| turn.origin.as_deref() != Some("ailog-internal"))
    {
        let entry = sessions
            .entry((turn.kind.clone(), turn.session_id.clone()))
            .or_default();
        entry.title = entry
            .title
            .clone()
            .or_else(|| turn.ai_title.clone())
            .or_else(|| turn.first_prompt.clone());
        entry.project_label = entry
            .project_label
            .clone()
            .or_else(|| turn.project_label.clone());
        entry.cost_usd += turn.cost;
        entry.max_context_tokens = entry.max_context_tokens.max(turn.input + turn.cache_read);
        entry.compact_count = entry.compact_count.max(turn.compacts);
    }

    let make_finding = |matches: Vec<RuleCheckSession>| RuleCheckFinding {
        count: matches.len() as i64,
        sessions: matches.into_iter().take(5).collect(),
    };
    let mut rows: Vec<RuleCheckSession> = sessions
        .into_iter()
        .map(|((kind, session_id), acc)| RuleCheckSession {
            kind,
            session_id,
            title: acc.title,
            project_label: acc.project_label,
            cost_usd: acc.cost_usd,
            max_context_tokens: acc.max_context_tokens,
            compact_count: acc.compact_count,
        })
        .collect();
    rows.sort_by(|a, b| {
        b.cost_usd
            .partial_cmp(&a.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    let large_context = make_finding(
        rows.iter()
            .filter(|row| row.max_context_tokens > LARGE_CONTEXT_THRESHOLD)
            .cloned()
            .collect(),
    );
    let compacted = make_finding(
        rows.into_iter()
            .filter(|row| row.compact_count > 0)
            .collect(),
    );
    let timings = finish_timings(timings, started);
    log_report_timings("rule_check", timings);
    Ok(RuleCheckReport {
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        large_context,
        compacted,
        timings,
    })
}

fn efficiency_rows(
    groups: BTreeMap<String, (TokenAcc, HashSet<SessionKey>)>,
    sessions: &BTreeMap<SessionKey, SessionAcc>,
) -> Vec<EfficiencyRow> {
    let mut rows: Vec<EfficiencyRow> = groups
        .into_iter()
        .map(|(key, (acc, keys))| {
            let abandoned = keys
                .iter()
                .filter_map(|item| sessions.get(item))
                .filter(|session| session.abandoned)
                .count();
            EfficiencyRow {
                key,
                sessions: keys.len() as i64,
                turns: acc.turns,
                avg_session_cost: if keys.is_empty() {
                    0.0
                } else {
                    acc.cost / keys.len() as f64
                },
                avg_rework: avg_rework(sessions, &keys),
                cache_hit_rate: acc.cache_hit_rate(),
                output_density: acc.output_density(),
                abandoned_rate: if keys.is_empty() {
                    0.0
                } else {
                    abandoned as f64 / keys.len() as f64
                },
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        b.avg_session_cost
            .partial_cmp(&a.avg_session_cost)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.key.cmp(&b.key))
    });
    rows
}

pub fn efficiency(
    conn: &Connection,
    range: &Range,
    filters: &Filters,
    now_ms: i64,
) -> Result<EfficiencyReport, String> {
    let started = Instant::now();
    let mut timings = ReportTimings::default();
    let (resolved, label) = range.resolve(now_ms);
    let prices = cached_prices(conn)?;
    // Sub-agent comparison needs the sub-agent rows present regardless of the
    // caller's default.
    let mut effective = filters.clone();
    effective.include_sidechain = true;
    let turns = measured_turns(conn, &resolved, &effective, true, &mut timings)?;
    let pass = run_pass(&turns, &prices);

    let mut by_model: BTreeMap<String, (TokenAcc, HashSet<SessionKey>)> = BTreeMap::new();
    let mut by_effort: BTreeMap<String, (TokenAcc, HashSet<SessionKey>)> = BTreeMap::new();
    let mut by_subagent: BTreeMap<String, (TokenAcc, HashSet<SessionKey>)> = BTreeMap::new();
    let mut by_compaction: BTreeMap<String, (TokenAcc, HashSet<SessionKey>)> = BTreeMap::new();

    for turn in turns.iter() {
        let key: SessionKey = (turn.kind.clone(), turn.session_id.clone());
        let model = turn.family.clone().unwrap_or_else(|| "(unknown)".into());
        let effort = turn.effort.clone().unwrap_or_else(|| "(none)".into());
        let subagent = if turn.is_sidechain {
            "subagent"
        } else {
            "main"
        };
        let compaction = if turn.compacts > 0 {
            "compacted"
        } else {
            "not-compacted"
        };

        for (map, group) in [
            (&mut by_model, model),
            (&mut by_effort, effort),
            (&mut by_subagent, subagent.to_string()),
            (&mut by_compaction, compaction.to_string()),
        ] {
            let entry = map
                .entry(group)
                .or_insert_with(|| (TokenAcc::default(), HashSet::new()));
            entry.0.add(turn);
            entry.1.insert(key.clone());
        }
    }

    // Session-length quantiles, ranked by turn count.
    let mut lengths: Vec<(i64, f64, f64)> = pass
        .sessions
        .values()
        .map(|session| (session.tokens.turns, session.tokens.cost, session.rework))
        .collect();
    lengths.sort_by_key(|(turns, _, _)| *turns);
    let mut turn_quantiles = Vec::new();
    if !lengths.is_empty() {
        let quartile = (lengths.len() as f64 / 4.0).ceil().max(1.0) as usize;
        for (index, chunk) in lengths.chunks(quartile).enumerate().take(4) {
            let sessions = chunk.len() as f64;
            turn_quantiles.push(QuantileRow {
                quantile: format!("Q{}", index + 1),
                min_turns: chunk.first().map(|item| item.0).unwrap_or(0),
                max_turns: chunk.last().map(|item| item.0).unwrap_or(0),
                sessions: chunk.len() as i64,
                avg_cost: chunk.iter().map(|item| item.1).sum::<f64>() / sessions,
                avg_rework: chunk.iter().map(|item| item.2).sum::<f64>() / sessions,
            });
        }
    }

    let timings = finish_timings(timings, started);
    log_report_timings("efficiency", timings);
    Ok(EfficiencyReport {
        range: RangeOut {
            from: resolved.from,
            to: resolved.to,
            label,
        },
        by_model: efficiency_rows(by_model, &pass.sessions),
        by_effort: efficiency_rows(by_effort, &pass.sessions),
        by_subagent: efficiency_rows(by_subagent, &pass.sessions),
        by_compaction: efficiency_rows(by_compaction, &pass.sessions),
        turn_quantiles,
        price_source: prices.source_summary(),
        price_coverage: pass.price_coverage.finish(),
        interpretation_note: INTERPRETATION_NOTE.to_string(),
        cost_note: COST_NOTE.to_string(),
        timings,
    })
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceEntry {
    pub model: String,
    pub input_per_mtok: f64,
    pub output_per_mtok: f64,
    pub cache_read_per_mtok: f64,
    pub cache_write_5m_per_mtok: f64,
    pub cache_write_1h_per_mtok: f64,
    pub source: String,
    pub updated_at: i64,
}

pub fn get_prices(conn: &Connection) -> Result<Vec<PriceEntry>, String> {
    let table = cached_prices(conn)?;
    Ok(table
        .all()
        .into_iter()
        .map(|row| PriceEntry {
            model: row.model,
            input_per_mtok: row.price.input,
            output_per_mtok: row.price.output,
            cache_read_per_mtok: row.price.cache_read,
            cache_write_5m_per_mtok: row.price.cache_write_5m,
            cache_write_1h_per_mtok: row.price.cache_write_1h,
            source: row.source,
            updated_at: row.updated_at,
        })
        .collect())
}

pub(crate) const PRICE_WRITER_WAIT: std::time::Duration = std::time::Duration::from_millis(5_000);

#[cfg(test)]
std::thread_local! {
    static PRICE_WRITER_WAIT_OVERRIDE: std::cell::Cell<Option<std::time::Duration>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn with_price_writer_wait_for_test<T>(timeout: std::time::Duration, run: impl FnOnce() -> T) -> T {
    struct Restore(Option<std::time::Duration>);
    impl Drop for Restore {
        fn drop(&mut self) {
            PRICE_WRITER_WAIT_OVERRIDE.with(|value| value.set(self.0));
        }
    }
    let _restore = Restore(PRICE_WRITER_WAIT_OVERRIDE.with(|value| value.replace(Some(timeout))));
    run()
}

/// Upsert one rate as a user override, then re-price the whole database so the
/// stored costs match the table that produced them.
pub fn set_price(conn: &mut Connection, entry: &PriceEntry) -> Result<usize, String> {
    let writer_wait = PRICE_WRITER_WAIT;
    #[cfg(test)]
    let writer_wait = PRICE_WRITER_WAIT_OVERRIDE.with(|value| value.get().unwrap_or(writer_wait));
    let tx = super::db::write_transaction_within(conn, writer_wait)
        .map_err(|err| format!("begin price update: {err}"))?;
    #[cfg(test)]
    super::db::write_checkpoint(&tx, "price");
    let revision_matched = super::migrate::priced_revision_matches(&tx)?;
    tx.execute(
        "INSERT INTO price (model, input_per_mtok, output_per_mtok, cache_read_per_mtok, \
         cache_write_5m_per_mtok, cache_write_1h_per_mtok, source, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'user', ?7) \
         ON CONFLICT(model) DO UPDATE SET input_per_mtok=excluded.input_per_mtok, \
         output_per_mtok=excluded.output_per_mtok, \
         cache_read_per_mtok=excluded.cache_read_per_mtok, \
         cache_write_5m_per_mtok=excluded.cache_write_5m_per_mtok, \
         cache_write_1h_per_mtok=excluded.cache_write_1h_per_mtok, \
         source='user', updated_at=excluded.updated_at",
        rusqlite::params![
            entry.model,
            entry.input_per_mtok,
            entry.output_per_mtok,
            entry.cache_read_per_mtok,
            entry.cache_write_5m_per_mtok,
            entry.cache_write_1h_per_mtok,
            chrono::Utc::now().timestamp_millis(),
        ],
    )
    .map_err(|err| format!("upsert price: {err}"))?;
    tx.execute(
        "INSERT INTO index_state (key, value) VALUES ('price_generation', '1') \
         ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
        [],
    )
    .map_err(|err| format!("bump price generation: {err}"))?;
    let prices = PriceTable::load(&tx)?;
    let count = crate::ailog::index::reprice_all_in_transaction(&tx, &prices)?;
    if revision_matched {
        super::migrate::record_priced_revision(&tx)?;
    }
    tx.commit()
        .map_err(|err| format!("commit price update: {err}"))?;
    if let Some(path)=conn.path().filter(|path| !path.is_empty()) {
        super::heavy_aggregate::schedule(std::path::Path::new(path));
    }
    Ok(count)
}


#[cfg(test)]
mod grass_parameter_tests {
    use super::*;

    #[test]
    fn metadata_and_weighted_rework_cross_chunk_boundaries() {
        let conn = Connection::open_in_memory().unwrap();
        crate::ailog::schema::init(&conn).unwrap();
        let mut sessions = BTreeMap::new();
        for i in 0..17001 {
            let id = format!("chunk-{i:04}");
            conn.execute("INSERT INTO session(kind,session_id,user_msg_count) VALUES ('claude',?1,?2)",rusqlite::params![id,i]).unwrap();
            conn.execute("INSERT INTO rework(kind,session_id,score,tool_error_count,tool_call_count,correction_count,churn_files,abandoned) VALUES ('claude',?1,?2,1,4,2,3,1)",rusqlite::params![id,i as f64]).unwrap();
            sessions.insert(("claude".to_string(),id), SessionAcc { project_label: None, ai_title: None, first_prompt: None, tags: Vec::new(), user_msgs: 0, wall_ms: 0, active_ms: 0, rework: 0.0, abandoned: false, families: BTreeSet::new(), tokens: TokenAcc::default() });
        }
        hydrate_aggregate_sessions(&conn,&mut sessions).unwrap();
        assert_eq!(sessions.values().map(|s|s.user_msgs).sum::<i64>(),144508500);
        let summary = rework_summary(&conn,&sessions).unwrap();
        assert_eq!(summary.avg_score,8500.0);
        assert_eq!(summary.tool_error_rate,0.25);
        assert_eq!(summary.correction_hits,34002);
        assert_eq!(summary.churn_files,51003);
        assert_eq!(summary.abandoned_sessions,17001);
    }
}

#[cfg(test)]
pub(crate) fn measure_session_assembly_pair(conn: &Connection, range: &Range, now: i64) -> Result<(),String> {
    let filters=Filters::default();
    let resolved=range.resolve(now).0;
    let mut timing=ReportTimings::default();
    let rows=measured_hybrid_rows(conn,&resolved,&filters,&mut timing,false,false)?
        .map_or_else(|| aggregate_raw_span(conn,resolved.from,resolved.to,&filters), Ok)?;
    for sort in ["cost","turns","recent","rework"] {
        for expanded in [false,true] {
            let options=SessionsOptions { sort:sort.into(),limit:100,offset:0 };
            let before=presentation::session_page_reference(conn,&rows,expanded,&options)?;
            let after=presentation::session_page(conn,&rows,expanded,&options)?;
            // Real-copy probes must never print report fields when equality fails.
            assert!(serde_json::to_value(&before).unwrap() == serde_json::to_value((&after.0,after.1)).unwrap(),"session assembly compatibility mismatch");
        }
    }
    Ok(())
}

#[cfg(test)]
mod handoff_stream_compatibility {
    use super::*;
    #[test]
    fn sql_and_stream_handoffs_match_raw_adjacency_with_missing_names_and_filters() {
        let conn=Connection::open_in_memory().unwrap();
        crate::ailog::schema::init(&conn).unwrap();
        crate::ailog::migrate::apply(&conn).unwrap();
        for session in ["a","b"] {
            conn.execute("INSERT INTO session(kind,session_id) VALUES ('claude',?1)",[session]).unwrap();
            for (seq,model,family) in [(1,Some("gpt-5"),Some("gpt")),(2,None,None),(3,Some("claude-opus-4"),Some("claude")),(4,Some(""),Some("")),(5,Some("gpt-5"),Some("gpt"))] {
                conn.execute("INSERT INTO turn(kind,session_id,seq,ts,model,model_family) VALUES ('claude',?1,?2,?3,?4,?5)",rusqlite::params![session,seq,1000+seq,model,family]).unwrap();
            }
        }
        let prices=cached_prices(&conn).unwrap();
        for range in [Range { from:Some(0),to:Some(2000),..Range::default() },Range { preset:Some("all".into()),..Range::default() }] {
            for filters in [Filters::default(),Filters { models:vec!["gpt-5".into()],..Filters::default() }] {
                let turns=read_turns(&conn,&range.resolve(2000).0,&filters,false).unwrap();
                for granularity in ["raw","family","provider","default-family"] {
                    let actual=model_handoffs(&conn,&range,&filters,&ModelsOptions { granularity:granularity.into(),bucket:"day".into() },2000).unwrap();
                    assert_eq!(serde_json::to_value(actual.handoffs).unwrap(),serde_json::to_value(count_handoffs(&turns,granularity,&prices)).unwrap());
                }
            }
        }
    }
}
