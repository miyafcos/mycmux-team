use super::*;
use super::shell::observe_shell;
use crate::pty::session::CodexSubmission;
use crate::session_state::cli_status::{ProcessId, Processes};
use crate::session_state::seat_hub::seat_hub;
use crate::session_state::seat_inputs::seat_inputs;

thread_local! {
    static FOLDER_LISTING: std::cell::Cell<Duration> = const { std::cell::Cell::new(Duration::ZERO) };
}

pub(super) fn measure_folder_listing<T>(scan: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let result = scan();
    FOLDER_LISTING.set(FOLDER_LISTING.get() + started.elapsed());
    result
}

pub fn start_monitor(
    app_handle: AppHandle,
    manager: Arc<SessionManager>,
    metadata_store: MetadataStore,
    session_state_store: crate::session_state::SessionStateStore,
    frontend_visible: Arc<std::sync::atomic::AtomicBool>,
) {
    thread::spawn(move || {
        let mut sys = System::new();
        let mut last_metadata: HashMap<String, PtyMetadata> = HashMap::new();
        let mut missing_live_agent_ticks: HashMap<String, u8> = HashMap::new();
        let mut detected_agent_sessions: HashMap<String, DetectedAgentCacheEntry> = HashMap::new();
        let mut failed_detected_agent_sessions: HashMap<String, FailedDetectedAgentCacheEntry> =
            HashMap::new();
        // Rollover proposals awaiting a second identical observation before a
        // pane is allowed off its pinned session id — see
        // `confirm_agent_session_switch`.
        let mut pending_agent_session_switches: HashMap<String, PendingSessionSwitch> =
            HashMap::new();
        let mut successor_watches: HashMap<String, SuccessorWatch> = HashMap::new();
        let mut late_codex_watches: HashMap<String, SuccessorWatch> = HashMap::new();
        // Conversations a hookless Codex pane was given by their record.
        let mut record_conversations = RecordConversations::new();
        let mut last_output_evidence_at: HashMap<String, u64> = HashMap::new();
        let mut session_epochs: HashMap<String, u64> = HashMap::new();
        let mut codex_rollout_detector = CodexRolloutDetector::new();
        let mut codex_owners = codex_owners::CodexOwners::default();
        let mut transcript_activity = TranscriptActivityTracker::default();
        let mut conversation_history = ConversationOwnershipHistory::default();
        // `None` until the first report. Seeding this with `Instant::now() - 60s`
        // would panic when mycmux starts within a minute of boot, because the
        // Windows Instant epoch is boot time.
        let mut last_refresh_diagnostic: Option<Instant> = None;
        let mut last_pass = None;
        let mut sampled_at = 0;
        let mut commands = Vec::new();
        let mut processes = crate::session_state::cli_status::OsProcesses::default();

        // RS-5: git branch detection runs on a dedicated worker pool instead
        // of inline in this loop. `git_branch_cwd` records the CWD that the
        // *last applied* git_branch in `last_metadata` corresponds to, kept
        // separate from `last_metadata`'s own `cwd` field (which is updated
        // every tick regardless of git status) so a CWD change is never lost
        // just because a request for it is still in flight — see the
        // `needs_git_check` comment below. `git_in_flight` prevents queueing
        // a second request for a session while one is already outstanding.
        let (git_result_tx, git_result_rx) = mpsc::channel::<GitBranchResult>();
        let git_request_tx = spawn_git_branch_workers(git_result_tx);
        let mut git_branch_cwd: HashMap<String, String> = HashMap::new();
        let mut git_in_flight: HashMap<String, ObservationOwner> = HashMap::new();

        loop {
            // OSC 7 handles CWD instantly for bash/zsh/fish;
            // sysinfo is now the fallback for cmd.exe / PowerShell and the
            // safety net that fills in git_branch / process_name.
            let interval = monitor_refresh_interval(frontend_visible.load(std::sync::atomic::Ordering::Acquire));
            wait_for_monitor(
                interval, last_pass, sampled_at, &manager, &last_metadata, &record_conversations,
                &mut failed_detected_agent_sessions, &commands, |pid| processes.started_at(pid),
            );
            commands.clear();
            let pass_started = Instant::now();
            last_pass = Some(pass_started);
            let mut pass = crate::diag::cpu::MonitorPass::default();
            FOLDER_LISTING.set(Duration::ZERO);

            // Drain any git branch lookups that finished since the last tick.
            // Applying results here (before the per-session pass) means a
            // session whose lookup just completed uses the fresh branch for
            // this tick's `changed` comparison instead of the previous 5s
            // finding out via a second, redundant emit.
            while let Ok(result) = git_result_rx.try_recv() {
                let Some(owner) = git_in_flight.remove(&result.session_id) else { continue; };
                owner.publish(|| {
                    if let Some(meta) = last_metadata.get_mut(&result.session_id).filter(|m| m.session_epoch == owner.epoch && m.cwd == result.cwd) {
                        git_branch_cwd.insert(result.session_id.clone(), result.cwd.clone());
                        if meta.git_branch != result.git_branch {
                            meta.git_branch = result.git_branch;
                            metadata_store.insert(result.session_id.clone(), meta.clone());
                            let _ = app_handle.emit("pty_metadata", meta.clone());
                        }
                    }
                });
            }

            transcript_activity.retain_recent(std::time::SystemTime::now());
            let observations = manager.iter_observations();
            let pids: Vec<_> = observations.iter().map(|(id, pid, _, _)| (id.clone(), *pid)).collect();
            let identity_snapshots: HashMap<_, _> = pids.iter().filter_map(|(id, _)|
                manager.agent_identity_snapshot(id).map(|snapshot| (id.clone(), snapshot))).collect();
            let refresh_started = Instant::now();

            // `OnlyIfNotSet` means sysinfo pays the Windows PEB read once per
            // process, not once per tick: get_process_params() returns early when
            // cmd and cwd are already populated. Narrowing this to PTY descendants
            // therefore saves almost nothing (and short-lived spawns are inside the
            // PTY tree anyway) while it would hide externally launched agents from
            // collect_explicit_agent_session_ids below. Keep the full sweep; the
            // diagnostic underneath is what tells us whether this tick is costly.
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing()
                    .with_cmd(UpdateKind::OnlyIfNotSet)
                    .with_cwd(UpdateKind::OnlyIfNotSet),
            );
            let child_index = build_child_index(&sys);
            // `OnlyIfNotSet` above reads a process's CWD once and never again,
            // which freezes the directory of any shell that does not announce
            // its own (zsh — the macOS default — and cmd.exe / PowerShell have
            // no OSC 7 hook). Re-read it, but only for the processes in front
            // of a tracked PTY: a handful of lookups rather than a few thousand.
            let foreground_pids: Vec<Pid> = pids
                .iter()
                .filter_map(|(_, pid)| *pid)
                .map(|pid| deepest_child_pid(&sys, &child_index, Pid::from_u32(pid)))
                .collect();
            if !foreground_pids.is_empty() {
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&foreground_pids),
                    false,
                    ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always),
                );
            }
            pass.refresh = refresh_started.elapsed();
            pass.tracked_ptys = pids.len();
            pass.processes = sys.processes().len();
            if last_refresh_diagnostic.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
                let diagnostic = format!(
                    "[mycmux-diag monitor] refresh_ms={} tracked_ptys={} processes={}",
                    pass.refresh.as_millis(), pass.tracked_ptys, pass.processes,
                );
                eprintln!("{diagnostic}");
                crate::diag::log(&diagnostic);
                last_refresh_diagnostic = Some(Instant::now());
            }
            let detection_started = Instant::now();
            // Reserve every process-exact ID before per-pane fallback detection.
            // This prevents several --continue agents sharing a CWD from all
            // adopting the session that an exact --session-id process owns.
            let explicit_agent_session_ids = collect_explicit_agent_session_ids(&sys);
            let mut pane_agents = HashMap::new();
            let process_panes: HashMap<_, _> = pids.iter().filter_map(|(pane, root)| {
                let agent = find_pane_agent(&sys, &child_index, Pid::from_u32((*root)?), identity_snapshots.get(pane))?;
                pane_agents.insert(pane.as_str(), agent);
                Some((agent.1, pane.clone()))
            }).collect();
            codex_owners.refresh(&sys, &pane_agents);
            // Take one snapshot before a successful match can clear a neighbour's input.
            sampled_at = crate::session_state::unix_epoch_millis();
            let pending_codex: Vec<_> = observations.iter().filter_map(|(pane, root, owner, _)| {
                let shell = Pid::from_u32((*root)?);
                let agent = match pane_agents.get(pane.as_str()).copied() {
                    Some((DetectedAgentKind::Codex, pid)) => Some(pid),
                    Some(_) => return None,
                    None => None,
                };
                let process = if let Some(pid) = agent {
                    let start = sys.process(pid)?.start_time();
                    if identity_snapshots.get(pane)?.hook_for_process("codex", pid.as_u32(), start).is_some()
                        || session_id_from_agent_args(&sys, pid, true).is_some() { return None; }
                    Some((pid.as_u32(), start.checked_mul(1_000)?))
                } else { None };
                let pty = manager.get(pane).filter(|pty| pty.session_epoch() == owner.epoch)?;
                let last = last_metadata.get(pane).filter(|m| m.session_epoch == owner.epoch);
                let enters = pty.pending_codex_enters(process).or_else(|| {
                    // A shell-launched peer can submit before its first Codex observation.
                    let (pid, start) = process?;
                    if last.is_some_and(|m| m.agent_pid == Some(pid) && m.agent_started_at == Some(start)) {
                        return None;
                    }
                    let at = pty.last_enter_at(owner.epoch).filter(|&at| at >= start)?;
                    Some([at].into())
                })?;
                let cwd = monitor_cwd(get_process_cwd(&sys, shell, agent.unwrap_or(shell)), last.map(|m| m.cwd.as_str()));
                Some(PendingCodex { pane: pane.clone(), folder: normalize_cwd_key(&cwd), enters })
            }).collect();
            for pid in sys.processes().keys() {
                let Some(kind) = agent_kind_from_process(&sys, *pid) else { continue; };
                let Some(id) = session_id_from_agent_args(&sys, *pid, kind == DetectedAgentKind::Codex) else { continue; };
                let owner = process_panes.get(pid).cloned().unwrap_or_else(|| format!("process:{}", pid.as_u32()));
                conversation_history.remember(&id, &owner);
            }
            let cached_agent_session_owners = reserve_cached_agent_session_ids(
                &mut detected_agent_sessions,
                &explicit_agent_session_ids,
            );
            let mut claimed_agent_session_ids = explicit_agent_session_ids;

            let mut agent_mappings = crate::commands::session_mapping::agent_mappings_for_ids(
                pids.iter().map(|(session_id, _)| session_id.as_str()),
            );
            for (pane, mapping) in &mut agent_mappings {
                if mapping.hook_confirmed {
                    mapping.hook_confirmed = identity_snapshots.get(pane).is_some_and(|snapshot|
                        process_panes.iter().any(|(pid, owner)| owner == pane && sys.process(*pid).is_some_and(|process|
                            agent_kind_from_process(&sys, *pid).is_some_and(|kind|
                                snapshot.hook_for_process(kind.display_kind(), pid.as_u32(), process.start_time())
                                    .is_some_and(|hook| kind != DetectedAgentKind::Codex || hook.session_id == mapping.session_id)))));
                }
            }
            let mapped_session_owners = mapped_agent_session_owners(&agent_mappings);
            // A CLI outside the shell's process tree (including Gemini) can still own the tab.
            let agent_tabs: HashSet<_> = seat_inputs().tabs()
                .filter(|tab| tab.agent_kind.as_deref().is_some_and(crate::session_state::seat_inputs::is_readable))
                .map(|tab| tab.session_id.clone()).collect();
            for (id, owners) in &mapped_session_owners {
                for pane in owners { conversation_history.remember(id, pane); }
            }
            pass.detection += detection_started.elapsed();

            for (session_id, pid_opt, owner, last_output_at) in observations {
                // Poll even without a PID or usable CWD. Retain the PTY for
                // reattach, but never publish live metadata after its exit.
                if let Some(session) = manager.get(&session_id) {
                    if session.session_epoch() != owner.epoch { continue; }
                    if session.poll_exited() {
                        session.report_exit_once(&app_handle, &session_state_store);
                        last_metadata.remove(&session_id);
                        continue;
                    }
                } else {
                    continue;
                }
                if let Some(pid) = pid_opt {
                    let Some(identity_snapshot) = identity_snapshots.get(&session_id) else { continue; };
                    let session_epoch = owner.epoch;
                    if session_epochs.insert(session_id.clone(), session_epoch) != Some(session_epoch) {
                        last_metadata.remove(&session_id); missing_live_agent_ticks.remove(&session_id);
                        detected_agent_sessions.remove(&session_id); failed_detected_agent_sessions.remove(&session_id);
                        pending_agent_session_switches.remove(&session_id); last_output_evidence_at.remove(&session_id);
                        successor_watches.remove(&session_id); record_conversations.remove(&session_id);
                        late_codex_watches.remove(&session_id);
                        git_branch_cwd.remove(&session_id); codex_rollout_detector.remove(&session_id);
                    }
                    let observed_at = crate::session_state::unix_epoch_millis();
                    // Resolve the foreground (deepest child) PID once per tick and
                    // reuse it for both CWD and process-name lookups — each helper
                    // previously re-walked the entire process table on its own.
                    let shell_pid = Pid::from_u32(pid);
                    let detection_started = Instant::now();
                    let fg_pid = deepest_child_pid(&sys, &child_index, shell_pid);
                    let process_name = get_foreground_process_name(&sys, fg_pid);
                    let foreground_agent = pane_agents.get(session_id.as_str()).copied();
                    pass.detection += detection_started.elapsed();
                    if let Some((_, agent_pid)) = foreground_agent {
                        conversation_history.observe_process(&session_id, agent_pid);
                    }
                    let agent_active = foreground_agent.is_some();
                    if agent_active { owner.publish(|| manager.note_agent_seen(&session_id)); }
                    let mapping_owned_by_live_process = agent_mappings.get(&session_id)
                        .is_some_and(|mapping| claimed_agent_session_ids.contains(&mapping.session_id));
                    let possible_agent = agent_active || mapping_owned_by_live_process
                        || agent_tabs.contains(&session_id)
                        || last_metadata.get(&session_id).is_some_and(|m| m.live_agent_kind.is_some());
                    let shell = observe_shell(&sys, shell_pid, fg_pid, &child_index, possible_agent);
                    let reading = owner.shell.observe(
                        shell.as_ref(), possible_agent, process_name.as_deref(), last_output_at, observed_at,
                    );
                    owner.report_output(&session_state_store, last_output_at, &mut last_output_evidence_at);
                    let cwd_pid = foreground_agent
                        .map(|(_, agent_pid)| agent_pid)
                        .unwrap_or(fg_pid);
                    // CWD access can fail without ending the PTY or its agent.
                    // Keep reporting live identity; pause transcript scans until
                    // a usable current or previous directory is available.
                    let cwd = monitor_cwd(
                        get_process_cwd(&sys, shell_pid, cwd_pid),
                        last_metadata.get(&session_id).map(|meta| meta.cwd.as_str()),
                    );

                    // What the tracking below names is also what the pane shows.
                    let mut continued_codex = None;
                    let mut owned_codex = None;
                    let mut codex_write = None;
                    let mut codex_files = None;
                    let mut fork_copy = None;
                    let mut codex_conversation = None;
                    let mut defer_codex_number = false;
                    let mut found_by_record = None;
                    if let Some((DetectedAgentKind::Codex, agent_pid)) = foreground_agent {
                        if let Some((process, agent_started_at)) = sys.process(agent_pid).and_then(|process| {
                            Some((process, process.start_time().checked_mul(1_000)?))
                        }) {
                            let identity = CodexProcessIdentity {
                                pid: agent_pid.as_u32(),
                                started_at: agent_started_at,
                                session_epoch,
                            };
                            // A new conversation is not in the arguments at all, and
                            // its file appears too late for the start time to
                            // identify it.
                            let hook_rollout_id = identity_snapshot
                                .hook_for_process("codex", agent_pid.as_u32(), process.start_time())
                                .map(|hook| hook.session_id);
                            let hooked = hook_rollout_id.is_some();
                            let args: Vec<_> = process.cmd().iter()
                                .map(|arg| arg.to_string_lossy().into_owned()).collect();
                            fork_copy = manager.codex_fork_copy(&session_id);
                            let fork_source = fork_copy.as_deref().or_else(|| codex_fork_source(&args));
                            let exact_rollout_id = current_codex_conversation(
                                hook_rollout_id,
                                last_metadata
                                    .get(&session_id)
                                    .filter(|meta| meta.agent_kind.as_deref() == Some("codex"))
                                    .and_then(|meta| meta.agent_session_id.clone()),
                                launched_conversation(
                                    &manager, &session_id, DetectedAgentKind::Codex,
                                    (identity.pid, identity.started_at / 1_000),
                                    session_id_from_args(&args, true),
                                    |id| conversation_history.abandoned(&session_id, id),
                                ).map(|(_, id)| id),
                                &conversation_history,
                                &session_id,
                            ).or_else(|| matched_record(&record_conversations, &session_id, identity).map(str::to_owned));
                            let started = Instant::now();
                            let folder_before = FOLDER_LISTING.get();
                            // A clock change can put a new Enter before the recorded process start.
                            let last_enter = manager.get(&session_id).and_then(|pty| pty.last_enter_at(session_epoch));
                            let entered_at = last_enter.filter(|at| *at >= agent_started_at);
                            let now = std::time::SystemTime::now();
                            if let Some(id) = exact_rollout_id.as_deref().filter(|_| !hooked) {
                                codex_write = codex_rollout_detector.rollout_path(&session_id, id)
                                    .and_then(|path| transcript_activity.last_write_at(&path, now));
                            }
                            let retry = exact_rollout_id.is_none()
                                && !failed_detected_agent_sessions.contains_key(&session_id);
                            let ownership = codex_owners.check(
                                &session_id, identity, &cwd, shell_pid, &child_index, &sys, fork_source,
                                exact_rollout_id.as_deref(), last_enter, retry,
                            );
                            codex_files = Some(ownership);
                            if let Some(id) = &ownership.mine {
                                if let Some(from) = exact_rollout_id.as_deref().filter(|from| *from != id.as_str()) {
                                    conversation_history.abandon(&session_id, from);
                                    manager.leave_requested_conversation(&session_id, from);
                                }
                                pending_agent_session_switches.remove(&session_id);
                                failed_detected_agent_sessions.remove(&session_id);
                                owned_codex = Some(owned_codex_identity(identity, id));
                            }
                            // Neither a launcher guess nor the legacy reader's time match
                            // identifies the pane when another Codex shares the folder.
                            let mut allow_time_match = true;
                            if exact_rollout_id.is_none() && ownership.mine.is_none() && !cwd.is_empty() {
                                let mut excluded = agent_session_id_exclusions_for_pane(
                                    &claimed_agent_session_ids,
                                    &cached_agent_session_owners,
                                    &mapped_session_owners,
                                    &session_id,
                                );
                                excluded.extend(conversation_history.exclusions(&session_id));
                                excluded.extend(ownership.blocked.iter().cloned());
                                let entered = manager.get(&session_id)
                                    .filter(|pty| pty.session_epoch() == session_epoch)
                                    .and_then(|pty| pty.codex_submission((identity.pid, identity.started_at)));
                                let submission = entered.filter(|sent| last_output_at.is_some_and(|at| at >= sent.at));
                                let watch = late_codex_watches.entry(session_id.clone()).or_default();
                                let guarded = entered.filter(|sent| sent.edited() || sent.retry);
                                let rival = another_codex_in_folder(&sys, shell_pid, &cwd);
                                let pending = check_codex_enters(
                                    watch, identity, &pending_codex, &session_id, &cwd, guarded,
                                );
                                let started_at = std::time::UNIX_EPOCH + Duration::from_millis(agent_started_at);
                                let search = late_codex_search(
                                    watch, started_at, std::time::SystemTime::now(), rival || pending, submission,
                                );
                                allow_time_match = watch.rival_until.is_none();
                                if !ownership.pending {
                                    found_by_record = detect_agent_session_id_with_negative_ttl(
                                        &mut failed_detected_agent_sessions,
                                        &session_id,
                                        agent_pid,
                                        DetectedAgentKind::Codex,
                                        || measure_folder_listing(|| {
                                            if guarded.is_some() && !allow_time_match {
                                                // A narrower launch scan must not undo an ambiguous result.
                                                let sent = submission?;
                                                return guarded_codex_record(watch, identity, sent, sampled_at, || {
                                                    ownership.matching(Some(started_at), &excluded, Some(sent))
                                                });
                                            }
                                            let found = search.and_then(|(floor, sent)| {
                                                sole_conversation(ownership.matching(Some(floor), &excluded, sent))
                                            });
                                            if found.is_some() || allow_time_match || crate::test_profile::has_own_records() {
                                                return found;
                                            }
                                            codex_rollout_detector.launch_conversation(
                                                &session_id, identity, &cwd, &excluded, submission, process.cmd(),
                                            ).filter(|id| ownership.allows(id))
                                        }),
                                    );
                                }
                                defer_codex_number = ownership.pending
                                    || guarded.is_some() && !allow_time_match && found_by_record.is_none();
                            }
                            codex_conversation = ownership.choose(exact_rollout_id, found_by_record.clone());
                            // The legacy rollout reader must not claim the rival by start time either.
                            let evidence = if codex_conversation.is_none()
                                && (ownership.pending || !allow_time_match) {
                                codex_rollout_detector.remove(&session_id);
                                Vec::new()
                            } else {
                                codex_rollout_detector.poll_observed(
                                    &session_id, identity, codex_conversation.as_deref(), Some(ownership),
                                )
                            };
                            let folders = FOLDER_LISTING.get() - folder_before;
                            pass.codex_tracking += started.elapsed().saturating_sub(folders);
                            if codex_conversation.is_some() {
                                continued_codex = entered_at.filter(|&at| evidence.iter().any(|item| {
                                    use crate::session_state::{EvidenceSignal, MonitorStatus};
                                    item.observed_at >= at && matches!(item.signal,
                                        EvidenceSignal::MonitorStatus { status: MonitorStatus::Working | MonitorStatus::Idle })
                                }));
                            }
                            for item in evidence {
                                session_state_store.ingest(session_id.clone(), item);
                            }
                        }
                    } else {
                        codex_rollout_detector.remove(&session_id);
                    }
                    // Check if CWD changed (relative to the CWD the *current*
                    // git_branch was actually resolved for, not just the last
                    // stored metadata.cwd) to avoid spamming git commands.
                    // Using `git_branch_cwd` here — rather than
                    // `last_metadata`'s `cwd` field, which is overwritten every
                    // tick regardless of git status — means a CWD change that
                    // arrives while a request for the previous CWD is still
                    // in flight is not lost: it keeps looking "needed" every
                    // tick until a request actually gets queued for it.
                    let needs_git_check = !cwd.is_empty()
                        && git_branch_cwd.get(&session_id) != Some(&cwd);
                    if needs_git_check && !git_in_flight.contains_key(&session_id) {
                        git_in_flight.insert(session_id.clone(), owner.clone());
                        // RS-5: hand the (possibly slow) git invocation to the
                        // worker pool instead of blocking this loop — other
                        // sessions' metadata keeps updating every tick even
                        // while this lookup is still running.
                        let _ = git_request_tx.send(GitBranchRequest {
                            session_id: session_id.clone(),
                            cwd: cwd.clone(),
                        });
                    }
                    // Use the last known branch (possibly stale while a
                    // lookup for a new CWD is in flight) until the worker
                    // pool reports a fresh result via `git_result_rx`.
                    let git_branch = last_metadata
                        .get(&session_id)
                        .and_then(|m| m.git_branch.clone());

                    // Detect session IDs for the root's nearest agent, including its wrappers.
                    // When an agent exits, preserve the last ID in backend metadata; the
                    // frontend clears it when the foreground process returns to a shell.
                    match foreground_agent {
                        Some((kind, agent_pid)) => {
                            if cached_detected_agent_session_id(
                                &detected_agent_sessions,
                                &session_id,
                                agent_pid,
                                kind,
                            )
                            .is_none()
                            {
                                detected_agent_sessions.remove(&session_id);
                            }
                        }
                        None => {
                            detected_agent_sessions.remove(&session_id);
                            failed_detected_agent_sessions.remove(&session_id);
                            pending_agent_session_switches.remove(&session_id);
                            successor_watches.remove(&session_id);
                        }
                    }
                    let detection_started = Instant::now();
                    let folder_before = FOLDER_LISTING.get();
                    let previous_metadata = last_metadata.get(&session_id);
                    let previous_agent_kind = previous_metadata.and_then(|m| m.agent_kind.clone());
                    let previous_agent_session_id =
                        previous_metadata.and_then(|m| m.agent_session_id.clone());
                    let previous_claude_session_id =
                        previous_metadata.and_then(|m| m.claude_session_id.clone());
                    // Floor for the mtime-newest fallback: only session files
                    // created after this agent process started may be adopted.
                    // 30s slack absorbs clock/accounting skew.
                    let agent_min_created = foreground_agent.and_then(|(_, agent_pid)| {
                        sys.process(agent_pid).map(|process| {
                            std::time::UNIX_EPOCH
                                + Duration::from_secs(process.start_time().saturating_sub(30))
                        })
                    });
                    let mut excluded_agent_session_ids = agent_session_id_exclusions_for_pane(
                        &claimed_agent_session_ids,
                        &cached_agent_session_owners,
                        &mapped_session_owners,
                        &session_id,
                    );
                    excluded_agent_session_ids.extend(conversation_history.exclusions(&session_id));
                    if let Some(files) = codex_files {
                        excluded_agent_session_ids.extend(files.blocked.iter().cloned());
                    }
                    let session_agent = foreground_agent.filter(|_| !cwd.is_empty());
                    let (agent_kind, agent_session_id, claude_session_id) = match session_agent {
                        Some((kind, agent_pid)) => match kind {
                            DetectedAgentKind::Claude | DetectedAgentKind::ClaudeCodex => {
                                let exact = session_id_from_agent_args(&sys, agent_pid, false)
                                    .filter(|id| !conversation_history.abandoned(&session_id, id));
                                let verified = sys.process(agent_pid).and_then(|process|
                                    identity_snapshot.hook_for_process(kind.display_kind(), agent_pid.as_u32(), process.start_time()));
                                let mapped = verified.map(|identity| AgentSessionAttribution::verified(
                                    if identity.kind == "claude-codex" { "claude-codex" } else { "claude" }, identity.session_id,
                                )).or_else(|| mapped_agent_session_attribution_for_pane(
                                    &agent_mappings,
                                    &session_id,
                                    kind,
                                    &excluded_agent_session_ids,
                                    exact.as_deref(),
                                ));
                                let cached = cached_detected_agent_session_id(
                                    &detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                );
                                let previous_session_id = match previous_agent_kind.as_deref() {
                                    Some("claude-codex") => previous_agent_session_id.clone(),
                                    Some("claude") => previous_agent_session_id
                                        .clone()
                                        .or_else(|| previous_claude_session_id.clone()),
                                    _ => None,
                                };
                                let detection_exclusions = detection_exclusions_for_exact_session(
                                    &excluded_agent_session_ids,
                                    exact.as_deref(),
                                );
                                let observed_now = std::time::SystemTime::now();
                                let mut transcript_last_write = |agent_kind: &str, id: &str| {
                                    transcript_activity.last_write(agent_kind, &cwd, id, observed_now)
                                };
                                // The identity this pane was pinned to before
                                // any re-detection ran: the launcher mapping,
                                // otherwise the id frozen into the agent's argv.
                                let pinned_attribution = if mapped.as_ref().is_some_and(|value| value.hook_confirmed) {
                                    previous_session_id.clone().map(|id| AgentSessionAttribution::new(
                                        if previous_agent_kind.as_deref() == Some("claude-codex") { "claude-codex" } else { "claude" }, id,
                                    )).or_else(|| mapped.clone())
                                } else { mapped.clone() }.or_else(|| {
                                    exact.clone().map(|id| {
                                        let pinned_kind = claude_process_kind_for(
                                            kind,
                                            previous_agent_kind.as_deref(),
                                            previous_session_id.as_deref().filter(|candidate| {
                                                !excluded_agent_session_ids.contains(*candidate)
                                            }),
                                            &id,
                                        );
                                        AgentSessionAttribution::new(pinned_kind, id)
                                    })
                                });
                                // Only a transcript created after the pinned one
                                // fell silent can be its continuation; anything
                                // older was alive alongside it and belongs to
                                // another lane.
                                let successor_min_created = successor_scan_floor(
                                    agent_min_created,
                                    pinned_attribution.as_ref().and_then(|value| {
                                        transcript_last_write(
                                            value.agent_kind,
                                            &value.session_id,
                                        ).map(|(_, floor)| floor)
                                    }),
                                );
                                let attribution = select_claude_process_attribution(
                                    kind,
                                    mapped,
                                    exact,
                                    cached,
                                    previous_agent_kind.as_deref(),
                                    previous_session_id,
                                    &excluded_agent_session_ids,
                                    |agent_kind, id| {
                                        transcript_is_silent(
                                            transcript_last_write(agent_kind, id).map(|(at, _)| at),
                                            observed_now,
                                        )
                                    },
                                    || {
                                        detect_agent_session_id_with_negative_ttl(
                                            &mut failed_detected_agent_sessions,
                                            &session_id,
                                            agent_pid,
                                            kind,
                                            || measure_folder_listing(|| {
                                                if claude_process_uses_codex_root(kind, pinned_attribution.as_ref()) {
                                                    detect_claude_codex_session_id(
                                                        &cwd,
                                                        successor_min_created,
                                                        &detection_exclusions,
                                                    ).map(|id| AgentSessionAttribution::new("claude-codex", id))
                                                } else {
                                                    detect_claude_family_session_id(
                                                        &cwd,
                                                        successor_min_created,
                                                        &detection_exclusions,
                                                    )
                                                }
                                            }),
                                        )
                                    },
                                );
                                let selection = confirm_agent_session_switch(
                                    &mut pending_agent_session_switches,
                                    &session_id,
                                    agent_pid,
                                    pinned_attribution.as_ref(),
                                    attribution,
                                );
                                if let (Some(from), Some(to)) = (
                                    selection.switched_from.as_deref(),
                                    selection.attribution.as_ref(),
                                ) {
                                    conversation_history.abandon(&session_id, from);
                                    conversation_history.remember(&to.session_id, &session_id);
                                    manager.leave_requested_conversation(&session_id, from);
                                    let diagnostic = format!(
                                        "[mycmux-diag monitor] agent session rollover pane={session_id} from={from} to={}",
                                        to.session_id
                                    );
                                    eprintln!("{diagnostic}");
                                    crate::diag::log(&diagnostic);
                                }
                                let attribution = selection.attribution;
                                let agent_session_id =
                                    attribution.as_ref().map(|value| value.session_id.clone());
                                remember_detected_agent_session_id(
                                    &mut detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                    &agent_session_id,
                                );
                                if let Some(candidate) = agent_session_id.as_ref() {
                                    claimed_agent_session_ids.insert(candidate.clone());
                                }
                                let claude_session_id = attribution.as_ref().and_then(|value| {
                                    if value.agent_kind == "claude" {
                                        Some(value.session_id.clone())
                                    } else {
                                        previous_claude_session_id.clone()
                                    }
                                });
                                // Process detection and session-id discovery are independent.
                                // Emit the Claude kind immediately so the UI can expose actions
                                // in a disabled state while the transcript id is still resolving.
                                let agent_kind = Some(
                                    attribution
                                        .as_ref()
                                        .map(|value| value.agent_kind)
                                        .unwrap_or(if kind == DetectedAgentKind::ClaudeCodex { "claude-codex" } else { "claude" })
                                        .to_string(),
                                );
                                (agent_kind, agent_session_id, claude_session_id)
                            }
                            // A launcher guess is not a tie-breaker for an unresolved edit.
                            DetectedAgentKind::Codex if defer_codex_number => {
                                codex_agent_metadata_fields(None, previous_claude_session_id.clone())
                            }
                            DetectedAgentKind::Codex => {
                                let exact = session_id_from_agent_args(&sys, agent_pid, true)
                                    .filter(|id| !conversation_history.abandoned(&session_id, id));
                                let detected = owned_codex.as_ref().map(|owner| owner.session_id.clone()).or_else(|| codex_pane_conversation(
                                    exact,
                                    &agent_mappings,
                                    &detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    &excluded_agent_session_ids,
                                    codex_conversation.clone(),
                                ));
                                remember_detected_agent_session_id(
                                    &mut detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                    &detected,
                                );
                                let previous_same_kind_session =
                                    if previous_agent_kind.as_deref() == Some("codex") {
                                        previous_agent_session_id.clone()
                                    } else {
                                        None
                                    }
                                    .filter(|candidate| {
                                        !excluded_agent_session_ids.contains(candidate)
                                    });
                                let mut agent_session_id = detected.or(previous_same_kind_session);
                                let hooked = sys.process(agent_pid).is_some_and(|process| {
                                    identity_snapshot
                                        .hook_for_process(kind.display_kind(), agent_pid.as_u32(), process.start_time())
                                        .is_some()
                                });
                                if let Some(current) = agent_session_id.clone().filter(|_| {
                                    !hooked && owned_codex.is_none() && codex_conversation.is_some()
                                        && codex_files.is_some_and(|files| !files.pending)
                                }) {
                                    let now = std::time::SystemTime::now();
                                    let mut others = excluded_agent_session_ids.clone();
                                    others.insert(current.clone());
                                    let selection = follow_codex_successor(
                                        &mut pending_agent_session_switches,
                                        successor_watches.entry(session_id.clone()).or_default(),
                                        &session_id,
                                        agent_pid,
                                        current,
                                        codex_write,
                                        agent_min_created,
                                        now,
                                        another_codex_in_folder(&sys, shell_pid, &cwd),
                                        |floor| measure_folder_listing(|| {
                                            sole_conversation(codex_files?.matching(floor, &others, None))
                                        }),
                                    );
                                    if let (Some(from), Some(to)) =
                                        (selection.switched_from, selection.attribution)
                                    {
                                        conversation_history.abandon(&session_id, &from);
                                        conversation_history.remember(&to.session_id, &session_id);
                                        manager.leave_requested_conversation(&session_id, &from);
                                        let diagnostic = format!(
                                            "[mycmux-diag monitor] agent session rollover pane={session_id} from={from} to={}",
                                            to.session_id
                                        );
                                        eprintln!("{diagnostic}");
                                        crate::diag::log(&diagnostic);
                                        found_by_record = Some(to.session_id.clone());
                                        agent_session_id = Some(to.session_id);
                                        remember_detected_agent_session_id(
                                            &mut detected_agent_sessions,
                                            &session_id,
                                            agent_pid,
                                            kind,
                                            &agent_session_id,
                                        );
                                    }
                                }
                                if let Some(candidate) = agent_session_id.as_ref() {
                                    claimed_agent_session_ids.insert(candidate.clone());
                                }
                                codex_agent_metadata_fields(
                                    agent_session_id,
                                    previous_claude_session_id.clone(),
                                )
                            }
                            DetectedAgentKind::Antigravity
                            | DetectedAgentKind::Hermes
                            | DetectedAgentKind::Omp => {
                                recordless_agent_metadata_fields(kind, previous_metadata)
                            }
                            DetectedAgentKind::Grok => {
                                // Grok always launches with an explicit --session-id, so the
                                // pane mapping is authoritative. There is no per-session log
                                // format to scan, hence no detection fallback here.
                                let exact = session_id_from_agent_args(&sys, agent_pid, false);
                                let detected = preferred_known_agent_session_id(
                                    exact,
                                    &agent_mappings,
                                    &detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                    &excluded_agent_session_ids,
                                );
                                remember_detected_agent_session_id(
                                    &mut detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                    &detected,
                                );
                                let previous_same_kind_session =
                                    if previous_agent_kind.as_deref() == Some("grok") {
                                        previous_agent_session_id.clone()
                                    } else {
                                        None
                                    }
                                    .filter(|candidate| {
                                        !excluded_agent_session_ids.contains(candidate)
                                    });
                                let agent_session_id = detected.or(previous_same_kind_session);
                                if let Some(candidate) = agent_session_id.as_ref() {
                                    claimed_agent_session_ids.insert(candidate.clone());
                                }
                                grok_agent_metadata_fields(
                                    agent_session_id,
                                    previous_claude_session_id.clone(),
                                )
                            }
                        },
                        None => preserved_agent_metadata_fields(previous_metadata),
                    };

                    let observed_live_kind = foreground_agent.map(|(kind, _)| {
                        if agent_kind.as_deref().is_some_and(|persisted| {
                            mapping_kind_is_grounded_for_pane(
                                &agent_mappings,
                                &session_id,
                                persisted,
                                kind,
                            )
                        }) {
                            agent_kind.clone().unwrap()
                        } else {
                            kind.display_kind().to_string()
                        }
                    });
                    let live_agent_kind = observe_live_agent_kind(
                        previous_metadata.and_then(|meta| meta.live_agent_kind.as_deref()),
                        observed_live_kind,
                        missing_live_agent_ticks
                            .entry(session_id.clone())
                            .or_default(),
                        &manager.monitor_wake,
                    );
                    let folders = FOLDER_LISTING.get() - folder_before;
                    pass.detection += detection_started.elapsed().saturating_sub(folders);
                    // Agent tools can be the foreground shell; the selected agent
                    // owns working/idle and the stable process timestamp.
                    let status_pid = foreground_agent.map(|(_, pid)| pid).unwrap_or(fg_pid);
                    let status_started_at = sys.process(status_pid).and_then(|process| {
                        process
                            .start_time()
                            .checked_mul(1_000)
                            .and_then(|value| i64::try_from(value).ok())
                    });
                    let (process_status, process_status_at) = reading.process_status(
                        process_name.as_deref(),
                        status_started_at,
                        agent_active,
                    );

                    if foreground_agent.is_none()
                        && process_name.as_deref().is_some_and(is_shell_process)
                    {
                        // Failed descendant detection is not proof the agent is
                        // gone: MSYS bash orphans shebang-script children, so a
                        // live claude can be invisible here. Only drop the
                        // launcher-written mapping when no process anywhere owns
                        // the mapped session id (argv scan from this same tick).
                        if !mapping_owned_by_live_process {
                            owner.publish(|| { let _ = crate::commands::session_mapping::remove_session_mapping_file(&session_id); });
                        }
                    }

                    if let (Some(kind), Some(current_agent_session_id)) =
                        (agent_kind.as_deref(), agent_session_id.as_deref())
                    {
                        if owned_codex.is_none() && should_write_selected_agent_session_mapping(
                            &agent_mappings,
                            &session_id,
                            foreground_agent.map(|(kind, _)| kind),
                            kind,
                            current_agent_session_id,
                        ) {
                            owner.publish(|| write_detected_agent_session_mapping(&session_id, kind, current_agent_session_id));
                        }
                    }

                    // An open CLI record proves identity just like a verified self hook.
                    // A transcript scan can still supply display identity without rewriting saved identity.
                    let canonical_identity = foreground_agent.and_then(|(kind, pid)| {
                        let process = sys.process(pid)?;
                        let hook = owned_codex.clone().or_else(|| identity_snapshot.hook_for_process(kind.display_kind(), pid.as_u32(), process.start_time()));
                        if let Some(hook) = hook { return Some(hooked_identity(&manager, &session_id, hook)); }
                        let (saved_kind, id) = launched_conversation(
                            &manager,
                            &session_id,
                            kind,
                            (pid.as_u32(), process.start_time()),
                            session_id_from_agent_args(&sys, pid, kind == DetectedAgentKind::Codex),
                            |id| conversation_history.abandoned(&session_id, id),
                        )?;
                        Some(crate::pty::manager::TrustedAgentIdentity {
                            kind: saved_kind,
                            session_epoch, session_id: id, agent_pid: pid.as_u32(), agent_started_at: process.start_time(), from_hook: false,
                        })
                    });
                    let agent_session_trusted = canonical_identity.as_ref().is_some_and(|identity|
                        agent_kind.as_deref() == Some(identity.kind.as_str()) && agent_session_id.as_deref() == Some(identity.session_id.as_str()));
                    let metadata = PtyMetadata {
                        session_id: session_id.clone(),
                        session_epoch,
                        cwd: cwd.clone(),
                        git_branch: git_branch.clone(),
                        process_name: process_name.clone(),
                        process_status,
                        process_status_at,
                        last_output_at,
                        agent_active,
                        claude_session_id: claude_session_id.clone(),
                        agent_kind: agent_kind.clone(),
                        live_agent_kind: live_agent_kind.clone(),
                        agent_session_id: agent_session_id.clone(),
                        agent_session_trusted,
                        observed_at: Some(observed_at),
                        agent_pid: foreground_agent.map(|(_, pid)| pid.as_u32()),
                        agent_started_at: foreground_agent.and_then(|(_, pid)| sys.process(pid))
                            .and_then(|process| process.start_time().checked_mul(1_000)),
                    };

                    let process = status_started_at.and_then(|at| u64::try_from(at).ok())
                        .map(|started_at| crate::session_state::ProcessIdentity { pid: status_pid.as_u32(), started_at });
                    reading.publish(
                        &session_state_store, last_metadata.get(&session_id), &metadata,
                        process, observed_at, |done| {
                            owner.publish(|| { let _ = app_handle.emit("pty_work_done", done); });
                        },
                    );
                    let changed = match last_metadata.get(&session_id) {
                        Some(old) => {
                            old.cwd != cwd
                                || old.git_branch != git_branch
                                || old.process_name != process_name
                                || old.process_status != metadata.process_status
                                || old.process_status_at != metadata.process_status_at
                                || old.last_output_at != metadata.last_output_at
                                || old.agent_active != agent_active
                                || old.claude_session_id != claude_session_id
                                || old.live_agent_kind != live_agent_kind
                                || old.agent_kind != agent_kind
                                || old.agent_session_id != agent_session_id
                                || old.agent_session_trusted != agent_session_trusted
                                || old.observed_at != metadata.observed_at
                                || old.agent_started_at != metadata.agent_started_at
                                || old.agent_pid != metadata.agent_pid
                        }
                        None => true,
                    };

                    // Always track last_metadata for work-done detection, even if
                    // not "changed" enough to re-emit pty_metadata.
                    if publish_monitor_observation_checked(&manager, &metadata_store, &owner, identity_snapshot, canonical_identity, metadata.clone(), changed, |meta| { let _ = app_handle.emit("pty_metadata", meta); }) {
                        if let Some(proof) = &owned_codex {
                            let mapping = agent_mappings.get(&session_id);
                            if !mapping.is_some_and(|m| m.hook_confirmed && m.session_id == proof.session_id) {
                                owner.publish(|| {
                                    if let Some(dir) = crate::commands::session_mapping::session_mapping_dir() {
                                        codex_owners::save_mapping(&dir, &session_id, &proof.session_id, mapping);
                                    }
                                });
                            }
                        }
                        if let Some(entered) = continued_codex {
                            codex_owners.continued(&session_id, entered);
                        }
                        let matched = record_conversation(&mut record_conversations, &metadata, found_by_record);
                        if let Some(id) = matched.or_else(|| owned_codex.as_ref().map(|owner| owner.session_id.as_str())) {
                            if let Some(copy) = fork_copy.as_deref() {
                                manager.leave_requested_conversation(&session_id, copy);
                            }
                            let account_id = seat_inputs().tabs()
                                .find(|tab| tab.session_id == session_id)
                                .and_then(|tab| tab.account_id.clone());
                            conversation_history.remember(id, &session_id);
                            bind_record_conversation(seat_hub(), &session_id, account_id, id);
                        }
                        if let Some(pty) = manager.get(&session_id).filter(|pty| pty.session_epoch() == session_epoch) {
                            let pending = unconfirmed_codex(&metadata, &record_conversations);
                            if agent_active && pending.is_none() {
                                pty.stop_watching_codex_input();
                            } else if agent_active || process_name.as_deref().is_some_and(is_shell_process) {
                                pty.watch_codex_input(pending);
                            }
                            pty.wake_monitor_on_enter((!agent_active || pending.is_some()).then_some(&manager.monitor_wake));
                        }
                        if let Some(command) = reading.watch {
                            commands.push((command, owner.shell.clone()));
                        }
                        last_metadata.insert(session_id.clone(), metadata);
                    }
                }
            }

            codex_owners.start(&sys, &manager.monitor_wake);
            // Cleanup dead sessions
            let active_keys: std::collections::HashSet<String> =
                pids.into_iter().map(|(k, _)| k).collect();
            let removed_sessions: Vec<String> = last_metadata
                .keys()
                .filter(|session_id| !active_keys.contains(*session_id))
                .cloned()
                .collect();
            for session_id in removed_sessions {
                if let Some(session_epoch) = session_epochs.get(&session_id).copied() {
                    session_state_store.ingest(
                        session_id,
                        crate::session_state::Evidence::socket_lifecycle(
                            crate::session_state::unix_epoch_millis(),
                            session_epoch,
                            crate::session_state::Lifecycle::Exited,
                        ),
                    );
                }
            }
            last_metadata.retain(|k, _| active_keys.contains(k));
            missing_live_agent_ticks.retain(|k, _| active_keys.contains(k));
            detected_agent_sessions.retain(|k, _| active_keys.contains(k));
            failed_detected_agent_sessions.retain(|k, _| active_keys.contains(k));
            pending_agent_session_switches.retain(|k, _| active_keys.contains(k));
            late_codex_watches.retain(|k, _| active_keys.contains(k));
            record_conversations.retain(|k, _| active_keys.contains(k));
            last_output_evidence_at.retain(|k, _| active_keys.contains(k));
            session_epochs.retain(|k, _| active_keys.contains(k));
            codex_rollout_detector.retain_active(&active_keys);
            let cached: Vec<_> = metadata_store.iter().map(|m| (m.key().clone(), m.session_epoch)).collect();
            for (id, epoch) in cached {
                let current = manager.get(&id); // Keep session -> metadata lock order, as in snapshots.
                if current.as_ref().is_none_or(|s| s.session_epoch() != epoch) {
                    metadata_store.remove_if(&id, |_, m| m.session_epoch == epoch);
                }
            }
            // git_in_flight is *not* pruned for dead sessions here: a request
            // may still be running on a worker thread, and the drain step at
            // the top of the next tick removes the entry once that request's
            // result (or the worker dropping it) comes back, regardless of
            // whether the session is still active.
            git_branch_cwd.retain(|k, _| active_keys.contains(k));
            pass.folder_listing = FOLDER_LISTING.get();
            pass.elapsed = pass_started.elapsed();
            crate::diag::cpu::record_monitor(pass);
        }
    });
}

