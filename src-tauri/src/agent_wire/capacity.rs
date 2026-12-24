//! How many children the conversation view runs at once, and whether there is memory for one more
//! (DESIGN-C3 §3.2 "同時に動かす数", C3D-016, R2-010, R3-014; C3g step 4). Memory is checked first:
//! a child is started only when the system has what it is expected to take plus 512 MiB free. Then
//! each pool has a count: Claude's conversations (one `claude.exe` each) at most 2, and Gemini's and
//! Grok's together at most 2 if C3a gives each conversation its own child. Codex's conversations share
//! one app-server; their count stays the writers' limit (`direct::WRITERS`).

use super::slots::AgentKind;

/// What one more child is expected to take, in MiB: the upper end of what stages 0 and 0b measured
/// (Codex 167–177, Gemini 205–220, `claude.exe` 263–308). Grok was not measured and is taken as
/// Gemini. Claude starts one native child for each conversation.
pub(super) fn expected_mib(agent: AgentKind) -> u64 {
    match agent {
        AgentKind::Codex => 177,
        AgentKind::Gemini | AgentKind::Grok => 220,
        AgentKind::Claude | AgentKind::ClaudeCodex => 308,
    }
}

/// Left free beside a new child.
pub(super) const MARGIN_MIB: u64 = 512;

/// Agents whose conversations count together, and how many may run at once.
pub(super) struct Pool {
    /// The code's name: `trial_conversation_limit_<name>:<at_most>`.
    name: &'static str,
    agents: &'static [AgentKind],
    at_most: usize,
}

const CLAUDE: Pool = Pool { name: "claude", agents: &[AgentKind::Claude, AgentKind::ClaudeCodex], at_most: 2 };
const ACP: Pool = Pool { name: "acp", agents: &[AgentKind::Gemini, AgentKind::Grok], at_most: 2 };

fn pool(agent: AgentKind) -> Option<&'static Pool> {
    match agent {
        AgentKind::Codex => None,
        AgentKind::Claude | AgentKind::ClaudeCodex => Some(&CLAUDE),
        AgentKind::Gemini | AgentKind::Grok => Some(&ACP),
    }
}

/// Whether one more child of `agent` may start. `extra_mib` covers additional processes.
/// `counted` counts an agent's conversations that run or are being
/// opened: the caller checks and marks its own as being opened under the same lock, so two starts
/// side by side cannot both pass (review SA-10). `opening_mib` is what the children being opened are
/// expected to take and may not have taken yet; it is set aside from `available_mib`, what the
/// system has free. Memory that could not be read refuses nothing (the check guards against running
/// out, and a wrong refusal would stop every conversation).
/// Refused: `trial_memory_short:<MiB missing>`, then `trial_conversation_limit_<pool>:<count>`.
pub(super) fn admit(
    agent: AgentKind, extra_mib: u64, counted: impl Fn(AgentKind) -> usize, opening_mib: u64,
    available_mib: Option<u64>,
) -> Result<(), String> {
    let need = expected_mib(agent) + extra_mib + opening_mib + MARGIN_MIB;
    if let Some(available) = available_mib.filter(|available| *available < need) {
        return Err(format!("trial_memory_short:{}", need - available));
    }
    if let Some(pool) = pool(agent) {
        if pool.agents.iter().map(|agent| counted(*agent)).sum::<usize>() >= pool.at_most {
            return Err(format!("trial_conversation_limit_{}:{}", pool.name, pool.at_most));
        }
    }
    Ok(())
}

/// The children being opened or running, by agent, and the memory of those being opened (which they may
/// not have taken yet): the one place a start reserves its child through, under one lock, so two starts
/// side by side cannot both take the last slot or the last memory (review SA2-16). A reservation is let
/// go when dropped, so a start that fails or is cancelled gives its room back. Codex's shared app-server
/// keeps its own check (`direct::prepare_connection`); C3a and C3c reserve their children here.
#[derive(Default)]
pub(super) struct Reservations(std::sync::Mutex<Reserved>);

#[derive(Default)]
struct Reserved {
    counted: std::collections::BTreeMap<AgentKind, usize>,
    opening_mib: u64,
}

