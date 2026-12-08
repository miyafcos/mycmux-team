use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::Deserialize;
use uuid::Uuid;

const DELAYS_MS: [u64; 2] = [10_000, 30_000];
const IPC_GRACE_MS: u64 = 5_000;
const MAX_OBSERVATIONS: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryHeapSample {
    recovery_id: String,
    delay_ms: u64,
    elapsed_ms: u64,
    heap_used_mib: Option<f64>,
}

struct Observation {
    webview: String,
    session: String,
    started_ms: u64,
    pending: [bool; 2],
}

type Observations = HashMap<Uuid, Observation>;
static OBSERVATIONS: OnceLock<Mutex<Observations>> = OnceLock::new();

fn observations() -> MutexGuard<'static, Observations> {
    OBSERVATIONS.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner())
}

pub(super) fn started(id: Uuid, webview: &str, session: &str, now_ms: u64) {
    let mut observations = observations();
    if observations.len() < MAX_OBSERVATIONS {
        observations.entry(id).or_insert_with(|| Observation {
            webview: webview.into(), session: session.into(), started_ms: now_ms, pending: [true; 2],
        });
    }
}

fn sample_line(id: Uuid, observation: &Observation, delay_ms: u64, elapsed_ms: u64,
    heap_used_mib: Option<f64>, status: &str) -> String {
    let heap = heap_used_mib.map_or_else(|| "unknown".to_owned(), |value| format!("{value:.1}"));
    format!(
        "[terminal-recovery-heap] webview={} session={} recovery_id={id} delay_ms={delay_ms} elapsed_ms={elapsed_ms} heap_used_mib={heap} status={status}",
        observation.webview, observation.session,
    )
}

pub(super) fn received(webview: &str, sample: RecoveryHeapSample) -> Result<Option<String>, String> {
    let index = DELAYS_MS.iter().position(|&delay| delay == sample.delay_ms)
        .ok_or("invalid recovery heap sample delay")?;
    let id = Uuid::parse_str(&sample.recovery_id).map_err(|_| "invalid recovery id")?;
    if sample.heap_used_mib.is_some_and(|mib| !mib.is_finite() || mib < 0.0)
        || sample.elapsed_ms.saturating_add(1) < sample.delay_ms {
        return Err("invalid recovery heap measurement".into());
    }
    let mut observations = observations();
    let Some(observation) = observations.get_mut(&id) else { return Ok(None); };
    if observation.webview != webview || !observation.pending[index] { return Ok(None); }
    observation.pending[index] = false;
    let status = if sample.heap_used_mib.is_some() { "sampled" } else { "heap_unavailable" };
    let line = sample_line(id, observation, sample.delay_ms, sample.elapsed_ms, sample.heap_used_mib, status);
    if !observation.pending.contains(&true) { observations.remove(&id); }
    Ok(Some(line))
}

pub(super) fn expire(now_ms: u64, lines: &mut Vec<String>) {
    observations().retain(|&id, observation| {
        let elapsed = now_ms.saturating_sub(observation.started_ms);
        for (index, delay_ms) in DELAYS_MS.into_iter().enumerate() {
            if observation.pending[index] && elapsed >= delay_ms + IPC_GRACE_MS {
                observation.pending[index] = false;
                lines.push(sample_line(id, observation, delay_ms, elapsed, None, "renderer_sample_missing"));
            }
        }
        observation.pending.contains(&true)
    });
}