fn owned_codex_identity(process: CodexProcessIdentity, id: &str) -> crate::pty::manager::TrustedAgentIdentity {
    crate::pty::manager::TrustedAgentIdentity {
        kind: "codex".into(), session_id: id.to_owned(), session_epoch: process.session_epoch,
        agent_pid: process.pid, agent_started_at: process.started_at / 1_000, from_hook: true,
    }
}

type RecordConversations = HashMap<String, (CodexProcessIdentity, String)>;

/// The displayed number can outlive the CLI that wrote the record.
fn matched_record<'a>(
    records: &'a RecordConversations, pane: &str, process: CodexProcessIdentity,
) -> Option<&'a str> {
    let (owner, id) = records.get(pane)?;
    (*owner == process).then_some(id.as_str())
}

fn record_conversation<'a>(
    records: &'a mut RecordConversations,
    meta: &PtyMetadata,
    found: Option<String>,
) -> Option<&'a str> {
    let process = CodexProcessIdentity {
        pid: meta.agent_pid?,
        started_at: meta.agent_started_at?,
        session_epoch: meta.session_epoch,
    };
    if meta.agent_session_trusted || meta.agent_kind.as_deref() != Some("codex") {
        records.remove(&meta.session_id);
        return None;
    }
    if let Some(id) = found {
        records.insert(meta.session_id.clone(), (process, id));
    }
    matched_record(records, &meta.session_id, process).filter(|id| meta.agent_session_id.as_deref() == Some(*id))
}