/// One child's slot, and its memory until it runs.
pub(super) struct Reservation {
    owner: std::sync::Arc<Reservations>,
    agent: AgentKind,
    opening_mib: Option<u64>,
}

impl Reservations {
    fn lock(&self) -> std::sync::MutexGuard<'_, Reserved> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// A slot for one more child of `agent`, with `extra_mib` started beside it; refused as `admit` refuses.
    /// `available_mib` is what the system has free, read by the caller.
    pub(super) fn reserve(
        self: &std::sync::Arc<Self>, agent: AgentKind, extra_mib: u64, available_mib: Option<u64>,
    ) -> Result<Reservation, String> {
        let mut reserved = self.lock();
        admit(agent, extra_mib, |agent| reserved.counted.get(&agent).copied().unwrap_or(0), reserved.opening_mib,
            available_mib)?;
        let mib = expected_mib(agent) + extra_mib;
        *reserved.counted.entry(agent).or_default() += 1;
        reserved.opening_mib += mib;
        Ok(Reservation { owner: self.clone(), agent, opening_mib: Some(mib) })
    }
}

impl Reservation {
    /// The child runs: what it takes is now in what the system reports free, and it keeps its slot.
    pub(super) fn started(&mut self) {
        if let Some(mib) = self.opening_mib.take() {
            let mut reserved = self.owner.lock();
            reserved.opening_mib = reserved.opening_mib.saturating_sub(mib);
        }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut reserved = self.owner.lock();
        if let Some(mib) = self.opening_mib.take() {
            reserved.opening_mib = reserved.opening_mib.saturating_sub(mib);
        }
        if let Some(count) = reserved.counted.get_mut(&self.agent) {
            *count = count.saturating_sub(1);
        }
    }
}

/// What the system has free for a new child, in MiB. Windows: `GlobalMemoryStatusEx`'s
/// `ullAvailPhys` (the watchdog's reading). macOS keeps memory as cache, so free, inactive and
/// purgeable pages are counted (not `sysinfo`'s figure, which adds the active pages). Elsewhere:
/// `sysinfo`'s available memory (`MemAvailable` on Linux).
pub(super) fn available_mib() -> Option<u64> {
    #[cfg(windows)]
    { crate::watchdog::free_ram_mib() }
    #[cfg(target_os = "macos")]
    { apple_available_mib() }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut system = sysinfo::System::new();
        system.refresh_memory();
        (system.total_memory() > 0).then(|| system.available_memory() / (1024 * 1024))
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    // In libSystem; the libc crate does not declare it.
    fn mach_port_deallocate(task: libc::mach_port_t, name: libc::mach_port_t) -> libc::kern_return_t;
}

/// Purgeable pages may also be among the inactive ones; counting them twice leans to not refusing.
#[cfg(target_os = "macos")]
#[allow(deprecated)]
fn apple_available_mib() -> Option<u64> {
    // SAFETY: host_statistics64 writes at most `count` integers into `stat`, which is that size;
    // the reference to the host port that mach_host_self added is released after the call.
    let pages = unsafe {
        let host = libc::mach_host_self();
        let mut stat: libc::vm_statistics64 = std::mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let result = libc::host_statistics64(
            host, libc::HOST_VM_INFO64, &mut stat as *mut libc::vm_statistics64 as *mut libc::integer_t, &mut count,
        );
        mach_port_deallocate(libc::mach_task_self(), host);
        if result != libc::KERN_SUCCESS { return None; }
        apple_free_pages(&stat)
    };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    (page > 0).then(|| pages * page as u64 / (1024 * 1024))
}

