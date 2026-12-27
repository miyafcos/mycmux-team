//! Session-level agent telemetry reconstructed from transcript records that
//! livebrief already reads. Context limits missing from claude-codex's
//! transcripts come from its model table.
//!
//! Claude occupancy is the latest assistant turn's
//! `input + cache_read + cache_creation`. Codex occupancy is
//! `last_token_usage.total_tokens`, falling back to input + output.
//! Cost is the ailog reference table applied through `cost_for_turn`, except
//! for Grok, which records its own.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ailog::parse_grok;
use crate::ailog::price::{self, cost_for_turn, PriceTable};

const COST_SOURCE_COMPUTED: &str = "computed";
const COST_SOURCE_REPORTED: &str = "reported";
const SYNTHETIC_MODEL: &str = "<synthetic>";
/// Known families only, used when neither the record nor claude-codex's table
/// states a limit. Unknown names omit `pct`. Claude windows are the published
/// ones (https://platform.claude.com/docs/en/models/overview, read 2026-12-23);
/// Opus 4.6 has 1M only behind `[1m]` in Claude Code. A `[1m]` suffix declares 1M
/// on a Claude id, and Claude occupancy above a 200k row is promoted to 1M;
/// occupancy above 1M omits `pct`. GPT family fallback is 200k (claude-codex)
/// with no promotion. Grok's are `totalContextTokens` of its own model list
/// (tests/fixtures/agent-wire/acp-grok-stage0-*.jsonl; 4.7 from CLI 1.0.116).
const CONTEXT_WINDOWS: &[(&str, u64)] = &[
    ("fable-5.2", 1_000_000),
    ("fable-5.1", 1_000_000),
    ("fable-5", 1_000_000),
    ("mythos-5.1", 1_000_000),
    ("mythos-5", 1_000_000),
    ("mythos-preview", 200_000),
    ("opus-5.6", 1_000_000),
    ("opus-5.5", 1_000_000),
    ("opus-5", 1_000_000),
    ("opus-4.8", 1_000_000),
    ("opus-4.7", 1_000_000),
    ("opus-4.6", 200_000),
    ("opus-4.5", 200_000),
    ("opus-4.1", 200_000),
    ("opus-4.0", 200_000),
    ("sonnet-5.6", 1_000_000),
    ("sonnet-5.5", 1_000_000),
    ("sonnet-5", 1_000_000),
    ("sonnet-4.6", 1_000_000),
    ("sonnet-4.5", 200_000),
    ("sonnet-4.0", 200_000),
    ("haiku-5.5", 1_000_000),
    ("haiku-4.5", 200_000),
    ("grok-4.7", 256_000),
    ("grok-4.6", 500_000),
    ("grok-4.5", 500_000),
    ("gpt-6.3", 200_000),
    ("gpt-6.2", 200_000),
    ("gpt-6.1", 200_000),
    ("gpt-6", 200_000),
    ("gpt-5.6", 200_000),
    ("gpt-5.5", 200_000),
    ("gpt-5.4", 200_000),
];

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTelemetry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<TelemetryModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<TelemetryContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<TelemetryCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns: Option<TelemetryTurns>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryModel {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pct: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryCost {
    pub usd: f64,
    pub source: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

impl Eq for TelemetryCost {}
impl Eq for AgentTelemetry {}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryTurns {
    pub count: u32,
    pub compacts: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BillableTokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write_5m: i64,
    pub cache_write_1h: i64,
    pub model: Option<String>,
}

impl BillableTokens {
    fn mass(&self) -> i64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write_5m)
            .saturating_add(self.cache_write_1h)
    }

    fn input_tier(&self) -> i64 {
        let context = self.input
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write_5m)
            .saturating_add(self.cache_write_1h);
        // Preserve each call's tier even when many short calls add up to a long input.
        if context > price::GPT_LONG_CONTEXT {
            price::GPT_LONG_CONTEXT + 1
        } else if context > price::HAIKU_LONG_CONTEXT {
            price::HAIKU_LONG_CONTEXT + 1
        } else {
            0
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CodexTotals {
    pub input: i64,
    pub cached: i64,
    pub cache_write: i64,
    pub output: i64,
    pub total: i64,
    pub occupancy: i64,
}

impl CodexTotals {
    fn same_usage(&self, other: &Self) -> bool {
        // Compaction can change occupancy without another billable response.
        Self { occupancy: other.occupancy, ..*self } == *other
    }
}

#[derive(Clone, Debug, Default)]
pub struct TelemetryDelta {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub occupancy_tokens: Option<i64>,
    pub context_window: Option<u64>,
    pub billable: Option<BillableTokens>,
    pub replaced_bill: Option<BillableTokens>,
    /// Cost the CLI recorded itself, and whether a turn came without one.
    pub reported_cost_usd: Option<f64>,
    pub cost_unreported: bool,
    pub turn_inc: u32,
    pub compact_inc: u32,
    pub real_turn: bool,
    pub clear_occupancy: bool,
}

impl TelemetryDelta {
    pub fn is_empty(&self) -> bool {
        self.model.is_none()
            && self.effort.is_none()
            && self.occupancy_tokens.is_none()
            && self.context_window.is_none()
            && self.billable.is_none()
            && self.replaced_bill.is_none()
            && self.reported_cost_usd.is_none()
            && !self.cost_unreported
            && self.turn_inc == 0
            && self.compact_inc == 0
            && !self.real_turn
            && !self.clear_occupancy
    }
}

// A bootstrap can miss the beginning of the transcript. Only incremental
// reads keep this accumulator. A replay rebuilds it for the new file or binding.
#[derive(Clone, Debug)]
struct IndexedPrefix {
    usd: f64,
    prices: Arc<PriceTable>,
}

#[derive(Clone, Debug, Default)]
pub struct TelemetryAccumulator {
    model: Option<String>,
    effort: Option<String>,
    occupancy_tokens: Option<i64>,
    context_window: Option<u64>,
    usage: HashMap<(String, i64), BillableTokens>,
    reported_usd: Option<f64>,
    indexed_prefix: Option<IndexedPrefix>,
    cost_unreported: bool,
    turns: u32,
    compacts: u32,
}

impl TelemetryAccumulator {
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn apply(&mut self, delta: TelemetryDelta) {
        if delta.is_empty() {
            return;
        }
        if delta.clear_occupancy {
            self.occupancy_tokens = None;
        }
        let model_changed = delta
            .model
            .as_ref()
            .is_some_and(|model| self.model.as_ref() != Some(model));
        if let Some(model) = delta.model.clone() {
            self.model = Some(model);
        }
        if model_changed {
            self.context_window = None;
        }
        if delta.real_turn {
            self.effort = delta.effort.clone();
        } else if let Some(effort) = delta.effort.clone() {
            self.effort = Some(effort);
        }
        if let Some(tokens) = delta.occupancy_tokens {
            self.occupancy_tokens = Some(tokens);
            if delta.context_window.is_some() {
                self.context_window = delta.context_window;
            }
        } else if let Some(window) = delta.context_window {
            self.context_window = Some(window);
        }
        if let Some(usd) = delta.reported_cost_usd {
            *self.reported_usd.get_or_insert(0.0) += usd;
        }
        self.cost_unreported |= delta.cost_unreported;
        self.turns = self.turns.saturating_add(delta.turn_inc);
        self.compacts = self.compacts.saturating_add(delta.compact_inc);
        if let Some(previous) = delta.replaced_bill {
            self.adjust_usage(previous, i64::saturating_sub);
        }
        if let Some(bill) = delta.billable {
            self.adjust_usage(bill, i64::saturating_add);
        }
    }

    fn adjust_usage(&mut self, bill: BillableTokens, adjust: fn(i64, i64) -> i64) {
        if bill.mass() <= 0 {
            return;
        }
        let tier = bill.input_tier();
        let model = bill.model.or_else(|| self.model.clone()).unwrap_or_default();
        let total = self.usage.entry((model, tier)).or_default();
        total.input = adjust(total.input, bill.input);
        total.output = adjust(total.output, bill.output);
        total.cache_read = adjust(total.cache_read, bill.cache_read);
        total.cache_write_5m = adjust(total.cache_write_5m, bill.cache_write_5m);
        total.cache_write_1h = adjust(total.cache_write_1h, bill.cache_write_1h);
    }

    // Reuse stored counts when a manual edit changes the price of earlier calls.
    fn cost(&self, load: impl FnOnce() -> Arc<PriceTable>) -> Option<TelemetryCost> {
        let mut usd = self.reported_usd;
        let mut partial = self.cost_unreported;
        if !self.usage.is_empty() || self.indexed_prefix.is_some() {
            let prices = load();
            // The cache replaces the table on a price edit. Never mix its new
            // rates with a difference calculated from the old ones.
            if let Some(prefix) = &self.indexed_prefix {
                if Arc::ptr_eq(&prefix.prices, &prices) {
                    usd.get_or_insert(prefix.usd);
                }
            }
            for ((model, tier), bill) in &self.usage {
                if bill.mass() <= 0 {
                    continue;
                }
                let Some(price) = prices.price_for_input(model, *tier) else {
                    partial = true;
                    continue;
                };
                *usd.get_or_insert(0.0) += cost_for_turn(
                    Some(&price),
                    bill.input,
                    bill.output,
                    bill.cache_read,
                    bill.cache_write_5m,
                    bill.cache_write_1h,
                )
                .total();
            }
        }
        let source = if self.reported_usd.is_some() {
            COST_SOURCE_REPORTED
        } else {
            COST_SOURCE_COMPUTED
        };
        Some(TelemetryCost {
            usd: usd?,
            source: source.to_string(),
            partial,
        })
    }

    pub fn to_telemetry(&self) -> Option<AgentTelemetry> {
        if self.model.is_none()
            && self.occupancy_tokens.is_none()
            && self.usage.is_empty()
            && self.indexed_prefix.is_none()
            && self.reported_usd.is_none()
            && !self.cost_unreported
            && self.turns == 0
            && self.compacts == 0
        {
            return None;
        }
        Some(AgentTelemetry {
            model: self.model.as_ref().map(|name| TelemetryModel {
                name: display_model_name(name),
                effort: self.effort.clone(),
            }),
            context: self.occupancy_tokens.map(|tokens| TelemetryContext {
                pct: occupancy_pct(tokens, self.context_window, self.model.as_deref()),
                tokens: Some(tokens),
            }),
            cost: self.cost(price_table),
            turns: (self.turns > 0 || self.compacts > 0).then_some(TelemetryTurns {
                count: self.turns,
                compacts: self.compacts,
            }),
        })
    }
}

pub fn context_window_tokens(model: Option<&str>) -> Option<u64> {
    let raw = model?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.starts_with("claude-") && raw.ends_with("[1m]") {
        return Some(1_000_000);
    }
    let id = price::normalize(raw);
    CONTEXT_WINDOWS
        .iter()
        .find(|(family, _)| *family == id.family || *family == raw)
        .map(|(_, window)| *window)
}

/// A `declared` window (from the record or claude-codex's table) is taken as
/// is, and going past it reads as full. Only a row of ours may be promoted, and
/// only for a Claude model.
fn occupancy_pct(tokens: i64, declared: Option<u64>, model: Option<&str>) -> Option<u32> {
    let mut window = declared.or_else(|| context_window_tokens(model))?;
    if window == 0 || tokens < 0 {
        return None;
    }
    let gpt = model.is_some_and(|name| name.trim().starts_with("gpt-"));
    if declared.is_none() && !gpt && tokens as u64 > window && window == 200_000 {
        window = 1_000_000;
    }
    if tokens as u64 > window {
        return declared.map(|_| 100);
    }
    Some(((tokens as f64) * 100.0 / window as f64).round() as u32)
}

/// `contextTokens` of each claude-codex backend, keyed by the model ids that
/// backend serves. The smallest wins when two backends list the same id.
pub fn claude_codex_windows(text: &str) -> HashMap<String, u64> {
    let mut windows = HashMap::new();
    let mut unstated = HashSet::new();
    let Ok(root) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return windows;
    };
    let Some(backends) = root.get("backends").and_then(Value::as_object) else {
        return windows;
    };
    for backend in backends.values() {
        let limit = backend.get("contextTokens").and_then(Value::as_u64).filter(|n| *n > 0);
        let listed = backend.get("availableModels").and_then(Value::as_array);
        let aliased = backend.get("aliases").and_then(Value::as_object);
        let ids: HashSet<&str> = listed
            .into_iter()
            .flatten()
            .chain(aliased.into_iter().flat_map(|map| map.values()))
            .chain(backend.get("defaultModel"))
            .filter_map(Value::as_str)
            .map(bare_model_id)
            .filter(|id| !id.is_empty())
            .collect();
        for id in ids {
            match limit {
                Some(limit) => keep_smallest(&mut windows, id, limit),
                None => {
                    unstated.insert(id.to_string());
                }
            }
        }
    }
    // A reply may name an open model without the provider path the table lists it
    // under. The bare name borrows the limit unless a backend serves it itself.
    let mut bare = HashMap::new();
    for (id, limit) in &windows {
        if let Some((_, name)) = id.rsplit_once('/') {
            if !windows.contains_key(name) && !unstated.contains(name) {
                keep_smallest(&mut bare, name, *limit);
            }
        }
    }
    windows.extend(bare);
    windows
}

fn keep_smallest(windows: &mut HashMap<String, u64>, id: &str, limit: u64) {
    let window = windows.entry(id.to_string()).or_insert(limit);
    *window = (*window).min(limit);
}

/// Drop the `[1m]` qualifier and the `anthropic/gateway/<family>/` spelling the
/// model picker gives a slashed id.
fn bare_model_id(raw: &str) -> &str {
    let id = raw.trim();
    let id = id.strip_suffix("[1m]").unwrap_or(id);
    id.strip_prefix("anthropic/gateway/")
        .and_then(|rest| rest.split_once('/'))
        .map_or(id, |(_, id)| id)
}

pub fn claude_codex_window(windows: &HashMap<String, u64>, model: &str) -> Option<u64> {
    windows.get(bare_model_id(model)).copied()
}

pub fn load_claude_codex_windows() -> HashMap<String, u64> {
    // Tests hand their own table to the adapter and never read the user's.
    if cfg!(test) {
        return HashMap::new();
    }
    crate::commands::claude_codex_models::models_json_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|text| claude_codex_windows(&text))
        .unwrap_or_default()
}