fn monitor_cwd(current: Option<String>, previous: Option<&str>) -> String {
    current
        .filter(|cwd| !cwd.is_empty())
        .or_else(|| previous.filter(|cwd| !cwd.is_empty()).map(str::to_string))
        .unwrap_or_default()
}

/// Publish absence on the second observation even if output and all other
/// metadata stayed unchanged. Presence is always published immediately.
fn observe_live_agent_kind(
    previous: Option<&str>,
    observed: Option<String>,
    missing_ticks: &mut u8,
    wake: &MonitorWake,
) -> Option<String> {
    if observed.is_some() {
        *missing_ticks = 0;
        return observed;
    }
    *missing_ticks = missing_ticks.saturating_add(1);
    if *missing_ticks < 2 {
        // The second look need not wait for the whole interval.
        if previous.is_some() {
            wake.request();
        }
        previous.map(str::to_string)
    } else {
        None
    }
}

/// The monitor emits status evidence only on a changed process classification.
pub(crate) fn monitor_status_changed(
    previous: Option<&PtyMetadata>,
    process_status: &Option<String>,
) -> bool {
    let status_changed = previous.is_none_or(|old| old.process_status != *process_status);
    status_changed
}

fn unconfirmed_codex(meta: &PtyMetadata, records: &RecordConversations) -> Option<(u32, u64)> {
    if meta.live_agent_kind.as_deref() != Some("codex") || meta.agent_session_trusted {
        return None;
    }
    let process = CodexProcessIdentity {
        pid: meta.agent_pid?, started_at: meta.agent_started_at?, session_epoch: meta.session_epoch,
    };
    matched_record(records, &meta.session_id, process).is_none().then_some((process.pid, process.started_at))
}

