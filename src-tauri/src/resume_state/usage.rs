//! A usage poll can prove that the limit was lifted before its advertised time.

use crate::cli_accounts::CliProvider;
use crate::livebrief::{midway, record_lookup};
use crate::session_state::{
    seat::SeatKind, seat_event::SeatEvent, seat_hub::seat_hub, seat_inputs::seat_inputs,
    SessionStateStore,
};
use crate::usage::{ProfileUsage, UsageProvider, UsageRowState};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Clone)]
struct Sample {
    profile: String,
    at: u64,
    five: f64,
    week: f64,
    models: HashMap<String, f64>,
}

fn sample(row: &ProfileUsage) -> Option<Sample> {
    if row.state != UsageRowState::Ok || row.error_code.is_some() || row.needs_relogin {
        return None;
    }
    let at = chrono::DateTime::parse_from_rfc3339(&row.fetched_at).ok()?.timestamp_millis();
    let five = row.five_hour.as_ref()?.pct;
    let week = row.seven_day.as_ref()?.pct;
    if !five.is_finite() || !week.is_finite() || five < 0.0 || week < 0.0 {
        return None;
    }
    let mut models = HashMap::new();
    for (name, stat) in [("opus", &row.seven_day_opus), ("sonnet", &row.seven_day_sonnet)] {
        if let Some(stat) = stat {
            models.insert(name.to_owned(), stat.pct);
        }
    }
    for item in &row.model_windows {
        models.insert(model_name(&item.key), item.window.pct);
    }
    Some(Sample {
        profile: row.profile_id.clone(),
        at: at.try_into().ok()?,
        five,
        week,
        models,
    })
}

fn model_name(name: &str) -> String {
    let name = name.to_ascii_lowercase();
    name.strip_prefix("seven_day_").unwrap_or(&name).to_owned()
}

fn target<'a>(rows: &'a [ProfileUsage], kind: &str, pinned: Option<&str>) -> Option<&'a ProfileUsage> {
    let provider = match kind {
        "claude" => CliProvider::Claude,
        "codex" => CliProvider::Codex,
        _ => return None,
    };
    let mut matches = rows.iter().filter(|row| {
        row.provider == UsageProvider::Cli(provider)
            && pinned.map_or(row.is_active, |id| row.registered && row.profile_id == id)
    });
    let row = matches.next()?;
    matches.next().is_none().then_some(row)
}

#[derive(Clone, Default)]
struct History {
    active: Option<String>,
    observed: Option<Instant>,
    latest: Option<Sample>,
    // Freeze the last known value before the stop, even across later failed polls.
    stop: Option<(u64, Option<Sample>, String)>,
}

impl History {
    // A report started before an account switch may arrive after it.
    fn accept(&mut self, started: Instant) -> bool {
        if self.observed.is_some_and(|last| last > started) { return false; }
        self.observed = Some(started);
        true
    }

    // Even a cached, failed or full reading can identify a different account.
    fn select(&mut self, profile: &str, stopped: Option<u64>) -> Option<SeatEvent> {
        if let Some(at) = stopped {
            if self.stop.as_ref().is_none_or(|(known, ..)| *known != at) {
                let before = self.latest.clone().filter(|sample| sample.at <= at);
                let account = self.active.as_deref().unwrap_or(profile).to_owned();
                self.stop = Some((at, before, account));
            }
        } else {
            self.stop = None;
        }
        if self.active.as_deref() == Some(profile) {
            return None;
        }
        self.latest = None;
        self.active.replace(profile.to_owned())?;
        let (_, _, original) = self.stop.as_ref()?;
        Some(SeatEvent::UsageAccountChanged { switched: profile != original.as_str() })
    }

    fn reading(&mut self, now: &Sample) -> Option<(Option<Sample>, String)> {
        if let Some((at, before, account)) = &mut self.stop {
            if now.at <= *at && now.profile == *account && before.as_ref().is_none_or(|old| old.at < now.at) {
                *before = Some(now.clone());
            }
        }
        self.latest = Some(now.clone());
        let (at, before, account) = self.stop.as_ref()?;
        (now.at > *at && now.five < 100.0 && now.week < 100.0)
            .then(|| (before.clone(), account.clone()))
    }
}

