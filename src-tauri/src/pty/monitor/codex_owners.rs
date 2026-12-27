use super::{
    normalize_cwd_key, visit_codex_files, CodexProcessIdentity, MonitorWake, DETECTED_AGENT_NEGATIVE_TTL,
    SUCCESSOR_RESCAN_INTERVAL,
};
use crate::agent_home_roots::RecordRoot;
use crate::session_state::seat_clock;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant, SystemTime};
use sysinfo::{Pid, System};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use self::windows::holders;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use self::macos::holders;

#[cfg(not(any(windows, target_os = "macos")))]
fn holders(_: &[PathBuf], _: &[u32]) -> HashMap<PathBuf, Vec<u32>> {
    HashMap::new()
}

const MAX_FILES: usize = 8;

// A launcher write cannot advance an earlier hook's mapping after /new.
// Only a successfully published process identity may use the confirmed writer.
pub(super) fn save_mapping(dir: &Path, pane: &str, id: &str, previous: Option<&super::AgentSessionMapping>) {
    use crate::commands::session_mapping::{read_session_mapping_files_for_ids, write_hook_session_mapping};
    let mappings = read_session_mapping_files_for_ids(dir, [pane]);
    if mappings
        .get(pane)
        .is_some_and(|m| m.hook_confirmed && previous.is_none_or(|old| old.session_id != m.session_id))
    {
        return;
    }
    let _ = write_hook_session_mapping(dir, pane, "codex", id, None);
}

#[derive(Debug)]
struct Candidate {
    path: PathBuf,
    id: String,
    created: Option<SystemTime>,
}

#[derive(Default, Debug)]
pub(super) struct Ownership {
    pub(super) mine: Option<String>,
    pub(super) blocked: HashSet<String>,
    pub(super) pending: bool,
    scanned: bool,
    files: Vec<Candidate>,
}

impl Ownership {
    pub(super) fn owned_path(&self) -> Option<&Path> {
        let id = self.mine.as_ref()?;
        self.files.iter().find(|f| &f.id == id).map(|f| f.path.as_path())
    }

    pub(super) fn allows(&self, id: &str) -> bool {
        !self.pending
            && !self.blocked.contains(id)
            && (!self.scanned || self.files.iter().any(|f| f.id == id))
    }

    pub(super) fn choose(&self, current: Option<String>, matched: Option<String>) -> Option<String> {
        if let Some(id) = &self.mine {
            return Some(id.clone());
        }
        current.or_else(|| matched.filter(|id| self.allows(id)))
    }

    // Match only the snapshot that went through the owner check. A new
    // file arriving during the native query belongs to the next check.
    pub(super) fn matching(
        &self,
        floor: Option<SystemTime>,
        excluded: &HashSet<String>,
        sent: Option<crate::pty::session::CodexSubmission>,
    ) -> HashSet<String> {
        self.files
            .iter()
            .filter(|file| {
                file.created.is_none_or(|at| Some(at) >= floor)
                    && !self.blocked.contains(&file.id)
                    && !excluded.contains(&file.id)
                    && (sent.is_none() || super::codex_input_matches(&file.path, sent, &[]))
            })
            .map(|file| file.id.clone())
            .collect()
    }
}

// Keep independent jobs distinct. Only the processes of Codex itself count: a
// command it runs may be reading the record of another conversation.
fn owner_pids(
    shell: Pid,
    children: &HashMap<Pid, Vec<Pid>>,
    mut is_codex: impl FnMut(Pid) -> bool,
    stopped: impl Fn(Pid) -> bool,
) -> HashMap<u32, Pid> {
    let mut seen = HashSet::new();
    let mut owners = HashMap::new();
    let mut todo = vec![(shell, None)];
    while let Some((pid, mut job)) = todo.pop() {
        if !seen.insert(pid) {
            continue;
        }
        let codex = is_codex(pid);
        if job.is_none() && codex {
            // A suspended job keeps its file open even after another job resumes.
            if stopped(pid) {
                continue;
            }
            job = Some(pid);
        }
        if let Some(root) = job.filter(|_| codex) {
            owners.insert(pid.as_u32(), root);
        }
        if let Some(kids) = children.get(&pid) {
            todo.extend(kids.iter().map(|&child| (child, job)));
        }
    }
    owners
}