struct PendingCodex {
    pane: String,
    folder: String,
    enters: std::collections::VecDeque<u64>,
}

fn check_codex_enters(
    watch: &mut SuccessorWatch, identity: CodexProcessIdentity, pending: &[PendingCodex],
    pane: &str, cwd: &str, sent: Option<CodexSubmission>,
) -> bool {
    let Some(sent) = sent else { return false };
    let folder = normalize_cwd_key(cwd);
    let mut rival = false;
    for other in pending.iter().filter(|other| other.pane != pane && other.folder == folder) {
        rival = true;
        if sent.edited() && other.enters.iter().any(|&at| sent.at.abs_diff(at) <= CodexSubmission::WINDOW_MS) {
            watch.ambiguous_enter = Some((identity, sent.at));
            break;
        }
    }
    rival
}

fn guarded_codex_record(
    watch: &mut SuccessorWatch, identity: CodexProcessIdentity, sent: CodexSubmission,
    now: u64, scan: impl FnOnce() -> HashSet<String>,
) -> Option<String> {
    if sent.waiting_for_enters(now) || watch.ambiguous_enter == Some((identity, sent.at)) { return None; }
    let found = scan();
    if found.len() > 1 { watch.ambiguous_enter = Some((identity, sent.at)); }
    sole_conversation(found)
}

