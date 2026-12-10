//! At most one line per minute from the livebrief, attention and PTY monitor workers.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Default)]
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(crate) struct MonitorPass {
    pub elapsed: Duration,
    pub refresh: Duration,
    pub detection: Duration,
    pub codex_tracking: Duration,
    pub folder_listing: Duration,
    pub tracked_ptys: usize,
    pub processes: usize,
}

#[derive(Default)]
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(crate) struct Window {
    pub(crate) livebrief_rounds: u32,
    livebrief_time: Duration,
    livebrief_max: Duration,
    history_events: usize,
    history_ingested: bool,
    pub(crate) history_errors: usize,
    #[cfg(test)]
    pub(crate) livebrief_recorded: Option<Instant>,
    #[cfg(test)]
    pub(crate) attention_started: Option<Instant>,
    attention_evaluations: u32,
    attention_time: Duration,
    monitor_passes: u32,
    last_monitor: MonitorPass,
}

static WINDOW: std::sync::LazyLock<Mutex<Window>> =
    std::sync::LazyLock::new(|| Mutex::new(Window::default()));

fn with_window<T>(apply: impl FnOnce(&mut Window) -> T) -> T {
    #[cfg(test)]
    if CAPTURE.with_borrow(Option::is_some) {
        return CAPTURE.with_borrow_mut(|slot| apply(slot.as_mut().unwrap()));
    }
    apply(
        &mut WINDOW
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
}

#[cfg(test)]
thread_local! {
    static CAPTURE: std::cell::RefCell<Option<Window>> = const { std::cell::RefCell::new(None) };
}

/// Isolate this thread's synchronous worker measurements from parallel fixtures.
#[cfg(test)]
pub(crate) fn capture<T>(run: impl FnOnce() -> T) -> (T, Window) {
    struct Restore(Option<Window>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CAPTURE.set(self.0.take());
        }
    }
    let _restore = Restore(CAPTURE.replace(Some(Window::default())));
    (run(), CAPTURE.take().unwrap())
}

pub(crate) fn record_livebrief(elapsed: Duration, ingested: usize) {
    with_window(|window| {
        window.livebrief_rounds += 1;
        window.livebrief_time += elapsed;
        window.livebrief_max = window.livebrief_max.max(elapsed);
        window.history_events += ingested;
        #[cfg(test)]
        {
            window.livebrief_recorded = Some(Instant::now());
        }
    });
}

pub(crate) fn record_history(errors: usize) {
    with_window(|window| {
        window.history_ingested = true;
        window.history_errors += errors;
    });
}

pub(crate) fn record_attention(started: Instant) {
    let elapsed = started.elapsed();
    with_window(|window| {
        window.attention_evaluations += 1;
        window.attention_time += elapsed;
        #[cfg(test)]
        {
            window.attention_started = Some(started);
        }
    });
}

pub(crate) fn record_monitor(pass: MonitorPass) {
    with_window(|window| {
        window.monitor_passes += 1;
        window.last_monitor = pass;
    });
}

pub(crate) fn start() {
    tauri::async_runtime::spawn(async {
        let period = Duration::from_secs(60);
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            if let Some(line) = finish_minute() {
                super::log(&line);
            }
        }
    });
}

fn finish_minute() -> Option<String> {
    with_window(std::mem::take).line()
}

impl Window {
    fn line(&self) -> Option<String> {
        if self.livebrief_rounds == 0
            && self.attention_evaluations == 0
            && self.monitor_passes == 0
            && !self.history_ingested
        {
            return None;
        }
        let pass = &self.last_monitor;
        Some(format!(
            "[mycmux-diag cpu] livebrief_rounds={} livebrief_avg_ms={:.3} livebrief_max_ms={:.3} \
             history_events={} history_errors={} attention_evaluations={} attention_total_ms={:.3} \
             monitor_passes={} monitor_last_ms={:.3} refresh_ms={:.3} detection_ms={:.3} \
             codex_tracking_ms={:.3} folder_listing_ms={:.3} tracked_ptys={} processes={}",
            self.livebrief_rounds,
            ms(self.livebrief_time) / f64::from(self.livebrief_rounds.max(1)),
            ms(self.livebrief_max),
            self.history_events,
            self.history_errors,
            self.attention_evaluations,
            ms(self.attention_time),
            self.monitor_passes,
            ms(pass.elapsed),
            ms(pass.refresh),
            ms(pass.detection),
            ms(pass.codex_tracking),
            ms(pass.folder_listing),
            pass.tracked_ptys,
            pass.processes,
        ))
    }
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_minutes_keep_the_cpu_line_and_reset_all_counts() {
        let ((line, idle), counts) = capture(|| {
            record_livebrief(Duration::from_millis(3), 4);
            record_livebrief(Duration::from_millis(5), 1);
            record_history(2);
            with_window(|w| {
                w.attention_evaluations = 1;
                w.attention_time = Duration::from_millis(7);
            });
            record_monitor(MonitorPass {
                elapsed: Duration::from_millis(8),
                refresh: Duration::from_millis(1),
                detection: Duration::from_millis(2),
                codex_tracking: Duration::from_millis(3),
                folder_listing: Duration::from_millis(4),
                tracked_ptys: 9,
                processes: 10,
            });
            (finish_minute(), finish_minute())
        });
        let expected = concat!(
            "[mycmux-diag cpu] livebrief_rounds=2 livebrief_avg_ms=4.000 livebrief_max_ms=5.000 ",
            "history_events=5 history_errors=2 attention_evaluations=1 attention_total_ms=7.000 ",
            "monitor_passes=1 monitor_last_ms=8.000 refresh_ms=1.000 detection_ms=2.000 ",
            "codex_tracking_ms=3.000 folder_listing_ms=4.000 tracked_ptys=9 processes=10"
        );
        assert_eq!(line.as_deref(), Some(expected));
        assert!(idle.is_none());
        assert_eq!(counts, Window::default());
    }

    #[test]
    fn idle_minutes_are_silent_and_each_worker_can_emit_a_line() {
        let (idle, _) = capture(finish_minute);
        assert!(idle.is_none());
        for errors in [0, 2] {
            let (_, counts) = capture(|| record_history(errors));
            assert!(counts
                .line()
                .unwrap()
                .contains(&format!("history_events=0 history_errors={errors}")));
        }
        let (_, counts) = capture(|| record_attention(Instant::now()));
        assert!(counts.line().unwrap().contains("attention_evaluations=1"));
        let (_, counts) = capture(|| record_monitor(MonitorPass::default()));
        assert!(counts.line().unwrap().contains("monitor_passes=1"));
    }
}