fn identify(
    roots: &[RecordRoot],
    folder: &str,
    floor: SystemTime,
    tree: &HashMap<u32, Pid>,
    current: Option<&str>,
    fork_source: Option<&str>,
    mut lookup: impl FnMut(&Path, bool) -> Option<Vec<u32>>,
) -> Ownership {
    let mut result = Ownership { scanned: true, ..Ownership::default() };
    for root in roots {
        visit_codex_files(&root.path, folder, Some(floor), true, &mut |path, id, meta, eligible| {
            if eligible && fork_source != Some(id.as_str()) {
                result.files.push(Candidate { path, id, created: meta.created().ok() });
            } else {
                // A freshly imported fork source can share the launch second.
                result.blocked.insert(id);
            }
        });
    }
    result.files.sort_unstable_by(|a, b| b.created.cmp(&a.created).then_with(|| b.path.cmp(&a.path)));
    let mut newest_holder = None;
    for (index, file) in result.files.iter().enumerate() {
        let Some(pids) = lookup(&file.path, index < MAX_FILES) else {
            result.pending = true;
            continue;
        };
        if let Some(&pid) = pids.iter().find(|&&pid| pid != std::process::id() && tree.contains_key(&pid)) {
            // Newest job wins. Only guard against another tool within that job.
            // The same PID on two records may be a cached handle from before /new.
            if newest_holder.is_none() && !result.pending {
                newest_holder = Some(pid);
                result.mine = Some(file.id.clone());
            } else if current == Some(file.id.as_str())
                && newest_holder.is_some_and(|p| tree[&p] == tree[&pid] && !pids.contains(&p))
            {
                result.mine = Some(file.id.clone());
            }
        } else if pids.iter().any(|&pid| pid != std::process::id()) {
            result.blocked.insert(file.id.clone());
        }
    }
    if result.mine.is_some() {
        result.pending = false;
    }
    result
}

struct Sample {
    at: Instant,
    processes: Vec<(u32, u64)>,
}

#[derive(Default)]
struct FileCache {
    checked: HashMap<PathBuf, Sample>,
    queued: Vec<PathBuf>,
    running: Option<mpsc::Receiver<HashMap<PathBuf, Sample>>>,
}

impl FileCache {
    fn refresh(&mut self, mut birth: impl FnMut(u32) -> Option<u64>) {
        if let Some(rx) = &self.running {
            match rx.try_recv() {
                Ok(files) => {
                    self.checked.extend(files);
                    self.running = None;
                }
                Err(mpsc::TryRecvError::Disconnected) => self.running = None,
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        self.checked.retain(|_, sample| {
            if sample.processes.is_empty() {
                return sample.at.elapsed() < DETECTED_AGENT_NEGATIVE_TTL;
            }
            sample.processes.retain(|&(pid, start)| birth(pid) == Some(start));
            !sample.processes.is_empty()
        });
    }

    fn lookup(&mut self, path: &Path, probe: bool) -> Option<Vec<u32>> {
        if let Some(sample) = self.checked.get(path) {
            return Some(sample.processes.iter().map(|p| p.0).collect());
        }
        if !probe || !cfg!(any(windows, target_os = "macos")) {
            return Some(Vec::new());
        }
        if self.running.is_none() && self.queued.len() < MAX_FILES && !self.queued.iter().any(|p| p == path) {
            self.queued.push(path.to_owned());
        }
        None
    }

    // The native query can take hundreds of milliseconds per file. One batch
    // across all panes bounds work and keeps the monitor free for other CLIs.
    fn start(&mut self, sys: &System, wake_monitor: &Arc<MonitorWake>) {
        if self.queued.is_empty() {
            return;
        }
        let paths = std::mem::take(&mut self.queued);
        let births: HashMap<_, _> =
            sys.processes().iter().map(|(pid, p)| (pid.as_u32(), p.start_time())).collect();
        let (tx, rx) = mpsc::channel();
        let waiting = paths.clone();
        let wake = wake_monitor.clone();
        let started = std::thread::Builder::new().name("codex-files".into()).spawn(move || {
            let pids: Vec<_> = births.keys().copied().filter(|&pid| pid != std::process::id()).collect();
            let mut found = holders(&paths, &pids);
            let samples = paths
                .into_iter()
                .map(|path| {
                    let processes = found
                        .remove(&path)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|&pid| pid != std::process::id())
                        .filter_map(|pid| Some((pid, *births.get(&pid)?)))
                        .collect();
                    (path, Sample { at: Instant::now(), processes })
                })
                .collect();
            if tx.send(samples).is_ok() {
                wake.request();
            }
        });
        if started.is_ok() {
            self.running = Some(rx);
        } else {
            for path in waiting {
                self.checked.insert(path, Sample { at: Instant::now(), processes: Vec::new() });
            }
            wake_monitor.request();
        }
    }
}

struct Watch {
    process: CodexProcessIdentity,
    folder: String,
    number: Option<String>,
    // A hook can resume an older record while the previous holder still lives.
    left: HashSet<String>,
    entered: Option<u64>,
    search_since: Option<u64>,
    checked: Option<u64>,
    result: Ownership,
}

impl Watch {
    // Only an Enter can move a numbered pane to another record. Each search opens
    // every record made since the launch, so silence alone is no reason for one, and
    // an Enter that made no record (/status) soon stops asking so often.
    fn due(&mut self, entered: Option<u64>, now: u64, retry: bool) -> bool {
        let elapsed = |at| Duration::from_millis(now.saturating_sub(at));
        let rested = |pause| self.checked.is_none_or(|at| elapsed(at) >= pause);
        if self.number.is_none() {
            return retry || rested(DETECTED_AGENT_NEGATIVE_TTL);
        }
        // The wall timestamp only distinguishes Enters. Both waits use awake time.
        if self.entered != entered {
            self.entered = entered;
            self.search_since = Some(now);
        }
        let Some(since) = self.search_since else {
            return false;
        };
        let expected = entered.is_some() && elapsed(since) < SUCCESSOR_RESCAN_INTERVAL;
        rested(if expected { DETECTED_AGENT_NEGATIVE_TTL } else { SUCCESSOR_RESCAN_INTERVAL })
    }