// A short reply can finish between two process sweeps. Check only the PTYs
// still waiting for an id. Allow for the writer flushing its first row late.
fn first_output_due(meta: &PtyMetadata, submitted: u64, output: Option<u64>, now: u64) -> bool {
    if !output.is_some_and(|at| at >= submitted) { return false; }
    let checked = meta.observed_at.unwrap_or_default();
    !meta.last_output_at.is_some_and(|at| at >= submitted)
        || (checked.saturating_sub(submitted) < 2_000 && now.saturating_sub(checked) >= 1_000)
}

pub(super) const FIRST_OUTPUT_CHECK: Duration = Duration::from_millis(500);

// One pending wake per monitor, including input before a PTY's first observation.
#[derive(Default)]
pub(in crate::pty) struct MonitorWake {
    // First and latest due times. A burst must neither starve the first
    // request nor consume an Enter whose process has not had time to start.
    due: Mutex<Option<(Instant, Instant)>>,
    changed: std::sync::Condvar,
}

impl MonitorWake {
    pub(in crate::pty) fn request(&self) {
        let mut due = self.due.lock().unwrap_or_else(|e| e.into_inner());
        let at = Instant::now() + FIRST_OUTPUT_CHECK;
        if let Some((_, latest)) = due.as_mut() {
            *latest = at;
        } else {
            *due = Some((at, at));
            self.changed.notify_one();
        }
    }