fn limit_window(rows: &[serde_json::Value]) -> Option<&str> {
    let row = rows.iter().rev().find(|row| {
        row["type"] == "assistant" && row["isSidechain"] != true
            && row["apiError"] == "usage_limit_reached"
    })?;
    Some(row["apiErrorParams"]["rate_limit_info"]["rateLimitType"].as_str()
        .or_else(|| row["quotaLimits"]["rateLimitType"].as_str())
        .unwrap_or(""))
}

fn available(now: &Sample, before: Option<&Sample>, switched: bool, window: &str) -> bool {
    let value = |sample: &Sample| match window {
        "five_hour" => Some(sample.five),
        "seven_day" => Some(sample.week),
        "" => Some(sample.five.max(sample.week)),
        model => sample.models.get(&model_name(model)).copied(),
    };
    value(now).is_some_and(|pct| {
        (0.0..100.0).contains(&pct)
            && (switched || before.filter(|old| old.profile == now.profile)
                .and_then(value).is_some_and(|old| old.is_finite() && pct < old))
    })
}

fn recovery(switched: bool) -> SeatEvent {
    if switched { SeatEvent::UsageAvailable } else { SeatEvent::UsageDecreased }
}

fn limit(store: &SessionStateStore, session: &str) -> Option<(u64, bool)> {
    let seat = store.current_projection(session)?.seat?;
    (seat.kind == SeatKind::Limit).then_some((seat.since?, seat.limit_reset))
}

pub(crate) fn observe(store: SessionStateStore, accounts: &[ProfileUsage], started: Instant) {
    update(store, accounts, None, started);
}

// Do not depend on the first usage poll after a switch succeeding.
pub(crate) fn switched(store: SessionStateStore, change: &crate::cli_accounts::CliSwitchResult) {
    update(store, &[], Some(change), Instant::now());
}