    fn finish_search(&mut self, entered: Option<u64>) {
        self.entered = entered;
        self.search_since = None;
    }

    fn move_to(&mut self, id: &str, entered: Option<u64>) {
        if self.number.as_deref() == Some(id) {
            return;
        }
        if let Some(old) = self.number.replace(id.to_owned()) {
            self.left.insert(old);
        }
        self.left.remove(id);
        self.finish_search(entered);
    }

    fn complete(&mut self, mut files: Ownership, entered: Option<u64>, now: u64) {
        if let Some(id) = files.mine.as_deref() {
            if self.left.contains(id) {
                files.mine = None;
            } else {
                self.move_to(id, entered);
            }
        }
        if !files.pending {
            self.checked = Some(now);
        }
        self.result = files;
    }
}

#[derive(Default)]
pub(super) struct CodexOwners {
    cache: FileCache,
    watches: HashMap<String, Watch>,
}

impl CodexOwners {
    pub(super) fn refresh(&mut self, sys: &System, live: &HashMap<&str, (super::DetectedAgentKind, Pid)>) {
        self.watches
            .retain(|pane, _| matches!(live.get(pane.as_str()), Some((super::DetectedAgentKind::Codex, _))));
        self.cache.refresh(|pid| sys.process(Pid::from_u32(pid)).map(|p| p.start_time()));
    }

    // An Enter can precede the new file by several sweeps. Observing only
    // the cached old handle cannot end the search.
    pub(super) fn continued(&mut self, pane: &str, entered: u64) {
        if let Some(watch) = self.watches.get_mut(pane) {
            watch.finish_search(Some(entered));
        }
    }

    pub(super) fn start(&mut self, sys: &System, wake: &Arc<MonitorWake>) {
        self.cache.start(sys, wake);
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn check(
        &mut self,
        pane: &str,
        process: CodexProcessIdentity,
        cwd: &str,
        root: Pid,
        children: &HashMap<Pid, Vec<Pid>>,
        sys: &System,
        fork_source: Option<&str>,
        current: Option<&str>,
        entered: Option<u64>,
        retry: bool,
    ) -> &Ownership {
        let folder = normalize_cwd_key(cwd);
        let fresh = || Watch {
            process,
            folder: folder.clone(),
            number: current.map(str::to_owned),
            entered,
            left: HashSet::new(),
            search_since: None,
            checked: None,
            result: Ownership::default(),
        };
        let watch = self.watches.entry(pane.to_owned()).or_insert_with(fresh);
        if watch.process != process || watch.folder != folder {
            *watch = fresh();
        } else if watch.number.as_deref() != current {
            // A newer hook supersedes even an in-flight file lookup.
            if let Some(id) = current {
                watch.move_to(id, entered);
                watch.result = Ownership::default();
            } else {
                *watch = fresh();
            }
        }
        let due = watch.due(entered, seat_clock::now(), retry);
        let scan = if watch.result.pending { self.cache.running.is_none() } else { due };
        if scan && !cwd.is_empty() && !crate::test_profile::has_own_records() {
            let floor =
                SystemTime::UNIX_EPOCH + Duration::from_millis(process.started_at.saturating_sub(30_000));
            let roots = crate::agent_home_roots::for_session(crate::cli_accounts::CliProvider::Codex, pane)
                .unwrap_or_default();
            let tree = owner_pids(
                root, children,
                |pid| super::agent_kind_from_process(sys, pid) == Some(super::DetectedAgentKind::Codex),
                super::codex_job_stopped,
            );
            let cache = &mut self.cache;
            let files = super::runner::measure_folder_listing(|| {
                identify(&roots, &folder, floor, &tree, current, fork_source, |path, probe| cache.lookup(path, probe))
            });
            watch.complete(files, entered, seat_clock::now());
        }
        if let Some(source) = fork_source.filter(|id| !watch.result.blocked.contains(*id)) {
            // Even a copy outside the CLI scan can be considered by the legacy reader.
            watch.result.blocked.insert(source.to_owned());
        }
        &watch.result
    }
}

#[cfg(test)]
mod tests;