    #[cfg(test)]
    pub(super) fn take_request(&self, previous: Option<Instant>) -> Option<Instant> {
        self.due.lock().unwrap().take().map(|(first, last)| sweep_time(first, last, previous))
    }

    fn wait(&self, previous: Option<Instant>, until: Instant) -> bool {
        let mut due = self.due.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let now = Instant::now();
            if let Some((first, latest)) = *due {
                let requested = sweep_time(first, latest, previous);
                if requested <= now {
                    *due = (latest > now).then_some((latest, latest));
                    return true;
                }
            }
            if now >= until { return false; }
            let next = (*due).map_or(until, |(first, latest)| until.min(sweep_time(first, latest, previous)));
            due = self.changed.wait_timeout(due, next - now).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
}

fn sweep_time(first: Instant, latest: Instant, previous: Option<Instant>) -> Instant {
    let at = latest.min(first + FIRST_OUTPUT_CHECK);
    previous.map_or(at, |last| at.max(last + Duration::from_secs(1)))
}

// Losing a PID says nothing about its successor in a pipeline or loop.
pub(super) fn command_recheck_due(
    commands: &[(ProcessId, Arc<ShellActivity>)], elapsed: Duration, interval: Duration,
    mut started_at: impl FnMut(u32) -> Option<u64>,
) -> bool {
    use std::sync::atomic::Ordering::Relaxed;
    let mut due = false;
    for (job, shell) in commands {
        let delay = shell.recheck_secs.load(Relaxed);
        if elapsed >= interval.min(Duration::from_secs(delay.max(1))) && started_at(job.pid) != Some(job.started_at) {
            // Enter resets the delay to zero, even during the OS lookup.
            let next = (2 * delay).min(interval.as_secs());
            let _ = shell.recheck_secs.compare_exchange(delay, next, Relaxed, Relaxed);
            due = true;
        }
    }
    due
}

#[allow(clippy::too_many_arguments)]
fn wait_for_monitor(
    interval: Duration,
    previous: Option<Instant>,
    sampled_at: u64,
    manager: &SessionManager,
    last: &HashMap<String, PtyMetadata>,
    records: &RecordConversations,
    missed: &mut HashMap<String, FailedDetectedAgentCacheEntry>,
    commands: &[(ProcessId, Arc<ShellActivity>)],
    mut started_at: impl FnMut(u32) -> Option<u64>,
) {
    let waiting: Vec<_> = last.values().filter_map(|meta| {
        let process = unconfirmed_codex(meta, records)?;
        Some((meta.clone(), process))
    }).collect();
    let normal = Instant::now() + interval;
    let check_output = waiting.iter().any(|(meta, process)| {
        manager.get(&meta.session_id).is_some_and(|pty| pty.session_epoch() == meta.session_epoch
            && pty.codex_submission(*process).is_some_and(|sent| meta.observed_at.unwrap_or_default().saturating_sub(sent.at) < 2_000
                || sent.waiting_for_enters(sampled_at)
                || meta.last_output_at.is_none_or(|at| at < sent.at)))
    });
    loop {
        let next = if !commands.is_empty() || check_output {
            normal.min(Instant::now() + FIRST_OUTPUT_CHECK)
        } else {
            normal
        };
        let entered = manager.monitor_wake.wait(previous, next);
        let mut due = entered || Instant::now() >= normal
            || command_recheck_due(commands, previous.map_or(interval, |last| last.elapsed()), interval, &mut started_at);
        let now = crate::session_state::unix_epoch_millis();
        if due || check_output {
            for (meta, process) in &waiting {
                let Some(pty) = manager.get(&meta.session_id).filter(|pty| pty.session_epoch() == meta.session_epoch) else { continue };
                let Some(sent) = pty.codex_submission(*process) else { continue };
                let output = pty.last_output_at();
                let window_closed = sent.waiting_for_enters(sampled_at)
                    && !sent.waiting_for_enters(now) && output.is_some_and(|at| at >= sent.at);
                if window_closed || first_output_due(meta, sent.at, output, now) {
                    missed.remove(&meta.session_id);
                    due = true;
                }
            }
        }
        if due && previous.is_none_or(|last| last.elapsed() >= Duration::from_secs(1)) { return; }
    }
}

fn monitor_refresh_interval(frontend_visible: bool) -> Duration {
    Duration::from_secs(if frontend_visible { 10 } else { 20 })
}

#[cfg(test)]
mod tests {
    use super::{monitor_cwd, monitor_refresh_interval, observe_live_agent_kind, MonitorWake};

    #[test]
    fn agy_after_claude_reports_no_claude_conversation() {
        let mut previous = PtyMetadata::unobserved("pane".into());
        previous.agent_kind = Some("claude".into());
        previous.agent_session_id = Some("claude-conversation".into());
        previous.claude_session_id = Some("claude-conversation".into());
        assert_eq!(
            super::super::recordless_agent_metadata_fields(DetectedAgentKind::Antigravity, Some(&previous)),
            (None, None, None)
        );
        assert_eq!(
            super::super::recordless_agent_metadata_fields(DetectedAgentKind::Hermes, Some(&previous)).1,
            previous.agent_session_id
        );
    }
    use crate::pty::monitor::{detection::DetectedAgentKind, PtyMetadata};
    use std::time::Duration;

    #[test]
    fn quiet_review_qx3_real_shell_classifier_and_monitor_emit_gate() {
        use crate::session_state::{Activity, Evidence, MonitorStatus, OutputOrigin, SessionStateStore, UiSessionState, QUIET_AFTER_MS};
        use crate::status_feed::StatusFeed;
        use std::sync::{Arc, atomic::{AtomicU64, Ordering}};
        let output_at = 1_000_100;
        for (shell, alone) in [("zsh", true), ("cmd.exe", true), ("bash", false)] {
            let owner = super::ObservationOwner::new(
                1, "quiet-shell".into(), super::new_metadata_store(), Default::default(),
            );
            let observed = alone.then(super::super::shell::Shell::default);
            owner.shell.observe(observed.as_ref(), false, Some(shell), Some(output_at), output_at);
            let clock = Arc::new(AtomicU64::new(output_at));
            let read_clock = clock.clone();
            let store = SessionStateStore::with_clock(Arc::new(move || read_clock.load(Ordering::SeqCst)));
            let feed = StatusFeed::new(store.clone());
            store.set_change_listener(feed.change_listener());
            let (status, status_at) = super::super::process_status_from_observation(Some(shell), Some(100), false);
            assert_eq!(status.as_deref(), Some("idle"));
            assert_eq!(status_at, Some(100));
            assert!(super::monitor_status_changed(None, &status));
            let mut previous = PtyMetadata::unobserved("quiet-shell".into());
            previous.process_name = Some(shell.into());
            previous.process_status = status;
            store.ingest("quiet-shell", Evidence::monitor_status(output_at - 100, 1, MonitorStatus::Idle, None));
            if let Some(at) = owner.activity_output(Some(output_at)) {
                store.ingest("quiet-shell", Evidence::last_output(at, 1, OutputOrigin::Pty));
            }
            for elapsed in [10_000, 59_999, 60_000, 120_000, 3_600_000] {
                clock.store(output_at + elapsed, Ordering::SeqCst);
                let (observed, _) = super::super::process_status_from_observation(Some(shell), Some(100), false);
                let emit = super::monitor_status_changed(Some(&previous), &observed);
                assert!(!emit, "unchanged real shell classification must not emit monitor Idle");
                if emit {
                    store.ingest("quiet-shell", Evidence::monitor_status(output_at + elapsed, 1, MonitorStatus::Idle, None));
                }
                let snapshot = feed.frontend_snapshot();
                assert_eq!(snapshot.sessions[0].status.ui_state, if !alone && elapsed < QUIET_AFTER_MS { UiSessionState::Working } else { UiSessionState::Idle });
                assert_eq!(store.current_view("quiet-shell").unwrap().activity, if alone { Activity::Idle } else { Activity::Streaming });
                previous.process_status = observed;
            }
            let (working, _) = super::super::process_status_from_observation(Some(shell), Some(100), true);
            assert_eq!(working.as_deref(), Some("working"));
            assert!(super::monitor_status_changed(Some(&previous), &working));
        }
    }