fn display_model_name(raw: &str) -> String {
    let id = price::normalize(raw);
    if id.family == id.raw {
        raw.trim().to_string()
    } else if let Some(variant) = &id.variant {
        format!("{}-{}", id.family, variant)
    } else {
        id.family
    }
}

// A bootstrap may see only the tail. Use the indexed session total only if
// the index and the live reader reached the same complete file revision.
fn indexed_cost(
    conn: &rusqlite::Connection, kind: &str, id: &str, path: &str, end: u64, stamp: i64,
) -> Option<f64> {
    conn.prepare_cached(
        "SELECT s.cost_usd FROM source_file f JOIN session s USING(kind,session_id)
         WHERE f.path=?1 AND f.kind=?2 AND f.session_id=?3 AND f.size_bytes=?4
           AND f.parsed_bytes=?4 AND f.mtime_ns=?5 AND f.parse_error IS NULL
           AND s.turn_count>0 AND (f.kind='grok' OR
               (SELECT CAST(value AS INTEGER) FROM index_state WHERE key='price_repair_cursor')=-1)",
    ).ok()?.query_row(rusqlite::params![path, kind, id, end, stamp], |r| r.get(0)).ok()
}

static INDEX_CHANGED: AtomicBool = AtomicBool::new(false);

pub(super) fn refresh_indexed_costs(
    prior: &HashMap<String, super::SessionSnapshot>,
    next: &mut HashMap<String, super::SessionSnapshot>,
    reused: &mut Vec<String>,
) {
    if cfg!(test) { return; }
    let changed = INDEX_CHANGED.swap(false, Ordering::AcqRel);
    if !changed && next.is_empty() { return; }

    // Share one lazy reader per refresh, outside the livebrief state lock.
    let mut reader = None;
    refresh_indexed_costs_with(prior, next, reused, changed, |s| {
        let binding = &s.brief.binding;
        let path = &s.cursor.path;
        let meta = path.metadata().ok()?;
        if meta.len() != s.cursor.committed_offset { return None; }
        let conn = reader.get_or_insert_with(|| {
            crate::ailog::db_path().and_then(|path| crate::ailog::db::reader(&path)).ok()
        }).as_ref()?;
        indexed_cost(conn, &binding.agent_kind, &binding.agent_session_id,
            path.to_str()?, meta.len(), crate::ailog::index::mtime_nanos(&meta))
    });
}