fn update(
    store: SessionStateStore, accounts: &[ProfileUsage],
    change: Option<&crate::cli_accounts::CliSwitchResult>, started: Instant,
) {
    static HISTORY: OnceLock<Mutex<HashMap<String, History>>> = OnceLock::new();
    let tabs = seat_inputs().tabs().cloned().collect::<Vec<_>>();
    let histories = HISTORY.get_or_init(Mutex::default);
    let mut history = histories.lock().unwrap_or_else(|e| e.into_inner());
    history.retain(|session, _| tabs.iter().any(|tab| tab.session_id == *session));
    let mut checks = Vec::new();
    for tab in tabs {
        let Some(kind) = tab.agent_kind.as_deref() else { continue };
        let (profile, now) = if let Some(change) = change {
            if tab.account_id.is_some() || !matches!((kind, change.profile.provider),
                ("claude", CliProvider::Claude) | ("codex", CliProvider::Codex)) {
                continue;
            }
            (&change.profile.id, None)
        } else {
            let Some(row) = target(accounts, kind, tab.account_id.as_deref()) else { continue };
            (&row.profile_id, sample(row))
        };
        let limited = limit(&store, &tab.session_id);
        let entry = history.entry(tab.session_id.clone()).or_default();
        if !entry.accept(started) { continue; }
        if let Some(change) = change {
            entry.active.get_or_insert_with(|| change.wrote_back_to.clone().unwrap_or_else(|| format!("live:{kind}")));
        }
        let changed = entry.select(profile, limited.map(|(at, _)| at));
        let ready = now.as_ref().and_then(|now| entry.reading(now));
        let Some((since, lifted)) = limited else { continue };
        let Some(key) = seat_hub().shown(&tab.session_id) else { continue };
        if key.kind != kind || tab.agent_session_id.as_ref().is_some_and(|id| id != &key.id) {
            continue;
        }
        if let Some(event) = changed.filter(|_| tab.account_id.is_none()) {
            seat_hub().send(&tab.session_id, Some(&key.id), event);
        } else if lifted {
            continue;
        }
        let (Some(now), Some((before, profile))) = (now, ready) else { continue };
        let switched = tab.account_id.is_none() && now.profile != profile;
        if switched || before.is_some() {
            checks.push((tab, key, since, now, before, switched));
        }
    }
    drop(history);
    if checks.is_empty() {
        return;
    }
    // The seat has the time but not the name of a model-specific limit.
    tauri::async_runtime::spawn_blocking(move || {
        for (tab, key, since, now, before, switched) in checks {
            let rows;
            let window = if key.kind == "claude" {
                let Ok(path) = record_lookup::find_record(&key.kind, tab.account_id.as_deref(), &key.id) else { continue };
                let Ok((tail, _)) = midway::tail_rows(&path, midway::MIDWAY_READ_BYTES) else { continue };
                rows = tail;
                let Some(window) = limit_window(&rows) else { continue };
                window
            } else {
                ""
            };
            if available(&now, before.as_ref(), switched, window)
                && limit(&store, &tab.session_id).is_some_and(|(at, _)| at == since)
                && seat_hub().shown(&tab.session_id).as_ref() == Some(&key)
            {
                // A later switch or poll may have arrived while the record was read.
                let history = histories.lock().unwrap_or_else(|e| e.into_inner());
                if history.get(&tab.session_id).and_then(|h| h.latest.as_ref())
                    .is_some_and(|last| last.profile == now.profile && last.at == now.at)
                {
                    seat_hub().send(&tab.session_id, Some(&key.id), recovery(switched));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::WindowStat;
    use serde_json::json;

    impl History {
        fn observe(&mut self, now: &Sample, stopped: Option<u64>) -> Option<(Option<Sample>, String)> {
            let _ = self.select(&now.profile, stopped);
            self.reading(now)
        }
    }

    fn stat(pct: f64) -> WindowStat {
        WindowStat { pct, resets_at: String::new() }
    }

    fn row(id: &str, active: bool) -> ProfileUsage {
        ProfileUsage {
            profile_id: id.to_owned(),
            provider: UsageProvider::Cli(CliProvider::Claude),
            label: String::new(),
            email: None,
            plan: None,
            subscription: None,
            registered: true,
            is_active: active,
            needs_relogin: false,
            state: UsageRowState::Ok,
            five_hour: Some(stat(32.0)),
            seven_day: Some(stat(98.0)),
            seven_day_opus: None,
            seven_day_sonnet: None,
            model_windows: vec![],
            reset_tickets: None,
            error_code: None,
            token_owner_email: None,
            retry_at: None,
            fetched_at: "2026-12-23T01:51:00+09:00".to_owned(),
        }
    }

    #[test]
    fn december_weekly_limit_can_lift_three_days_early() {
        let rows = [
            json!({"type":"assistant", "apiError":"usage_limit_reached",
                "apiErrorParams":{"rate_limit_info":{"rateLimitType":"seven_day","resetsAt":1798239600}}}),
            json!({"type":"queue-operation"}),
        ];
        let window = limit_window(&rows).unwrap();
        let mut history = History::default();
        let mut reading = sample(&row("a", true)).unwrap();
        let since = Some(reading.at + 60_000);
        assert!(history.observe(&reading, None).is_none());
        assert!(history.observe(&reading, since).is_none());
        reading.at += 120_000;
        reading.five = 0.0;
        let (before, _) = history.observe(&reading, since).unwrap();
        assert!(!available(&reading, before.as_ref(), false, window));
        reading.week = 99.0;
        history.observe(&reading, since);
        reading.week = 98.0;
        let (before, _) = history.observe(&reading, since).unwrap();
        assert!(!available(&reading, before.as_ref(), false, window));
        reading.at = sample(&row("a", true)).unwrap().at + 390 * 60_000;
        reading.week = 5.0;
        let (before, _) = history.observe(&reading, since).unwrap();
        assert!(available(&reading, before.as_ref(), false, window));
    }

    #[test]
    fn only_a_switch_can_skip_the_short_limits_restart_grace() {
        use crate::session_state::seat_event::SeatCli;
        use crate::session_state::seat_facts::{derive_seat, SeatFacts};

        let limit = |reset: u64| {
            let mut facts = SeatFacts::new(SeatCli::Claude);
            facts.apply(1_000, SeatEvent::Record(json!({
                "type":"assistant", "isApiErrorMessage":true, "apiError":"usage_limit_reached",
                "apiErrorParams":{"rate_limit_info":{"resetsAt":reset}}, "message":{"stop_reason":"stop_sequence"}
            })));
            facts
        };
        let before = sample(&row("a", true)).unwrap();
        let mut lower = before.clone();
        lower.five -= 5.0;
        assert!(available(&lower, Some(&before), false, "five_hour"));
        let mut facts = limit(86_401);
        let reset = 86_401_000;
        facts.apply(reset, recovery(false));
        let waiting = derive_seat(&facts, reset + 599_999);
        assert_eq!((waiting.kind, waiting.limit_reset, waiting.needs_you), (SeatKind::Limit, false, false));
        let late = derive_seat(&facts, reset + 600_000);
        assert!(late.limit_reset && late.needs_you);

        facts.apply(reset + 1, recovery(true));
        let switched = derive_seat(&facts, reset + 1);
        assert!(switched.limit_reset && switched.needs_you);
        let mut weekly = limit(86_402);
        weekly.apply(2_000, recovery(false));
        assert!(derive_seat(&weekly, 2_000).limit_reset);
    }

    #[test]
    fn a_switch_can_use_eighty_five_percent_but_never_overrides_a_pin() {
        let mut new = row("b", true);
        new.seven_day = Some(stat(85.0));
        let accounts = [row("a", false), new];
        let pinned = target(&accounts, "claude", Some("a")).and_then(sample).unwrap();
        let current = target(&accounts, "claude", None).and_then(sample).unwrap();
        assert_eq!(pinned.profile, "a");
        assert_eq!(current.profile, "b");
        let mut history = History::default();
        history.observe(&pinned, None);
        let since = Some(pinned.at + 1);
        assert!(history.observe(&current, since).is_none());
        let mut fresh = current.clone();
        fresh.at += 2;
        let (_, previous) = history.observe(&fresh, since).unwrap();
        assert_eq!(previous, "a");
        assert!(!available(&pinned, Some(&pinned), false, "seven_day"));
        assert!(available(&current, Some(&pinned), true, "seven_day"));
        assert!(target(&accounts, "claude", Some("missing")).is_none());
        assert!(target(&accounts, "codex", None).is_none());
        assert!(target(&accounts, "grok", None).is_none());
    }

    #[test]
    fn a_full_replacement_account_cannot_use_the_old_reset_time() {
        use crate::session_state::{seat_event::SeatCli, seat_facts::{derive_seat, SeatFacts}};

        let first = sample(&row("a", true)).unwrap();
        let since = first.at + 1_000;
        let reset = since + 60_000;
        let after_grace = reset + 600_001;
        let codex = |payload: serde_json::Value| SeatEvent::Record(json!({"type":"event_msg","payload":payload}));
        for cli in [SeatCli::Claude, SeatCli::Codex] {
            let mut facts = SeatFacts::new(cli);
            if cli == SeatCli::Claude {
                facts.apply(since, SeatEvent::Record(json!({
                    "type":"assistant","isApiErrorMessage":true,"apiError":"usage_limit_reached",
                    "quotaLimits":{"resetsAt":reset / 1000}
                })));
            } else {
                facts.apply(first.at, codex(json!({"type":"task_started"})));
                facts.apply(first.at, codex(json!({"type":"token_count","rate_limits":{
                    "primary":{"used_percent":100,"resets_at":reset / 1000}
                }})));
                facts.apply(since, codex(json!({"type":"task_complete","error":{
                    "codex_error_info":"usage_limit_exceeded"
                }})));
            }
            assert!(derive_seat(&facts, after_grace).limit_reset);
            let mut history = History::default();
            history.observe(&first, None);
            let mut second = Sample { profile: "b".into(), at: since + 1, week: 100.0, ..first.clone() };
            let old_poll = Instant::now();
            assert!(history.accept(old_poll + std::time::Duration::from_millis(1)));
            let changed = history.select(&second.profile, Some(since)).unwrap();
            assert!(!history.accept(old_poll));
            facts.apply(second.at, changed);
            assert!(history.reading(&second).is_none());
            let waiting = derive_seat(&facts, after_grace);
            assert_eq!((waiting.kind, waiting.limit_reset), (SeatKind::Limit, false));
            let mut back = facts.clone();
            let mut previous = history.clone();
            back.apply(after_grace, previous.select(&first.profile, Some(since)).unwrap());
            assert!(derive_seat(&back, after_grace).limit_reset);

            second.at = after_grace + 1;
            second.week = 85.0;
            let (before, original) = history.reading(&second).unwrap();
            assert!(available(&second, before.as_ref(), second.profile != original, ""));
            facts.apply(second.at, SeatEvent::UsageAvailable);
            assert!(derive_seat(&facts, second.at).limit_reset);
        }
    }

    #[test]
    fn both_shared_windows_and_only_the_limited_model_must_have_room() {
        let mut account = row("a", true);
        account.seven_day_opus = Some(stat(100.0));
        account.seven_day_sonnet = Some(stat(100.0));
        let before = sample(&account).unwrap();
        let mut reading = before.clone();
        reading.at += 10;
        assert!(!available(&reading, None, true, "seven_day_opus"));
        assert!(!available(&reading, None, true, "seven_day_missing"));
        reading.models.insert("opus".into(), 90.0);
        assert!(available(&reading, Some(&before), false, "seven_day_opus"));
        let mut history = History::default();
        history.observe(&before, None);
        reading.five = 100.0;
        assert!(history.observe(&reading, Some(before.at)).is_none());
        reading.five = 5.0;
        reading.week = 100.0;
        assert!(history.observe(&reading, Some(before.at)).is_none());
    }

    #[test]
    fn codex_needs_a_new_successful_reading_and_a_drop_on_the_same_account() {
        let mut account = row("c", true);
        account.provider = UsageProvider::Cli(CliProvider::Codex);
        let before = target(&[account.clone()], "codex", None).and_then(sample).unwrap();
        let mut history = History::default();
        assert!(history.observe(&before, Some(before.at)).is_none());
        assert!(!available(&before, None, false, ""));
        let mut now = before.clone();
        now.at += 1;
        now.week -= 1.0;
        assert!(available(&now, Some(&before), false, ""));

        use crate::session_state::seat_hub::{ConversationKey, SeatHub};
        let hub = SeatHub::default();
        hub.bind("tab", ConversationKey { kind: "codex".into(), id: "chat".into(), account_id: None });
        let record = |payload: serde_json::Value| {
            SeatEvent::Record(json!({"type":"event_msg","payload":payload}))
        };
        hub.send("tab", None, record(json!({"type":"task_started"})));
        hub.send("tab", None, record(json!({
            "type":"task_complete","error":{"codex_error_info":"usage_limit_exceeded"}
        })));
        assert!(!hub.seat("tab").unwrap().limit_reset);
        hub.send("tab", None, SeatEvent::UsageAvailable);
        let lifted = hub.seat("tab").unwrap();
        assert_eq!((lifted.kind, lifted.limit_reset, lifted.ask), (SeatKind::Limit, true, None));
        account.state = UsageRowState::Cooldown;
        assert!(sample(&account).is_none());
        account.state = UsageRowState::Ok;
        account.five_hour = None;
        assert!(sample(&account).is_none());
    }
}