    #[test]
    fn missing_cwd_does_not_block_live_identity_or_scan_unrelated_transcripts() {
        assert_eq!(monitor_cwd(None, Some("/previous")), "/previous");
        assert_eq!(
            monitor_cwd(Some(String::new()), Some("/previous")),
            "/previous"
        );
        assert_eq!(
            monitor_cwd(Some("/current".into()), Some("/previous")),
            "/current"
        );
        let cwd = monitor_cwd(None, None);
        assert!(cwd.is_empty());
        let selected = Some(DetectedAgentKind::Claude);
        assert!(selected.filter(|_| !cwd.is_empty()).is_none());
        assert_eq!(selected.unwrap().display_kind(), "claude");
        let mut missing = 0;
        let wake = MonitorWake::default();
        let held = observe_live_agent_kind(Some("claude"), None, &mut missing, &wake);
        assert_eq!(
            observe_live_agent_kind(held.as_deref(), None, &mut missing, &wake),
            None
        );
    }

    #[test]
    fn two_absent_ticks_clear_live_identity_without_output_or_resume_changes_t6() {
        let mut meta = PtyMetadata::unobserved("pane".into());
        meta.live_agent_kind = Some("claude".into());
        meta.agent_kind = Some("claude".into());
        meta.agent_session_id = Some("restore".into());
        meta.last_output_at = Some(1000);
        let mut missing = 0;
        let wake = MonitorWake::default();
        let first = observe_live_agent_kind(meta.live_agent_kind.as_deref(), None, &mut missing, &wake);
        assert_eq!(first.as_deref(), Some("claude"));
        assert!(wake.take_request(None).is_some(), "the second look comes soon, not after the whole interval");
        meta.live_agent_kind = first;
        let second = observe_live_agent_kind(meta.live_agent_kind.as_deref(), None, &mut missing, &wake);
        assert_ne!(second, meta.live_agent_kind);
        assert_eq!(wake.take_request(None), None);
        meta.live_agent_kind = second;
        let json = serde_json::to_value(&meta).unwrap();
        assert!(json.get("live_agent_kind").unwrap().is_null());
        assert_eq!(json["agent_kind"], "claude");
        assert_eq!(json["agent_session_id"], "restore");
        assert_eq!(meta.last_output_at, Some(1000));
    }

    #[test]
    fn live_presence_resets_absence_confirmation_and_changes_immediately() {
        let mut missing = 0;
        let wake = MonitorWake::default();
        assert_eq!(observe_live_agent_kind(None, None, &mut missing, &wake), None);
        assert_eq!(
            observe_live_agent_kind(None, Some("hermes".into()), &mut missing, &wake).as_deref(),
            Some("hermes")
        );
        assert_eq!(missing, 0);
        assert_eq!(
            observe_live_agent_kind(Some("hermes"), None, &mut missing, &wake).as_deref(),
            Some("hermes")
        );
        assert_eq!(
            observe_live_agent_kind(Some("hermes"), Some("codex".into()), &mut missing, &wake).as_deref(),
            Some("codex")
        );
        assert_eq!(missing, 0);
        assert_eq!(
            observe_live_agent_kind(Some("codex"), None, &mut missing, &wake).as_deref(),
            Some("codex")
        );
        assert_eq!(
            observe_live_agent_kind(Some("codex"), None, &mut missing, &wake),
            None
        );
        for _ in 0..300 {
            assert_eq!(observe_live_agent_kind(None, None, &mut missing, &wake), None);
        }
        assert_eq!(missing, u8::MAX);
    }

    #[test]
    fn unobserved_running_pty_snapshots_have_explicit_null_live_identity() {
        let json = serde_json::to_value(PtyMetadata::unobserved("pty-new".into())).unwrap();
        assert_eq!(json["session_id"], "pty-new");
        assert!(json.get("live_agent_kind").unwrap().is_null());
        assert!(json.get("agent_kind").unwrap().is_null());
    }

    #[test]
    fn an_open_rollout_proves_the_pane_identity_until_a_newer_hook_or_process() {
        use super::super::*;
        let manager = SessionManager::new();
        let store = new_metadata_store();
        manager.install_fixture_owner("pane", 42, Duration::ZERO, store.clone());
        let epoch = manager.session_observation("pane").unwrap().0;
        let process = CodexProcessIdentity { pid: 42, started_at: 11_000, session_epoch: epoch };
        let identity = super::owned_codex_identity(process, "mine");
        let mut meta = PtyMetadata::unobserved("pane".into());
        meta.session_epoch = epoch;
        meta.agent_pid = Some(process.pid);
        meta.agent_started_at = Some(process.started_at);
        meta.agent_kind = Some("codex".into());
        meta.live_agent_kind = meta.agent_kind.clone();
        meta.agent_session_id = Some("mine".into());
        let snapshot = manager.agent_identity_snapshot("pane").unwrap();
        assert!(manager.publish_agent_observation(&snapshot, Some(identity.clone()), meta.clone(), |m| {
            assert!(m.agent_session_trusted);
        }));
        assert_eq!(manager.trusted_agent_identity("pane").as_ref(), Some(&identity));
        let next = manager.agent_identity_snapshot("pane").unwrap();
        assert!(next.hook_for_process("codex", 42, 12).is_none());
        assert_eq!(next.hook_for_process("codex", 42, 11).as_ref(), Some(&identity));
        let mut newer = identity.clone();
        newer.session_id = "next".into();
        manager.remember_hook_identity("pane", newer.clone(), None);
        assert!(!manager.publish_agent_observation(&next, Some(identity), meta, |_| panic!("stale probe")));
        assert_eq!(manager.trusted_agent_identity("pane"), Some(newer));
    }

    #[test]
    fn a_record_found_by_one_codex_does_not_name_its_replacement() {
        let mut records = std::collections::HashMap::new();
        let mut meta = PtyMetadata::unobserved("pane".into());
        meta.agent_kind = Some("codex".into());
        meta.agent_session_id = Some("old".into());
        meta.agent_pid = Some(7);
        meta.agent_started_at = Some(1_000);
        assert_eq!(super::record_conversation(&mut records, &meta, Some("old".into())), Some("old"));
        assert_eq!(super::record_conversation(&mut records, &meta, None), Some("old"));

        // The monitor still displays the previous number while the next CLI is idle.
        meta.agent_pid = Some(8);
        assert_eq!(super::record_conversation(&mut records, &meta, None), None);
        meta.agent_pid = Some(7);
        meta.agent_started_at = Some(12_000);
        assert_eq!(super::record_conversation(&mut records, &meta, None), None);
        meta.agent_session_id = Some("new".into());
        assert_eq!(super::record_conversation(&mut records, &meta, Some("new".into())), Some("new"));
    }

    #[test]
    fn a_launcher_mapping_before_the_first_codex_row_cannot_stop_or_override_the_match() {
        use super::super::*;
        use crate::commands::session_mapping::{read_session_mapping_files_for_ids, write_session_mapping_file_to_dir};
        use crate::session_state::seat_hub::SeatHub;

        let now = crate::session_state::unix_epoch_millis();
        let entered = now - 18_000;
        let started = entered - 39_000;
        let at = |ms| std::time::UNIX_EPOCH + Duration::from_millis(ms);
        for mapped in ["mine", "neighbour"] {
            let dir = tempfile::tempdir().unwrap();
            let roots = [crate::agent_home_roots::RecordRoot {
                origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
            }];
            let pty = crate::pty::session::PtySession::fixture_owner("pane", 42, Duration::ZERO, new_metadata_store());
            let mut meta = PtyMetadata::unobserved("pane".into());
            meta.session_epoch = pty.session_epoch();
            meta.agent_kind = Some("codex".into());
            meta.live_agent_kind = meta.agent_kind.clone();
            meta.agent_pid = Some(42);
            meta.agent_started_at = Some(started);
            let mut records = HashMap::new();
            let mut watch = SuccessorWatch::default();
            let hub = SeatHub::default();
            pty.watch_codex_input(super::unconfirmed_codex(&meta, &records));
            pty.fixture_enter(b"my question\r", entered);
            let row = |payload: serde_json::Value| serde_json::json!({
                "type":"event_msg", "timestamp":chrono::DateTime::from_timestamp_millis(now as i64).unwrap().to_rfc3339(), "payload":payload
            });
            let header = serde_json::json!({"type":"session_meta",
                "payload":{"id":"mine","cwd":"/same/work","source":"cli","originator":"codex-tui"}});
            let begin = row(serde_json::json!({"type":"task_started","started_at":entered / 1000}));
            let path = dir.path().join("rollout-mine.jsonl");
            std::fs::write(&path, format!("{header}\n{begin}\n")).unwrap();
            write_session_mapping_file_to_dir(dir.path(), "pane", "codex", mapped).unwrap();
            let mappings = read_session_mapping_files_for_ids(dir.path(), ["pane"]);
            meta.agent_session_id = Some(mappings["pane"].session_id.clone());
            assert!(super::record_conversation(&mut records, &meta, None).is_none());
            pty.watch_codex_input(super::unconfirmed_codex(&meta, &records));
            let mut search = |meta: &PtyMetadata| {
                let process = super::unconfirmed_codex(meta, &records)?;
                late_codex_search(&mut watch, at(started), at(now), true, pty.codex_submission(process))
                    .and_then(|(floor, sent)| find_codex_record(&roots, "/same/work", Some(floor), true, &HashSet::new(), sent))
            };
            assert_eq!(search(&meta), None);
            let input = row(serde_json::json!({"type":"item_completed",
                "item":{"type":"UserMessage","content":[{"type":"text","text":"my question"}]}}));
            std::fs::write(&path, format!("{header}\n{begin}\n{input}\n")).unwrap();
            let found = search(&meta);
            assert_eq!(found.as_deref(), Some("mine"));
            meta.agent_session_id = codex_pane_conversation(
                None, &mappings, &HashMap::new(), "pane", Pid::from_u32(42), &HashSet::new(), found.clone(),
            );
            let id = super::record_conversation(&mut records, &meta, found).unwrap();
            if should_write_selected_agent_session_mapping(&mappings, "pane", Some(DetectedAgentKind::Codex), "codex", id) {
                write_session_mapping_file_to_dir(dir.path(), "pane", "codex", id).unwrap();
            }
            bind_record_conversation(&hub, "pane", None, id);
            assert_eq!(hub.shown("pane").unwrap().id, "mine");
            assert_eq!(read_session_mapping_files_for_ids(dir.path(), ["pane"])["pane"].session_id, "mine");
            assert!(super::unconfirmed_codex(&meta, &records).is_none());
            assert!(!meta.agent_session_trusted);
        }
    }