fn refresh_indexed_costs_with(
    prior: &HashMap<String, super::SessionSnapshot>,
    next: &mut HashMap<String, super::SessionSnapshot>,
    reused: &mut Vec<String>,
    changed: bool,
    mut lookup: impl FnMut(&super::SessionSnapshot) -> Option<f64>,
) {
    enum Correction {
        Reported(f64),
        Computed(Option<f64>, Arc<PriceTable>),
    }
    let mut correction = |s: &super::SessionSnapshot| {
        let brief = &s.brief;
        if brief.telemetry_health != "live" || s.cursor.committed_offset == 0 {
            return None;
        }
        let current = brief.telemetry.as_ref().and_then(|t| t.cost.as_ref());
        // Missing prices or reports alone do not establish a zero bill.
        let differs = |usd: f64| current.map_or(usd > 0.0, |cost| (usd - cost.usd).abs() >= 1e-12);
        if brief.binding.agent_kind == crate::ailog::KIND_GROK {
            if !s.adapter.history_omitted() { return None; }
            let usd = lookup(s)?;
            return differs(usd).then_some(Correction::Reported(usd));
        }
        if current.is_some_and(|cost| cost.source == COST_SOURCE_REPORTED) {
            return None;
        }
        let prices = price_table();
        let total = lookup(s);
        let prefix = s.reducer.telemetry.indexed_prefix.as_ref();
        if prefix.is_none_or(|p| Arc::ptr_eq(&p.prices, &prices)) && !differs(total?) {
            return None;
        }
        // A price change also invalidates a previous match when the index
        // has not yet caught up to the live file.
        Some(Correction::Computed(total, prices))
    };
    let apply = |s: &mut super::SessionSnapshot, update| {
        let acc = &mut s.reducer.telemetry;
        acc.indexed_prefix = None;
        match update {
            // The matched total already includes the tail. Only later reports add to it.
            Correction::Reported(usd) => acc.reported_usd = Some(usd),
            Correction::Computed(Some(total), prices) => {
                let tail = acc.cost(|| prices.clone());
                let usd = total - tail.as_ref().map_or(0.0, |cost| cost.usd);
                if usd.abs() >= 1e-12 {
                    acc.indexed_prefix = Some(IndexedPrefix { usd, prices });
                }
            }
            Correction::Computed(None, _) => {}
        }
        s.brief.telemetry = acc.to_telemetry();
    };
    for (id, snapshot) in next.iter_mut() {
        // Appends already include the saved prefix. A replay must match again.
        if !changed && prior.get(id).is_some_and(|old| {
            super::can_advance_prior(old, &snapshot.cursor.path, &snapshot.brief.binding)
                && old.cursor.committed_offset < snapshot.cursor.committed_offset
                && (old.reducer.telemetry.indexed_prefix.is_none()
                    || snapshot.reducer.telemetry.indexed_prefix.is_some())
        }) {
            continue;
        }
        if let Some(update) = correction(snapshot) {
            apply(snapshot, update);
        }
    }
    if changed {
        // An import or price edit can change a total even with no new messages.
        reused.retain(|id| {
            let Some(old) = prior.get(id) else { return true; };
            let Some(update) = correction(old) else { return true; };
            let mut snapshot = old.clone();
            apply(&mut snapshot, update);
            snapshot.brief.last_successful_read_at = Some(super::unix_ms());
            next.insert(id.clone(), snapshot);
            false
        });
    }
}

static PRICES: Mutex<Option<Arc<PriceTable>>> = Mutex::new(None);

impl AgentTelemetry {
    pub(crate) fn indexed_costs_changed() {
        INDEX_CHANGED.store(true, Ordering::Release);
    }

    pub(crate) fn invalidate_prices() {
        *PRICES.lock().unwrap_or_else(|err| err.into_inner()) = None;
        Self::indexed_costs_changed();
    }
}

fn price_table() -> Arc<PriceTable> {
    let mut cached = PRICES.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(prices) = cached.as_ref() {
        return prices.clone();
    }
    let loaded = if cfg!(test) {
        Ok(PriceTable::from_defaults())
    } else {
        crate::ailog::db_path()
            .and_then(|path| crate::ailog::db::reader(&path))
            .and_then(|conn| PriceTable::load(&conn))
    };
    let Ok(prices) = loaded else {
        // A transient read failure must not pin defaults over a user override.
        return Arc::new(PriceTable::from_defaults());
    };
    let prices = Arc::new(prices);
    *cached = Some(prices.clone());
    prices
}

pub fn extract_claude(
    value: &Value,
    billed_by_key: &mut HashMap<String, BillableTokens>,
) -> Option<TelemetryDelta> {
    if value
        .get("isSidechain")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }
    let kind = value.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "system"
        && value.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
    {
        return Some(TelemetryDelta {
            compact_inc: 1,
            clear_occupancy: true,
            ..TelemetryDelta::default()
        });
    }
    if kind != "assistant" {
        return None;
    }
    let message = value.get("message").unwrap_or(value);
    let model = message
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    if model.as_deref() == Some(SYNTHETIC_MODEL) {
        return None;
    }
    let usage = message.get("usage")?;
    if usage.is_null() || !usage.is_object() {
        return None;
    }
    let effort = value
        .get("effort")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .map(str::to_string);
    let input = json_i64(usage, "input_tokens");
    let output = json_i64(usage, "output_tokens");
    let cache_read = json_i64(usage, "cache_read_input_tokens");
    let (write_5m, write_1h) = cache_creation_split(usage);
    let occupancy = input
        .saturating_add(cache_read)
        .saturating_add(write_5m)
        .saturating_add(write_1h);
    let billed = BillableTokens {
        input,
        output,
        cache_read,
        cache_write_5m: write_5m,
        cache_write_1h: write_1h,
        model: model.clone(),
    };
    let turn_key = value
        .get("requestId")
        .and_then(Value::as_str)
        .or_else(|| message.get("id").and_then(Value::as_str))
        .or_else(|| value.get("uuid").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let (turn_inc, billable, replaced_bill) = if turn_key.is_empty() {
        (1, Some(billed), None)
    } else if let Some(previous) = billed_by_key.get(&turn_key) {
        if (billed.output, billed.mass()) > (previous.output, previous.mass()) {
            // A streamed correction can cross a pricing threshold for the entire call.
            let replaced = billed_by_key.insert(turn_key, billed.clone());
            (0, Some(billed), replaced)
        } else {
            (0, None, None)
        }
    } else {
        billed_by_key.insert(turn_key, billed.clone());
        (1, Some(billed), None)
    };
    Some(TelemetryDelta {
        model,
        effort,
        occupancy_tokens: Some(occupancy),
        billable,
        replaced_bill,
        turn_inc,
        real_turn: true,
        ..TelemetryDelta::default()
    })
}