/// Free (speculative included), inactive and purgeable pages; not the active or wired ones.
#[cfg(target_os = "macos")]
fn apple_free_pages(stat: &libc::vm_statistics64) -> u64 {
    u64::from(stat.free_count) + u64::from(stat.inactive_count) + u64::from(stat.purgeable_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: AgentKind) -> usize { 0 }

    #[test]
    fn c3g_one_more_child_needs_its_expected_memory_and_512_mib_more() {
        assert_eq!(admit(AgentKind::Codex, 0, none, 0, Some(177 + 512)), Ok(()));
        assert_eq!(admit(AgentKind::Codex, 0, none, 0, Some(177 + 511)), Err("trial_memory_short:1".to_owned()));
        assert_eq!(admit(AgentKind::Gemini, 0, none, 0, Some(600)), Err("trial_memory_short:132".to_owned()));
        assert_eq!(admit(AgentKind::Grok, 0, none, 0, Some(732)), Ok(()));
        assert_eq!(admit(AgentKind::Claude, 0, none, 0, Some(819)), Err("trial_memory_short:1".to_owned()));
        assert_eq!(admit(AgentKind::Claude, 0, none, 0, Some(820)), Ok(()));
    }

    #[test]
    fn c3g_memory_that_cannot_be_read_refuses_nothing() {
        for agent in [AgentKind::Codex, AgentKind::Gemini, AgentKind::Grok, AgentKind::Claude] {
            assert_eq!(admit(agent, 0, none, 0, None), Ok(()), "{agent:?}");
        }
    }

    #[test]
    fn c3g_claude_runs_two_conversations_and_gemini_and_grok_two_together() {
        let plenty = Some(64 * 1024);
        let running = |claude: usize, gemini: usize, grok: usize| move |agent: AgentKind| -> usize {
            match agent {
                AgentKind::Claude => claude, AgentKind::Gemini => gemini, AgentKind::Grok => grok, AgentKind::Codex => 7, AgentKind::ClaudeCodex => 0,
            }
        };
        assert_eq!(admit(AgentKind::Claude, 0, running(1, 2, 2), 0, plenty), Ok(()));
        assert_eq!(admit(AgentKind::Claude, 0, running(2, 0, 0), 0, plenty), Err("trial_conversation_limit_claude:2".to_owned()));
        // claude-codex runs the same program, so it shares Claude's two.
        let one_each = |agent: AgentKind| usize::from(agent.claude_port());
        for agent in [AgentKind::Claude, AgentKind::ClaudeCodex] {
            assert_eq!(admit(agent, 0, one_each, 0, plenty), Err("trial_conversation_limit_claude:2".to_owned()), "{agent:?}");
        }
        assert_eq!(admit(AgentKind::Gemini, 0, running(2, 1, 0), 0, plenty), Ok(()));
        assert_eq!(admit(AgentKind::Gemini, 0, running(0, 1, 1), 0, plenty), Err("trial_conversation_limit_acp:2".to_owned()));
        assert_eq!(admit(AgentKind::Grok, 0, running(0, 2, 0), 0, plenty), Err("trial_conversation_limit_acp:2".to_owned()));
        assert_eq!(admit(AgentKind::Grok, 0, running(0, 0, 1), 0, plenty), Ok(()));
        // Codex's conversations share one app-server: only the writers' limit counts them.
        assert_eq!(admit(AgentKind::Codex, 0, running(2, 2, 2), 0, plenty), Ok(()));
    }

    #[test]
    fn c3g_review_a_child_being_opened_counts_and_its_memory_is_set_aside() {
        // Review SA-10: two starts side by side, the second while the first is being opened.
        let plenty = Some(64 * 1024);
        let opening = |count: usize| move |agent: AgentKind| if agent == AgentKind::Claude { count } else { 0 };
        assert_eq!(admit(AgentKind::Claude, 0, opening(0), 0, plenty), Ok(()));
        assert_eq!(admit(AgentKind::Claude, 0, opening(1), expected_mib(AgentKind::Claude), plenty), Ok(()));
        assert_eq!(admit(AgentKind::Claude, 0, opening(2), 2 * expected_mib(AgentKind::Claude), plenty),
            Err("trial_conversation_limit_claude:2".to_owned()));
        // A Gemini child being opened has not taken its memory yet: the next one needs room for both.
        let free = Some(220 + 512 + 219);
        assert_eq!(admit(AgentKind::Gemini, 0, none, 0, free), Ok(()));
        assert_eq!(admit(AgentKind::Gemini, 0, |agent| usize::from(agent == AgentKind::Gemini), 220, free),
            Err("trial_memory_short:1".to_owned()));
    }

    /// Two starts of `agent` at the same moment, released together by a barrier.
    fn side_by_side(reservations: &std::sync::Arc<Reservations>, agent: AgentKind, available: Option<u64>)
        -> Vec<Result<Reservation, String>> {
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let starts: Vec<_> = (0..2).map(|_| {
            let (reservations, barrier) = (reservations.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                reservations.reserve(agent, 0, available)
            })
        }).collect();
        starts.into_iter().map(|start| start.join().unwrap()).collect()
    }

    #[test]
    fn c3g_review_r2_two_starts_side_by_side_take_the_last_slot_or_the_last_memory_once() {
        // Review SA2-16: through the one place children are reserved.
        let plenty = Some(64 * 1024);
        let reservations = std::sync::Arc::new(Reservations::default());
        // One slot left of Claude's two.
        let running = reservations.reserve(AgentKind::Claude, 0, plenty).unwrap();
        let results = side_by_side(&reservations, AgentKind::Claude, plenty);
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert!(results.iter().any(|result| result.as_ref().err().map(String::as_str) == Some("trial_conversation_limit_claude:2")));
        // The start that got it is cancelled: its slot is free again.
        drop(results);
        let again = reservations.reserve(AgentKind::Claude, 0, plenty).expect("the cancelled start's slot is free");
        drop((again, running));
        // Room for one Gemini child: the second needs room for both, since the first has not taken its memory.
        let free = Some(220 + 512 + 219);
        let results = side_by_side(&reservations, AgentKind::Gemini, free);
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert!(results.iter().any(|result| result.as_ref().err().map(String::as_str) == Some("trial_memory_short:1")));
        // Once it runs, its memory is in what the system reports; until then it is set aside.
        let mut first = results.into_iter().find_map(Result::ok).unwrap();
        first.started();
        let second = reservations.reserve(AgentKind::Grok, 0, free).expect("the first child's memory is no longer set aside");
        assert_eq!(reservations.reserve(AgentKind::Gemini, 0, plenty).err().as_deref(), Some("trial_conversation_limit_acp:2"));
        drop((first, second));
        assert!(reservations.reserve(AgentKind::Gemini, 0, free).is_ok(), "both slots and their memory are given back");
    }

    #[test]
    fn c3g_memory_is_checked_before_the_count() {
        assert_eq!(admit(AgentKind::Claude, 0, |_| 2, 0, Some(100)), Err("trial_memory_short:720".to_owned()));
    }

    #[test]
    fn c3g_the_free_memory_is_read_and_not_below_the_free_pages() {
        // A reading below what is really free would refuse a child that fits (DESIGN-C3 §3.2: the Mac
        // acceptance). Compared with sysinfo's reading just before and just after (the smaller of the
        // two), with 128 MiB of slack for what other tests take or give back in between. macOS: the
        // free pages alone (sysinfo's free); elsewhere the same source as ours.
        let floor = || {
            let mut system = sysinfo::System::new();
            system.refresh_memory();
            #[cfg(target_os = "macos")]
            let free = system.free_memory();
            #[cfg(not(target_os = "macos"))]
            let free = system.available_memory();
            (free / (1024 * 1024), system.total_memory() / (1024 * 1024))
        };
        let (before, total) = floor();
        let ours = available_mib().expect("the free memory is read on this system");
        let (after, _) = floor();
        assert!(ours > 0 && ours <= total, "{ours} of {total} MiB");
        assert!(ours + 128 >= before.min(after), "{ours} MiB read, {before} and {after} MiB free by sysinfo");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn c3g_the_mac_counts_free_inactive_and_purgeable_pages() {
        // SAFETY: vm_statistics64 is plain counters; all zero is a valid value.
        let mut stat: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
        stat.free_count = 10;
        stat.speculative_count = 3;
        stat.inactive_count = 20;
        stat.purgeable_count = 5;
        stat.active_count = 1000;
        stat.wire_count = 300;
        stat.compressor_page_count = 70;
        assert_eq!(apple_free_pages(&stat), 35);
    }
}