    #[test]
    fn edited_codex_input_waits_for_peer_enters_and_retries_on_the_next_turn() {
        use super::super::*;
        use super::{check_codex_enters, guarded_codex_record, PendingCodex};
        use crate::pty::session::PtySession;

        let pty = PtySession::fixture_owner("pane", 42, Duration::ZERO, new_metadata_store());
        let peer = PtySession::fixture_owner("peer", 43, Duration::ZERO, new_metadata_store());
        let identity = CodexProcessIdentity { pid: 42, started_at: 1_000, session_epoch: pty.session_epoch() };
        let process = (identity.pid, identity.started_at);
        pty.watch_codex_input(Some(process));
        pty.fixture_enter(b"first", 9_000);
        pty.fixture_enter(b"\x1b[D", 9_500);
        pty.fixture_enter(b"\r", 10_000);
        let sent = pty.codex_submission(process).unwrap();
        let mut watch = SuccessorWatch::default();
        let one = || HashSet::from(["mine".to_string()]);
        let cwd = "/same/work";
        let pending = |pane: &str, path: &str, enters| PendingCodex {
            pane: pane.to_string(), folder: normalize_cwd_key(path), enters,
        };
        let others = [
            pending("pane", cwd, [10_000].into()),
            pending("other", "/different", [10_000].into()),
            pending("peer", cwd, [4_999, 15_001].into()),
        ];
        assert!(check_codex_enters(&mut watch, identity, &others, "pane", cwd, Some(sent)));
        assert_eq!(guarded_codex_record(&mut watch, identity, sent, 15_000, one), None);
        assert_eq!(guarded_codex_record(&mut watch, identity, sent, 15_001, one).as_deref(), Some("mine"));

        for other_at in [5_000, 15_000] {
            peer.watch_codex_input(Some((43, 1_000)));
            peer.fixture_enter(b"\r", other_at);
            peer.fixture_enter(b"later\r", 15_001);
            let snapshot = [pending("peer", "/same/work/", peer.pending_codex_enters(Some((43, 1_000))).unwrap())];
            peer.stop_watching_codex_input();
            assert!(peer.pending_codex_enters(Some((43, 1_000))).is_none());
            let mut conflict = SuccessorWatch::default();
            check_codex_enters(&mut conflict, identity, &snapshot, "pane", cwd, Some(sent));
            check_codex_enters(&mut conflict, identity, &[], "pane", cwd, Some(sent));
            assert_eq!(guarded_codex_record(&mut conflict, identity, sent, 16_000, one), None);
        }

        let two = || HashSet::from(["mine".into(), "other".into()]);
        assert_eq!(guarded_codex_record(&mut watch, identity, sent, 16_000, two), None);
        assert_eq!(guarded_codex_record(&mut watch, identity, sent, 17_000, one), None);
        pty.fixture_enter(b"next\r", 20_000);
        let next = pty.codex_submission(process).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let roots = [crate::agent_home_roots::RecordRoot {
            origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
        }];
        for (id, text) in [("mine", "next"), ("other", "not mine")] {
            let header = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":cwd,"source":"cli"}});
            let row = |time: &str, msg: &str| serde_json::json!({"type":"event_msg","timestamp":time,
                "payload":{"type":"user_message","message":msg}});
            let first = row("1970-01-01T00:00:10Z", "edited");
            let second = row("1970-01-01T00:00:20Z", text);
            std::fs::write(dir.path().join(format!("rollout-{id}.jsonl")), format!("{header}\n{first}\n{second}\n")).unwrap();
        }
        let found = guarded_codex_record(&mut watch, identity, next, 20_500, || {
            find_codex_records(&roots, cwd, None, true, &HashSet::new(), Some(next))
        });
        assert_eq!(found.as_deref(), Some("mine"));
    }

    #[test]
    fn a_short_first_reply_wakes_the_monitor_before_the_next_visible_or_hidden_sweep() {
        let mut meta = PtyMetadata::unobserved("new".into());
        meta.live_agent_kind = Some("codex".into());
        meta.agent_pid = Some(42);
        meta.agent_started_at = Some(1_000);
        meta.observed_at = Some(41_000);
        meta.last_output_at = Some(40_999);
        let records = super::RecordConversations::new();
        assert_eq!(super::unconfirmed_codex(&meta, &records), Some((42, 1_000)));
        for visible in [true, false] {
            let normal = monitor_refresh_interval(visible);
            let check = super::FIRST_OUTPUT_CHECK.as_millis() as u64;
            let first = (1..=normal.as_millis() as u64 / check)
                .map(|step| 41_000 + step * check)
                .find(|&now| super::first_output_due(&meta, 41_001, Some(41_200), now));
            assert_eq!(first, Some(41_500));
        }
        assert!(!super::first_output_due(&meta, 41_001, Some(41_000), 41_500));
        meta.last_output_at = Some(41_200);
        meta.observed_at = Some(41_500);
        assert!(!super::first_output_due(&meta, 41_001, Some(41_200), 42_000));
        assert!(super::first_output_due(&meta, 41_001, Some(41_200), 42_500));
        meta.observed_at = Some(43_500);
        assert!(!super::first_output_due(&meta, 41_001, Some(44_500), 44_500));
        meta.agent_session_id = Some("known".into());
        assert_eq!(super::unconfirmed_codex(&meta, &records), Some((42, 1_000)));
        meta.agent_session_trusted = true;
        assert!(super::unconfirmed_codex(&meta, &records).is_none());
    }

    #[test]
    fn enter_before_the_first_sweep_wakes_once_even_for_a_hidden_window() {
        use super::super::*;
        let manager = SessionManager::new();
        let start = Instant::now();
        for id in 0..45 {
            manager.install_fixture_owner(&id.to_string(), 1, Duration::ZERO, new_metadata_store());
        }
        let pty = manager.get("44").unwrap();
        pty.fixture_enter(b"typing", 1);
        let due = || *manager.monitor_wake.due.lock().unwrap();
        assert_eq!(due(), None);
        pty.fixture_enter(b"\r", 2);
        let (first, _) = due().unwrap();
        assert!(first >= start + Duration::from_millis(500));
        assert!(first <= Instant::now() + Duration::from_millis(500));
        for _ in 0..10 { pty.fixture_enter(b"\r", 3); }
        assert_eq!(due().unwrap().0, first);
        let next = first + Duration::from_secs(1);
        assert_eq!(super::sweep_time(first, first, Some(first)), next);
        assert_eq!(super::sweep_time(first, next, None), first + Duration::from_millis(500));
        *manager.monitor_wake.due.lock().unwrap() = Some((start, start));
        assert!(manager.monitor_wake.wait(None, start));
        assert_eq!(due(), None);
        pty.wake_monitor_on_enter(None);
        pty.fixture_enter(b"known agent\r", 4);
        assert_eq!(due(), None);
    }

    #[test]
    fn refresh_interval_slows_only_when_frontend_is_hidden() {
        assert_eq!(monitor_refresh_interval(true), Duration::from_secs(10));
        assert_eq!(monitor_refresh_interval(false), Duration::from_secs(20));
    }
}

/// The monitor's identity/metadata publication boundary. Its snapshot predates
/// process inspection so a newer hook cannot be overwritten or suspended.
pub(crate) fn publish_monitor_observation_checked(
    manager: &SessionManager, store: &MetadataStore, owner: &ObservationOwner,
    snapshot: &crate::pty::manager::AgentIdentitySnapshot,
    identity: Option<crate::pty::manager::TrustedAgentIdentity>, metadata: PtyMetadata,
    changed: bool, emit: impl FnOnce(PtyMetadata),
) -> bool {
    let mut applied = false;
    let current = owner.publish(|| {
        applied = manager.publish_agent_observation(snapshot, identity, metadata, |metadata| {
            if changed { store.insert(metadata.session_id.clone(), metadata.clone()); emit(metadata); }
        });
    });
    current && applied
}

#[cfg(test)]
pub(crate) fn publish_monitor_observation(
    manager: &SessionManager, store: &MetadataStore, owner: &ObservationOwner,
    identity: Option<crate::pty::manager::TrustedAgentIdentity>, metadata: PtyMetadata,
    changed: bool, emit: impl FnOnce(PtyMetadata),
) -> bool {
    let Some(snapshot) = manager.agent_identity_snapshot(&metadata.session_id) else { return false; };
    publish_monitor_observation_checked(manager, store, owner, &snapshot, identity, metadata, changed, emit)
}