/// Codex rollout telemetry. Occupancy is the current turn (`last_token_usage`).
/// Use the same per-call counters as the index. Totals detect repeated notifications.
pub fn extract_codex(
    value: &Value,
    current_model: &mut Option<String>,
    current_effort: &mut Option<String>,
    last_total: &mut Option<CodexTotals>,
) -> Option<TelemetryDelta> {
    let payload = value.get("payload").unwrap_or(value);
    let outer = value.get("type").and_then(Value::as_str).unwrap_or_default();
    let inner = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match (outer, inner) {
        ("turn_context", _) => {
            if let Some(model) = payload.get("model").and_then(Value::as_str) {
                if !model.trim().is_empty() {
                    *current_model = Some(model.to_string());
                }
            }
            if let Some(effort) = payload
                .get("effort")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|effort| !effort.is_empty())
            {
                *current_effort = Some(effort.to_string());
            } else {
                *current_effort = None;
            }
            None
        }
        ("event_msg", "thread_settings_applied") => {
            let settings = payload
                .get("thread_settings")
                .cloned()
                .unwrap_or(Value::Null);
            if current_model.is_none() {
                *current_model = settings
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty())
                    .map(str::to_string);
            }
            if current_effort.is_none() {
                *current_effort = settings
                    .get("reasoning_effort")
                    .and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty())
                    .map(str::to_string);
            }
            None
        }
        ("event_msg", "context_compacted") | ("compacted", _) => Some(TelemetryDelta {
            compact_inc: 1,
            clear_occupancy: true,
            ..TelemetryDelta::default()
        }),
        ("event_msg", "token_count") => {
            let info = payload.get("info")?;
            let last = info.get("last_token_usage")?;
            if last.is_null() || !last.is_object() {
                return None;
            }
            let total_value = info.get("total_token_usage").unwrap_or(&Value::Null);
            let last_input = json_i64(last, "input_tokens").max(0);
            let last_cached = json_i64(last, "cached_input_tokens").clamp(0, last_input);
            let last_write =
                json_i64(last, "cache_write_input_tokens").clamp(0, last_input - last_cached);
            let last_output = json_i64(last, "output_tokens");
            let occupancy = last
                .get("total_tokens")
                .and_then(Value::as_i64)
                .unwrap_or_else(|| last_input.saturating_add(last_output));
            let totals = CodexTotals {
                input: json_i64(total_value, "input_tokens"),
                cached: json_i64(total_value, "cached_input_tokens"),
                cache_write: json_i64(total_value, "cache_write_input_tokens"),
                output: json_i64(total_value, "output_tokens"),
                total: json_i64(total_value, "total_tokens"),
                occupancy,
            };
            if last_total.as_ref() == Some(&totals) {
                return None;
            }
            let window = info
                .get("model_context_window")
                .and_then(Value::as_u64)
                .or_else(|| {
                    info.get("model_context_window")
                        .and_then(Value::as_i64)
                        .and_then(|n| u64::try_from(n).ok())
                });
            let (billable, turn_inc) = match last_total.as_ref() {
                Some(prev) if prev.same_usage(&totals) => (None, 0),
                _ => (
                    Some(BillableTokens {
                        input: last_input - last_cached - last_write,
                        output: last_output,
                        cache_read: last_cached,
                        cache_write_5m: last_write,
                        cache_write_1h: 0,
                        model: current_model.clone(),
                    }),
                    1,
                ),
            };
            *last_total = Some(totals);
            Some(TelemetryDelta {
                model: current_model.clone(),
                effort: current_effort.clone(),
                occupancy_tokens: Some(occupancy),
                context_window: window,
                billable,
                turn_inc,
                real_turn: true,
                ..TelemetryDelta::default()
            })
        }
        _ => None,
    }
}

/// Grok `updates.jsonl` telemetry, from the fields `ailog::parse_grok` reads.
/// No record states the context window, and a turn's `inputTokens` is the full
/// prompt summed over its model calls, so occupancy is known only for a turn
/// with a single call.
pub fn extract_grok(value: &Value, current_model: &mut Option<String>) -> Option<TelemetryDelta> {
    let update = value.pointer("/params/update")?;
    let named = update
        .pointer("/_meta/modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let changed = named.is_some_and(|name| current_model.as_deref() != Some(name));
    if changed {
        *current_model = named.map(str::to_string);
    }
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("turn_completed") {
        return changed.then(|| TelemetryDelta {
            model: current_model.clone(),
            ..TelemetryDelta::default()
        });
    }
    let Some(usage) = update.get("usage").filter(|usage| usage.is_object()) else {
        // An interrupted turn: the previous turn's figure is no longer current.
        return Some(TelemetryDelta {
            model: current_model.clone(),
            clear_occupancy: true,
            ..TelemetryDelta::default()
        });
    };
    // Subagents add their own keys, so several keys do not name the session's model.
    let model = current_model.clone().or_else(|| {
        usage
            .get("modelUsage")
            .and_then(Value::as_object)
            .filter(|map| map.len() == 1)
            .and_then(|map| map.keys().next().cloned())
    });
    let occupancy = (usage.get("modelCalls").and_then(Value::as_i64) == Some(1))
        .then(|| usage.get("inputTokens").and_then(Value::as_i64))
        .flatten();
    let cost = parse_grok::reported_cost_usd(usage);
    Some(TelemetryDelta {
        model,
        occupancy_tokens: occupancy,
        clear_occupancy: occupancy.is_none(),
        reported_cost_usd: cost,
        cost_unreported: cost.is_none(),
        turn_inc: 1,
        real_turn: true,
        ..TelemetryDelta::default()
    })
}

fn cache_creation_split(usage: &Value) -> (i64, i64) {
    if let Some(detail) = usage.get("cache_creation") {
        let five = json_i64(detail, "ephemeral_5m_input_tokens");
        let hour = json_i64(detail, "ephemeral_1h_input_tokens");
        if five > 0 || hour > 0 {
            return (five, hour);
        }
    }
    (json_i64(usage, "cache_creation_input_tokens"), 0)
}

fn json_i64(value: &Value, key: &str) -> i64 {
    value.get(key).and_then(Value::as_i64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn claude_usage(input: i64, output: i64, cache_read: i64, cache_write: i64) -> Value {
        json!({
            "input_tokens": input,
            "output_tokens": output,
            "cache_read_input_tokens": cache_read,
            "cache_creation_input_tokens": cache_write
        })
    }

    #[test]
    fn claude_later_usage_on_same_message_replaces_zero_first_billable() {
        let mut billed = HashMap::new();
        let first = extract_claude(
            &json!({
                "type": "assistant",
                "uuid": "u1",
                "message": {
                    "id": "resp_0664",
                    "model": "claude-sonnet-4-6",
                    "usage": claude_usage(0, 0, 0, 0)
                }
            }),
            &mut billed,
        )
        .unwrap();
        assert_eq!(first.turn_inc, 1);
        assert_eq!(first.occupancy_tokens, Some(0));

        let second = extract_claude(
            &json!({
                "type": "assistant",
                "uuid": "u2",
                "message": {
                    "id": "resp_0664",
                    "model": "claude-sonnet-4-6",
                    "usage": claude_usage(46_708, 755, 0, 0)
                }
            }),
            &mut billed,
        )
        .unwrap();
        assert_eq!(second.turn_inc, 0);
        assert_eq!(second.occupancy_tokens, Some(46_708));
        let increment = second.billable.as_ref().unwrap();
        assert_eq!(increment.input, 46_708);
        assert_eq!(increment.output, 755);

        let mut acc = TelemetryAccumulator::default();
        acc.apply(first);
        acc.apply(second);
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.turns.as_ref().unwrap().count, 1);
        assert!(telemetry.cost.as_ref().unwrap().usd > 0.0);
    }

    #[test]
    fn claude_synthetic_records_are_ignored() {
        let mut billed = HashMap::new();
        assert!(extract_claude(
            &json!({
                "type": "assistant",
                "message": {
                    "id": "end",
                    "model": "<synthetic>",
                    "usage": claude_usage(0, 0, 0, 0)
                }
            }),
            &mut billed,
        )
        .is_none());
    }

    #[test]
    fn claude_compact_clears_occupancy() {
        let mut billed = HashMap::new();
        let mut acc = TelemetryAccumulator::default();
        acc.apply(
            extract_claude(
                &json!({
                    "type": "assistant",
                    "requestId": "req_1",
                    "effort": "high",
                    "message": {
                        "id": "m1",
                        "model": "claude-sonnet-4-6",
                        "usage": claude_usage(68_000, 10, 0, 0)
                    }
                }),
                &mut billed,
            )
            .unwrap(),
        );
        assert_eq!(acc.to_telemetry().unwrap().context.as_ref().unwrap().pct, Some(7));
        acc.apply(
            extract_claude(
                &json!({"type": "system", "subtype": "compact_boundary"}),
                &mut billed,
            )
            .unwrap(),
        );
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.turns.as_ref().unwrap().compacts, 1);
        assert!(telemetry.context.is_none());
        assert_eq!(telemetry.model.as_ref().unwrap().effort.as_deref(), Some("high"));
    }

    #[test]
    fn claude_sidechain_is_ignored() {
        let mut billed = HashMap::new();
        assert!(extract_claude(
            &json!({
                "type": "assistant",
                "isSidechain": true,
                "requestId": "req",
                "message": {
                    "model": "claude-sonnet-4-6",
                    "usage": claude_usage(10, 10, 0, 0)
                }
            }),
            &mut billed,
        )
        .is_none());
    }

    #[test]
    fn unknown_model_omits_cost_and_pct() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("totally-unknown-model-x".to_string()),
            occupancy_tokens: Some(12_000),
            billable: Some(BillableTokens {
                input: 1000,
                output: 2000,
                ..BillableTokens::default()
            }),
            turn_inc: 1,
            real_turn: true,
            ..TelemetryDelta::default()
        });
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.model.as_ref().unwrap().name, "totally-unknown-model-x");
        assert_eq!(telemetry.context.as_ref().unwrap().tokens, Some(12_000));
        assert_eq!(telemetry.context.as_ref().unwrap().pct, None);
        assert!(telemetry.cost.is_none());
    }

    #[test]
    fn mixed_priced_and_unpriced_sets_partial_cost() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            billable: Some(BillableTokens {
                input: 1_000_000,
                output: 0,
                model: Some("claude-sonnet-4-6".to_string()),
                ..BillableTokens::default()
            }),
            turn_inc: 1,
            real_turn: true,
            ..TelemetryDelta::default()
        });
        acc.apply(TelemetryDelta {
            model: Some("mystery-model".to_string()),
            billable: Some(BillableTokens {
                input: 1_000,
                output: 1_000,
                model: Some("mystery-model".to_string()),
                ..BillableTokens::default()
            }),
            turn_inc: 1,
            real_turn: true,
            ..TelemetryDelta::default()
        });
        let cost = acc.to_telemetry().unwrap().cost.unwrap();
        assert!((cost.usd - 3.0).abs() < 1e-9);
        assert!(cost.partial);
        assert_eq!(cost.source, "computed");
    }

    #[test]
    fn occupancy_above_1m_omits_pct() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            occupancy_tokens: Some(1_200_000),
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        let context = acc.to_telemetry().unwrap().context.unwrap();
        assert_eq!(context.tokens, Some(1_200_000));
        assert_eq!(context.pct, None);
    }

    #[test]
    fn opus_family_promotes_200k_to_1m_for_real_occupancy() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("opus-5".to_string()),
            occupancy_tokens: Some(349_426),
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        let context = acc.to_telemetry().unwrap().context.unwrap();
        assert_eq!(context.tokens, Some(349_426));
        assert_eq!(context.pct, Some(35));
    }

    #[test]
    fn gpt_family_fallback_window_is_200k() {
        assert_eq!(context_window_tokens(Some("gpt-5.5")), Some(200_000));
        assert_eq!(context_window_tokens(Some("gpt-5.6")), Some(200_000));
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("gpt-5.5".to_string()),
            occupancy_tokens: Some(40_000),
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        assert_eq!(acc.to_telemetry().unwrap().context.unwrap().pct, Some(20));
    }

    fn pct_of(model: &str, tokens: i64) -> Option<u32> {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some(model.to_string()),
            occupancy_tokens: Some(tokens),
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        acc.to_telemetry().unwrap().context.unwrap().pct
    }

    #[test]
    fn newer_families_have_a_window_and_unlisted_ones_do_not() {
        for model in [
            "claude-fable-5-2",
            "claude-mythos-5-1",
            "claude-opus-5-6",
            "claude-opus-5-5",
            "claude-opus-4-8",
            "claude-sonnet-5-6",
            "claude-sonnet-5-5",
            "claude-haiku-5-5",
        ] {
            assert_eq!(pct_of(model, 100_000), Some(10), "{model}");
        }
        for model in [
            "claude-opus-4-5",
            "claude-haiku-4-5",
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-6.1-sol",
            "gpt-6.2-sol",
            "gpt-6.3-astra",
        ] {
            assert_eq!(pct_of(model, 100_000), Some(50), "{model}");
        }
        for model in ["claude-opus-7", "glm-5.3", "qwen3.8-max"] {
            assert_eq!(pct_of(model, 100_000), None, "{model}");
        }
        assert_eq!(pct_of("claude-opus-5-5[1m]", 100_000), Some(10));
        assert_eq!(pct_of("claude-sonnet-5-5[1m]", 100_000), Some(10));
        assert_eq!(pct_of("gpt-5.6[1m]", 100_000), Some(50));
        assert_eq!(pct_of("glm-5.3[1m]", 100_000), None);
    }

    #[test]
    fn only_a_claude_row_is_promoted_past_200k() {
        assert_eq!(pct_of("claude-opus-4-6", 300_000), Some(30));
        assert_eq!(pct_of("gpt-6.3-astra", 300_000), None);
    }

    #[test]
    fn a_declared_window_is_not_promoted() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("claude-opus-5".to_string()),
            occupancy_tokens: Some(250_000),
            context_window: Some(200_000),
            ..TelemetryDelta::default()
        });
        assert_eq!(acc.to_telemetry().unwrap().context.unwrap().pct, Some(100));
    }

    #[test]
    fn claude_codex_table_keys_limits_by_served_model() {
        let windows = claude_codex_windows(
            "\u{feff}{\"backends\":{\
             \"gpt\":{\"contextTokens\":250000,\"availableModels\":[\"gpt-6.3-astra\"],\
                      \"aliases\":{\"opus\":\"glm-5.3\"},\"defaultModel\":\"gpt-6-sol\"},\
             \"fcc\":{\"contextTokens\":128000,\
                      \"availableModels\":[\"open_router/qwen/qwen3.8-max\",\"glm-5.3\",\
                                           \"open_router/anthropic/claude-opus-5-5\"]},\
             \"claude\":{\"availableModels\":[\"claude-opus-5-5\"]}}}",
        );
        let limit = |model| claude_codex_window(&windows, model);
        assert_eq!(limit("gpt-6.3-astra"), Some(250_000));
        assert_eq!(limit("gpt-6.3-astra[1m]"), Some(250_000));
        assert_eq!(limit("gpt-6-sol"), Some(250_000));
        assert_eq!(limit("glm-5.3"), Some(128_000));
        assert_eq!(
            limit("anthropic/gateway/fcc/open_router/qwen/qwen3.8-max"),
            Some(128_000)
        );
        assert_eq!(limit("qwen3.8-max"), Some(128_000));
        // The claude backend serves this name itself and states no limit.
        assert_eq!(limit("claude-opus-5-5"), None);
        assert!(claude_codex_windows("not json").is_empty());
    }

    fn grok_update(update: Value) -> Value {
        json!({"method": "session/update", "params": {"sessionId": "g", "update": update}})
    }

    fn grok_turn(calls: i64, input: i64, ticks: Option<i64>) -> Value {
        let mut usage = json!({
            "inputTokens": input,
            "outputTokens": 100,
            "modelCalls": calls,
            "modelUsage": {"grok-4.6-build": {"inputTokens": input}}
        });
        if let Some(ticks) = ticks {
            usage["costUsdTicks"] = json!(ticks);
        }
        grok_update(json!({"sessionUpdate": "turn_completed", "usage": usage}))
    }

    #[test]
    fn grok_reports_model_cost_and_single_call_occupancy() {
        let mut model = None;
        let mut acc = TelemetryAccumulator::default();
        acc.apply(extract_grok(&grok_turn(1, 40_000, Some(1_234_500_000)), &mut model).unwrap());
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.model.as_ref().unwrap().name, "grok-4.6-build");
        let context = telemetry.context.as_ref().unwrap();
        assert_eq!((context.tokens, context.pct), (Some(40_000), Some(8)));
        let cost = telemetry.cost.as_ref().unwrap();
        assert!((cost.usd - 0.12345).abs() < 1e-9);
        assert_eq!((cost.source.as_str(), cost.partial), ("reported", false));

        // Three calls sum three prompts, so the earlier figure is dropped, not kept.
        acc.apply(extract_grok(&grok_turn(3, 150_000, None), &mut model).unwrap());
        let telemetry = acc.to_telemetry().unwrap();
        assert!(telemetry.context.is_none());
        assert!(telemetry.cost.as_ref().unwrap().partial);
        assert_eq!(telemetry.turns.as_ref().unwrap().count, 2);
    }

    #[test]
    fn grok_turn_without_usage_drops_the_earlier_occupancy() {
        let mut model = None;
        let mut acc = TelemetryAccumulator::default();
        acc.apply(extract_grok(&grok_turn(1, 40_000, None), &mut model).unwrap());
        let ended = grok_update(json!({"sessionUpdate": "turn_completed"}));
        acc.apply(extract_grok(&ended, &mut model).unwrap());
        let telemetry = acc.to_telemetry().unwrap();
        assert!(telemetry.context.is_none());
        assert_eq!(telemetry.turns.as_ref().unwrap().count, 1);
    }

    #[test]
    fn grok_takes_the_model_an_update_names() {
        let mut model = None;
        let chunk = |name: &str| {
            grok_update(json!({"sessionUpdate": "agent_message_chunk", "_meta": {"modelId": name}}))
        };
        let first = extract_grok(&chunk("grok-4.6"), &mut model).unwrap();
        assert_eq!(first.model.as_deref(), Some("grok-4.6"));
        assert_eq!(first.turn_inc, 0);
        assert!(extract_grok(&chunk("grok-4.6"), &mut model).is_none());
        let turn = extract_grok(&grok_turn(1, 10, None), &mut model).unwrap();
        assert_eq!(turn.model.as_deref(), Some("grok-4.6"));
        let switched = extract_grok(&chunk("grok-4.7"), &mut model).unwrap();
        assert_eq!(switched.model.as_deref(), Some("grok-4.7"));
    }

    #[test]
    fn record_window_does_not_stick_after_windowless_model_change() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("gpt-5.5".to_string()),
            occupancy_tokens: Some(227_666),
            context_window: Some(258_400),
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        assert_eq!(acc.to_telemetry().unwrap().context.unwrap().pct, Some(88));
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            occupancy_tokens: Some(68_000),
            context_window: None,
            real_turn: true,
            turn_inc: 1,
            ..TelemetryDelta::default()
        });
        let context = acc.to_telemetry().unwrap().context.unwrap();
        assert_eq!(context.tokens, Some(68_000));
        assert_eq!(context.pct, Some(7));
    }

    #[test]
    fn known_family_uses_its_own_window() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            occupancy_tokens: Some(68_000),
            billable: Some(BillableTokens {
                input: 1_000_000,
                output: 0,
                model: Some("claude-sonnet-4-6".to_string()),
                ..BillableTokens::default()
            }),
            turn_inc: 1,
            real_turn: true,
            ..TelemetryDelta::default()
        });
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.context.as_ref().unwrap().pct, Some(7));
        assert!((telemetry.cost.as_ref().unwrap().usd - 3.0).abs() < 1e-9);
        assert!(!telemetry.cost.as_ref().unwrap().partial);
    }

    #[test]
    fn latest_real_turn_without_effort_clears_previous_effort() {
        let mut acc = TelemetryAccumulator::default();
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            effort: Some("high".to_string()),
            real_turn: true,
            turn_inc: 1,
            occupancy_tokens: Some(10),
            ..TelemetryDelta::default()
        });
        acc.apply(TelemetryDelta {
            model: Some("claude-sonnet-4-6".to_string()),
            effort: None,
            real_turn: true,
            turn_inc: 1,
            occupancy_tokens: Some(20),
            ..TelemetryDelta::default()
        });
        assert!(acc.to_telemetry().unwrap().model.unwrap().effort.is_none());
    }

    fn token_count(
        ordinal: i64,
        timestamp: &str,
        total: i64,
        last_input: i64,
        last_cached: i64,
        last_output: i64,
        window: Option<i64>,
        total_input: i64,
        total_cached: i64,
        total_output: i64,
        last_total: Option<i64>,
    ) -> Value {
        json!({
            "timestamp": timestamp,
            "ordinal": ordinal,
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "model_context_window": window,
                    "total_token_usage": {
                        "input_tokens": total_input,
                        "cached_input_tokens": total_cached,
                        "cache_write_input_tokens": 0,
                        "output_tokens": total_output,
                        "total_tokens": total
                    },
                    "last_token_usage": {
                        "input_tokens": last_input,
                        "cached_input_tokens": last_cached,
                        "cache_write_input_tokens": 0,
                        "output_tokens": last_output,
                        "total_tokens": last_total.unwrap_or(last_input + last_output)
                    }
                }
            }
        })
    }

    #[test]
    fn indexed_total_requires_the_same_conversation_and_complete_record() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::ailog::schema::init(&conn).unwrap();
        crate::ailog::migrate::apply(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO session(kind,session_id,turn_count,cost_usd) VALUES ('codex','s',50,4.25);
             INSERT INTO source_file(path,kind,size_bytes,mtime_ns,parsed_bytes,parsed_lines,session_id,last_indexed)
             VALUES ('record','codex',80000000,12,80000000,50,'s',1);",
        ).unwrap();
        let cost = |id, end, stamp| indexed_cost(&conn, "codex", id, "record", end, stamp);
        assert_eq!(cost("s", 80_000_000, 12), Some(4.25));
        assert_eq!(cost("s", 80_000_001, 12), None);
        assert_eq!(cost("s", 80_000_000, 13), None);
        assert_eq!(cost("other", 80_000_000, 12), None);
        conn.execute("UPDATE index_state SET value='0' WHERE key='price_repair_cursor'", []).unwrap();
        assert_eq!(cost("s", 80_000_000, 12), None);
        conn.execute("UPDATE index_state SET value='-1' WHERE key='price_repair_cursor'", []).unwrap();
        conn.execute("UPDATE source_file SET parsed_bytes=40000000", []).unwrap();
        assert_eq!(cost("s", 80_000_000, 12), None);
    }

    fn claude_turn(id: &str) -> String {
        let value = json!({
            "type": "assistant", "requestId": id, "uuid": id,
            "message": {
                "id": id, "role": "assistant", "model": "claude-sonnet-4-6",
                "content": [{"type":"text", "text":id}],
                "usage": claude_usage(100_000, 0, 0, 0)
            }
        });
        format!("{value}\n")
    }

    fn displayed_usd(snapshot: &crate::livebrief::SessionSnapshot) -> f64 {
        snapshot.brief.telemetry.as_ref().unwrap().cost.as_ref().unwrap().usd
    }

    #[test]
    fn indexed_total_survives_a_windowed_transcript_append_and_reindex() {
        use crate::livebrief::{
            advance_transcript_with_history, bootstrap_transcript_windowed, dormancy_binding,
            TranscriptHistory,
        };
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("record.jsonl");
        let binding = dormancy_binding("claude", "session", "pty");
        let tail = claude_turn("second");
        std::fs::write(&path, claude_turn("first") + &tail).unwrap();
        let snapshot = bootstrap_transcript_windowed(
            &path, "claude", &binding, "epoch", tail.len() as u64 + 1,
        ).unwrap();
        let turn = displayed_usd(&snapshot);
        assert!((turn - 0.3).abs() < 1e-12);
        let mut prior = HashMap::from([("pty".to_owned(), snapshot)]);
        refresh_indexed_costs_with(&HashMap::new(), &mut prior, &mut vec![], false, |_| Some(2.0 * turn));
        assert!((displayed_usd(&prior["pty"]) - 2.0 * turn).abs() < 1e-12);

        std::fs::OpenOptions::new().append(true).open(&path).unwrap()
            .write_all(claude_turn("third").as_bytes()).unwrap();
        let advanced = advance_transcript_with_history(
            prior["pty"].clone(), &path.metadata().unwrap(), &binding, "epoch",
            &mut TranscriptHistory::default(),
        ).unwrap();
        let mut next = HashMap::from([("pty".to_owned(), advanced)]);
        refresh_indexed_costs_with(&prior, &mut next, &mut vec![], false, |_| panic!("unchanged index"));
        assert!((displayed_usd(&next["pty"]) - 3.0 * turn).abs() < 1e-12);

        // A fresh match replaces the old difference, even if the tail did not change.
        let mut updated = HashMap::new();
        let mut reused = vec!["pty".to_owned()];
        refresh_indexed_costs_with(&next, &mut updated, &mut reused, true, |_| Some(1.25));
        assert!(reused.is_empty());
        let refreshed = &updated["pty"];
        assert!((displayed_usd(refreshed) - 1.25).abs() < 1e-12);
        assert!((refreshed.reducer.telemetry.to_telemetry().unwrap().cost.unwrap().usd - 1.25).abs() < 1e-12);
    }

    #[tokio::test]
    async fn grok_windowed_total_keeps_reported_cost_on_append_and_reindex() {
        use crate::ailog::{index, KIND_GROK};
        use crate::livebrief::{
            advance_transcript_with_history, bootstrap_transcript_windowed, dormancy_binding,
            SessionSnapshot, TranscriptHistory,
        };
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path().join("logs");
        let path = root.join("g").join("updates.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let turn = |id: &str, ticks| {
            let mut value = grok_turn(1, 100, ticks);
            value["params"]["update"]["prompt_id"] = json!(id);
            value["params"]["_meta"] = json!({"eventId": id, "agentTimestampMs": 1_780_000_000_000_i64});
            value
        };
        let first = turn("first", Some(10_000_000_000));
        let tail = turn("second", Some(2_500_000_000));
        std::fs::write(&path, format!("{first}\n{tail}\n")).unwrap();
        let binding = dormancy_binding(KIND_GROK, "g", "pty");
        // Keep just the last record, with the previous newline at the window boundary.
        let reopen = |last: &Value| bootstrap_transcript_windowed(
            &path, KIND_GROK, &binding, "epoch", last.to_string().len() as u64 + 2,
        ).unwrap();
        let snapshot = reopen(&tail);
        assert_eq!(displayed_usd(&snapshot), 0.25);

        let mut options = index::IndexOptions::new(dir.path().join("ailog.db"));
        options.roots = vec![(KIND_GROK, root)];
        let import = || index::run_index(options.clone(), Arc::new(AtomicBool::new(false)), None);
        import().await.unwrap();
        let conn = crate::ailog::open_db(&options.db_path).unwrap();
        let lookup = |s: &SessionSnapshot| {
            let binding = &s.brief.binding;
            indexed_cost(&conn, &binding.agent_kind, &binding.agent_session_id,
                s.cursor.path.to_str().unwrap(), s.cursor.committed_offset,
                index::mtime_nanos(&s.cursor.path.metadata().unwrap()))
        };
        let mut prior = HashMap::from([("pty".to_owned(), snapshot)]);
        refresh_indexed_costs_with(&HashMap::new(), &mut prior, &mut vec![], false, lookup);
        assert_eq!(displayed_usd(&prior["pty"]), 1.25);
        conn.execute("UPDATE index_state SET value='0' WHERE key='price_repair_cursor'", []).unwrap();
        assert_eq!(lookup(&prior["pty"]), Some(1.25));

        let mut third = turn("third", None);
        third["params"]["update"]["usage"]["modelUsage"]["grok-4.6-build"]["costUsdTicks"] =
            json!(5_000_000_000_i64);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{third}").unwrap();
        drop(file);
        let advanced = advance_transcript_with_history(
            prior["pty"].clone(), &path.metadata().unwrap(), &binding, "epoch",
            &mut TranscriptHistory::default(),
        ).unwrap();
        assert_eq!(lookup(&advanced), None);
        let cost = advanced.brief.telemetry.as_ref().unwrap().cost.as_ref().unwrap();
        assert_eq!((cost.usd, cost.source.as_str(), cost.partial), (1.75, "reported", false));

        // The same import must also catch up a tab reopened before indexing finished.
        let reopened = reopen(&third);
        assert_eq!(displayed_usd(&reopened), 0.5);
        import().await.unwrap();
        assert_eq!(lookup(&advanced), Some(1.75));
        for snapshot in [advanced, reopened] {
            let prior = HashMap::from([("pty".to_owned(), snapshot)]);
            let mut updated = HashMap::new();
            let mut reused = vec!["pty".to_owned()];
            refresh_indexed_costs_with(&prior, &mut updated, &mut reused, true, lookup);
            let latest = updated.get("pty").unwrap_or(&prior["pty"]);
            assert_eq!(displayed_usd(latest), 1.75);
            assert_eq!(latest.brief.telemetry.as_ref().unwrap().cost.as_ref().unwrap().source, "reported");
        }
    }

    #[test]
    fn indexed_total_expires_on_replay_or_price_change_even_with_no_usage_in_the_tail() {
        use crate::livebrief::{bootstrap_transcript, bootstrap_transcript_seeded, dormancy_binding, TranscriptHistory};

        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("record.jsonl");
        let binding = dormancy_binding("claude", "session", "pty");
        let line = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n";
        std::fs::write(&path, line).unwrap();
        let snapshot = bootstrap_transcript(&path, "claude", &binding, "epoch").unwrap();
        let mut prior = HashMap::from([("pty".to_owned(), snapshot)]);
        refresh_indexed_costs_with(&HashMap::new(), &mut prior, &mut vec![], false, |_| Some(4.25));
        let old = &prior["pty"];
        assert_eq!(old.reducer.telemetry.to_telemetry().unwrap().cost.unwrap().usd, 4.25);
        let other = dir.path().join("other.jsonl");
        std::fs::write(&other, line).unwrap();
        let other_binding = dormancy_binding("claude", "other", "pty");
        for (file, conversation) in [(&other, &binding), (&path, &other_binding)] {
            let replay = bootstrap_transcript_seeded(
                file, "claude", conversation, "epoch", &mut TranscriptHistory::default(), 1024, Some(old),
            ).unwrap();
            assert!(replay.brief.telemetry.and_then(|t| t.cost).is_none());
        }

        // Simulate a replaced price table without mutating the process-wide cache.
        let acc = &mut prior.get_mut("pty").unwrap().reducer.telemetry;
        acc.indexed_prefix.as_mut().unwrap().prices = Arc::new(PriceTable::from_defaults());
        assert!(acc.cost(price_table).is_none());
        let mut next = HashMap::new();
        refresh_indexed_costs_with(&prior, &mut next, &mut vec!["pty".to_owned()], true, |_| None);
        assert!(next["pty"].brief.telemetry.as_ref().and_then(|t| t.cost.as_ref()).is_none());
        let mut matched = HashMap::new();
        refresh_indexed_costs_with(&next, &mut matched, &mut vec!["pty".to_owned()], true, |_| Some(5.0));
        assert_eq!(displayed_usd(&matched["pty"]), 5.0);
    }

    #[test]
    fn terra_matches_analysis_for_short_long_and_manually_priced_turns() {
        const TERRA: &str = "gpt-6.1-terra";
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::ailog::schema::init(&conn).unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute("INSERT INTO session (kind, session_id) VALUES ('codex', 'sample')", []).unwrap();
        for (seq, input, output) in [(1, 171_000, 80), (2, 171_001, 90)] {
            tx.execute(
                "INSERT INTO turn (kind, session_id, seq, ts, model, input_tokens, output_tokens,
                                   cache_read_tokens, cache_write_5m_tokens)
                 VALUES ('codex', 'sample', ?1, ?1, ?2, ?3, ?4, 100000, 1000)",
                rusqlite::params![seq, TERRA, input, output],
            ).unwrap();
        }
        let indexed = |prices: &PriceTable| {
            crate::ailog::index::recompute_session(&tx, "codex", "sample", prices).unwrap();
            tx.query_row("SELECT cost_usd FROM session", [], |r| r.get::<_, f64>(0)).unwrap()
        };

        let mut acc = TelemetryAccumulator::default();
        let mut model = Some(TERRA.to_owned());
        let mut effort = None;
        let mut totals = None;
        for (ordinal, input, output, total_input, total_output) in [
            (1, 272_000, 80, 272_000, 80),
            (2, 272_001, 90, 544_001, 170),
        ] {
            let mut event = token_count(
                ordinal, "t", total_input + total_output, input, 100_000, output, None,
                total_input, ordinal * 100_000, total_output, None,
            );
            event["payload"]["info"]["last_token_usage"]["cache_write_input_tokens"] = json!(1000);
            event["payload"]["info"]["total_token_usage"]["cache_write_input_tokens"] = json!(1000 * ordinal);
            acc.apply(extract_codex(&event, &mut model, &mut effort, &mut totals).unwrap());
        }
        let cost = acc.to_telemetry().unwrap().cost.unwrap();
        assert!(!cost.partial && cost.usd > 0.0);
        assert!((cost.usd - indexed(&PriceTable::load(&tx).unwrap())).abs() < 1e-9);

        tx.execute(
            "UPDATE price SET source='user', input_per_mtok=7 WHERE model=?1", [TERRA],
        ).unwrap();
        let prices = Arc::new(PriceTable::load(&tx).unwrap());
        let edited = acc.cost(|| prices.clone()).unwrap();
        assert!(edited.usd > cost.usd);
        assert!((edited.usd - indexed(&prices)).abs() < 1e-9);
    }

    #[test]
    fn streamed_claude_usage_keeps_the_final_input_tier_per_message() {
        let mut acc = TelemetryAccumulator::default();
        let mut billed = HashMap::new();
        for (id, input, output) in [("a", 90_000, 1), ("a", 90_001, 20), ("b", 90_000, 10)] {
            let event = json!({
                "type": "assistant",
                "message": {
                    "id": id,
                    "model": "claude-haiku-5-5",
                    "usage": claude_usage(input, output, 9_000, 1_000)
                }
            });
            acc.apply(extract_claude(&event, &mut billed).unwrap());
        }
        let prices = PriceTable::from_defaults();
        let short = prices.price_for_input("claude-haiku-5-5", 100_000);
        let long = prices.price_for_input("claude-haiku-5-5", 100_001);
        let expected = cost_for_turn(long.as_ref(), 90_001, 20, 9_000, 1_000, 0).total()
            + cost_for_turn(short.as_ref(), 90_000, 10, 9_000, 1_000, 0).total();
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.turns.unwrap().count, 2);
        assert!((telemetry.cost.unwrap().usd - expected).abs() < 1e-9);
    }

    #[test]
    fn codex_occupancy_uses_last_not_cumulative_total() {
        let mut model = Some("gpt-5.5".to_string());
        let mut effort = Some("high".to_string());
        let mut last_total = None;
        let delta = extract_codex(
            &token_count(
                1,
                "2026-08-25T00:08:45Z",
                10_012_216,
                227_460,
                100_000,
                206,
                Some(258_400),
                9_900_000,
                8_000_000,
                112_216,
                None,
            ),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .unwrap();
        assert_eq!(delta.occupancy_tokens, Some(227_666));
        assert_eq!(delta.context_window, Some(258_400));
        let mut acc = TelemetryAccumulator::default();
        acc.apply(delta);
        let context = acc.to_telemetry().unwrap().context.unwrap();
        assert_eq!(context.tokens, Some(227_666));
        assert_eq!(context.pct, Some(88));
    }

    #[test]
    fn codex_renotification_with_new_ordinal_same_total_is_skipped() {
        let mut model = Some("gpt-5.5".to_string());
        let mut effort = None;
        let mut last_total = None;
        let first = token_count(
            229,
            "2026-08-25T00:02:43.000Z",
            3_699_066,
            164_503,
            129_792,
            206,
            Some(258_400),
            3_500_000,
            2_000_000,
            199_066,
            None,
        );
        let second = token_count(
            232,
            "2026-08-25T00:02:44.000Z",
            3_699_066,
            164_503,
            129_792,
            206,
            Some(258_400),
            3_500_000,
            2_000_000,
            199_066,
            None,
        );
        let first_delta = extract_codex(&first, &mut model, &mut effort, &mut last_total).unwrap();
        assert_eq!(first_delta.turn_inc, 1);
        assert!(extract_codex(&second, &mut model, &mut effort, &mut last_total).is_none());
    }

    #[test]
    fn codex_compact_then_smaller_last_resets_pct() {
        let mut model = Some("gpt-5.5".to_string());
        let mut effort = None;
        let mut last_total = None;
        let mut acc = TelemetryAccumulator::default();
        acc.apply(
            extract_codex(
                &token_count(
                    1,
                    "t0",
                    10_012_216,
                    227_460,
                    0,
                    206,
                    Some(258_400),
                    10_000_000,
                    0,
                    12_216,
                    None,
                ),
                &mut model,
                &mut effort,
                &mut last_total,
            )
            .unwrap(),
        );
        acc.apply(
            extract_codex(
                &json!({"type":"event_msg","payload":{"type":"context_compacted"}}),
                &mut model,
                &mut effort,
                &mut last_total,
            )
            .unwrap(),
        );
        assert!(acc.to_telemetry().unwrap().context.is_none());
        acc.apply(
            extract_codex(
                &token_count(
                    2,
                    "t1",
                    10_012_216,
                    0,
                    0,
                    0,
                    Some(258_400),
                    10_000_000,
                    0,
                    12_216,
                    Some(30_698),
                ),
                &mut model,
                &mut effort,
                &mut last_total,
            )
            .unwrap(),
        );
        let context = acc.to_telemetry().unwrap().context.unwrap();
        assert_eq!(context.tokens, Some(30_698));
        assert_eq!(context.pct, Some(12));
    }

    #[test]
    fn codex_first_turn_bills_last_usage() {
        let mut model = Some("gpt-5.5".to_string());
        let mut effort = Some("high".to_string());
        let mut last_total = None;
        extract_codex(
            &json!({"type":"turn_context","payload":{"model":"gpt-5.5","effort":"high"}}),
            &mut model,
            &mut effort,
            &mut last_total,
        );
        let delta = extract_codex(
            &token_count(1, "t", 1100, 1000, 400, 100, Some(258_400), 1000, 400, 100, None),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .unwrap();
        assert_eq!(delta.occupancy_tokens, Some(1100));
        let bill = delta.billable.as_ref().unwrap();
        assert_eq!(bill.input, 600);
        assert_eq!(bill.cache_read, 400);
        assert_eq!(bill.output, 100);
        let mut acc = TelemetryAccumulator::default();
        acc.apply(delta);
        let telemetry = acc.to_telemetry().unwrap();
        assert_eq!(telemetry.model.as_ref().unwrap().effort.as_deref(), Some("high"));
        assert_eq!(telemetry.context.as_ref().unwrap().pct, Some(0));
    }

    #[test]
    fn codex_turn_context_without_effort_clears_extractor_effort() {
        let mut model = None;
        let mut effort = None;
        let mut last_total = None;
        let mut acc = TelemetryAccumulator::default();
        assert!(extract_codex(
            &json!({"type":"turn_context","payload":{"model":"gpt-5.5","effort":"high"}}),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .is_none());
        let first = extract_codex(
            &token_count(1, "t0", 1100, 1000, 400, 100, Some(258_400), 1000, 400, 100, None),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .unwrap();
        assert_eq!(first.effort.as_deref(), Some("high"));
        acc.apply(first);
        assert_eq!(
            acc.to_telemetry().unwrap().model.unwrap().effort.as_deref(),
            Some("high")
        );

        assert!(extract_codex(
            &json!({"type":"turn_context","payload":{"model":"gpt-5.5"}}),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .is_none());
        assert!(effort.is_none());
        let second = extract_codex(
            &token_count(2, "t1", 2200, 1000, 400, 100, Some(258_400), 2000, 800, 200, None),
            &mut model,
            &mut effort,
            &mut last_total,
        )
        .unwrap();
        assert!(second.effort.is_none());
        acc.apply(second);
        assert!(acc.to_telemetry().unwrap().model.unwrap().effort.is_none());
    }
}
