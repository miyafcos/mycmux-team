use super::*;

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
        let mut last_output_evidence_at: HashMap<String, u64> = HashMap::new();
        let mut session_epochs: HashMap<String, u64> = HashMap::new();
        let mut codex_rollout_detector = CodexRolloutDetector::new();
        let mut transcript_activity = TranscriptActivityTracker::default();
        let mut conversation_history = ConversationOwnershipHistory::default();
        // `None` until the first report. Seeding this with `Instant::now() - 60s`
        // would panic when mycmux starts within a minute of boot, because the
        // Windows Instant epoch is boot time.
        let mut last_refresh_diagnostic: Option<Instant> = None;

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
            thread::sleep(monitor_refresh_interval(
                frontend_visible.load(std::sync::atomic::Ordering::Acquire),
            ));
            let pass_started = Instant::now();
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
            let process_panes: HashMap<_, _> = pids.iter().filter_map(|(pane, root)| {
                let (_, pid) = find_agent_descendant(&sys, &child_index, Pid::from_u32((*root)?))?;
                Some((pid, pane.clone()))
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
                                snapshot.hook_for_process(kind.display_kind(), pid.as_u32(), process.start_time()).is_some()))));
                }
            }
            let mapped_session_owners = mapped_agent_session_owners(&agent_mappings);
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
                        successor_watches.remove(&session_id);
                        git_branch_cwd.remove(&session_id); codex_rollout_detector.remove(&session_id);
                    }
                    if let Some(output_at) = last_output_at {
                        let previous = last_output_evidence_at
                            .get(&session_id)
                            .copied()
                            .unwrap_or_default();
                        if output_at > previous {
                            session_state_store.ingest(
                                session_id.clone(),
                                crate::session_state::Evidence::last_output(
                                    output_at,
                                    session_epoch,
                                    crate::session_state::OutputOrigin::Pty,
                                ),
                            );
                            last_output_evidence_at.insert(session_id.clone(), output_at);
                        }
                    }
                    let observed_at = crate::session_state::unix_epoch_millis();
                    // Resolve the foreground (deepest child) PID once per tick and
                    // reuse it for both CWD and process-name lookups — each helper
                    // previously re-walked the entire process table on its own.
                    let shell_pid = Pid::from_u32(pid);
                    let detection_started = Instant::now();
                    let fg_pid = deepest_child_pid(&sys, &child_index, shell_pid);
                    let process_name = get_foreground_process_name(&sys, fg_pid);
                    let foreground_agent = find_agent_descendant(&sys, &child_index, shell_pid);
                    pass.detection += detection_started.elapsed();
                    if let Some((_, agent_pid)) = foreground_agent {
                        conversation_history.observe_process(&session_id, agent_pid);
                    }
                    let agent_active = foreground_agent.is_some();
                    if agent_active { owner.publish(|| manager.note_agent_seen(&session_id)); }
                    if let Some((DetectedAgentKind::Codex, agent_pid)) = foreground_agent {
                        if let Some(agent_started_at) = sys.process(agent_pid).and_then(|process| {
                            process.start_time().checked_mul(1_000)
                        }) {
                            let identity = CodexProcessIdentity {
                                pid: agent_pid.as_u32(),
                                started_at: agent_started_at,
                                session_epoch,
                            };
                            // A new conversation is not in the arguments at all, and
                            // its file appears too late for the start time to
                            // identify it.
                            let hook_rollout_id = sys.process(agent_pid).and_then(|process| {
                                identity_snapshot
                                    .hook_for_process(
                                        DetectedAgentKind::Codex.display_kind(),
                                        agent_pid.as_u32(),
                                        process.start_time(),
                                    )
                                    .map(|hook| hook.session_id)
                            });
                            let exact_rollout_id = current_codex_conversation(
                                hook_rollout_id,
                                last_metadata
                                    .get(&session_id)
                                    .filter(|meta| meta.agent_kind.as_deref() == Some("codex"))
                                    .and_then(|meta| meta.agent_session_id.clone()),
                                session_id_from_agent_args(&sys, agent_pid, true),
                                &conversation_history,
                                &session_id,
                            );
                            let started = Instant::now();
                            let folder_before = FOLDER_LISTING.get();
                            let evidence = codex_rollout_detector.poll(
                                &session_id,
                                identity,
                                exact_rollout_id.as_deref(),
                            );
                            let folders = FOLDER_LISTING.get() - folder_before;
                            pass.codex_tracking += started.elapsed().saturating_sub(folders);
                            for item in evidence {
                                session_state_store.ingest(session_id.clone(), item);
                            }
                        }
                    } else {
                        codex_rollout_detector.remove(&session_id);
                    }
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
                            DetectedAgentKind::Codex => {
                                let exact = session_id_from_agent_args(&sys, agent_pid, true)
                                    .filter(|id| !conversation_history.abandoned(&session_id, id));
                                let detected = preferred_known_agent_session_id(
                                    exact,
                                    &agent_mappings,
                                    &detected_agent_sessions,
                                    &session_id,
                                    agent_pid,
                                    kind,
                                    &excluded_agent_session_ids,
                                )
                                .or_else(|| {
                                    detect_agent_session_id_with_negative_ttl(
                                        &mut failed_detected_agent_sessions,
                                        &session_id,
                                        agent_pid,
                                        kind,
                                        || measure_folder_listing(|| {
                                            detect_codex_session_id(
                                                &session_id,
                                                &cwd,
                                                agent_min_created,
                                                &excluded_agent_session_ids,
                                            )
                                        }),
                                    )
                                });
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
                                if let Some(current) = agent_session_id.clone().filter(|_| !hooked) {
                                    let now = std::time::SystemTime::now();
                                    let write = codex_rollout_detector
                                        .rollout_path(&session_id, &current)
                                        .and_then(|path| transcript_activity.last_write_at(&path, now));
                                    let mut others = excluded_agent_session_ids.clone();
                                    others.insert(current.clone());
                                    let selection = follow_codex_successor(
                                        &mut pending_agent_session_switches,
                                        successor_watches.entry(session_id.clone()).or_default(),
                                        &session_id,
                                        agent_pid,
                                        current,
                                        write,
                                        agent_min_created,
                                        now,
                                        another_codex_in_folder(&sys, shell_pid, &cwd),
                                        |floor| measure_folder_listing(|| {
                                            detect_codex_successor_id(&session_id, &cwd, floor, &others)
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
                    let (process_status, process_status_at) = process_status_from_observation(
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
                        let mapping_owned_by_live_process =
                            agent_mappings.get(&session_id).is_some_and(|mapping| {
                                claimed_agent_session_ids.contains(&mapping.session_id)
                            });
                        if !mapping_owned_by_live_process {
                            owner.publish(|| { let _ = crate::commands::session_mapping::remove_session_mapping_file(&session_id); });
                        }
                    }

                    // Detect work→idle transition: previous foreground was a non-shell
                    // process (claude/node/python/…) and current is a shell.
                    // Emit a one-shot "pty_work_done" event so the UI can badge the pane.
                    if let (Some(prev_meta), Some(current)) =
                        (last_metadata.get(&session_id), process_name.as_ref())
                    {
                        if let Some(prev) = prev_meta.process_name.as_ref() {
                            if prev_meta.process_status.as_deref() == Some("working")
                                && process_status.as_deref() == Some("idle")
                            {
                                let evt = PtyWorkDone {
                                    session_id: session_id.clone(),
                                    session_epoch,
                                    prev_process: prev.clone(),
                                    current_process: current.to_string(),
                                };
                                session_state_store.ingest(
                                    session_id.clone(),
                                    crate::session_state::Evidence::work_done(
                                        observed_at,
                                        session_epoch,
                                        prev.clone(),
                                        current.to_string(),
                                    ),
                                );
                                owner.publish(|| { let _ = app_handle.emit("pty_work_done", evt); });
                            }
                        }
                    }

                    if let (Some(kind), Some(current_agent_session_id)) =
                        (agent_kind.as_deref(), agent_session_id.as_deref())
                    {
                        if should_write_selected_agent_session_mapping(
                            &agent_mappings,
                            &session_id,
                            foreground_agent.map(|(kind, _)| kind),
                            kind,
                            current_agent_session_id,
                        ) {
                            owner.publish(|| write_detected_agent_session_mapping(&session_id, kind, current_agent_session_id));
                        }
                    }

                    let status_changed = monitor_status_changed(
                        last_metadata.get(&session_id),
                        &process_status,
                    );
                    if status_changed {
                        let status = match process_status.as_deref() {
                            Some("working") => crate::session_state::MonitorStatus::Working,
                            Some("idle") => crate::session_state::MonitorStatus::Idle,
                            _ => crate::session_state::MonitorStatus::Unknown,
                        };
                        let process = status_started_at.and_then(|started_at| {
                            u64::try_from(started_at).ok().map(|started_at| {
                                crate::session_state::ProcessIdentity {
                                    pid: status_pid.as_u32(),
                                    started_at,
                                }
                            })
                        });
                        session_state_store.ingest(
                            session_id.clone(),
                            crate::session_state::Evidence::monitor_status(
                                observed_at,
                                session_epoch,
                                status,
                                process,
                            ),
                        );
                    }
                    // Persist only the launch request, process argv, or a verified self hook.
                    // A transcript scan can still supply display identity without rewriting saved identity.
                    let canonical_identity = foreground_agent.and_then(|(kind, pid)| {
                        let process = sys.process(pid)?;
                        let hook = identity_snapshot.hook_for_process(kind.display_kind(), pid.as_u32(), process.start_time());
                        if let Some(hook) = hook { return Some(hooked_identity(&manager, &session_id, hook)); }
                        let (saved_kind, id) = launched_conversation(
                            &manager,
                            &session_id,
                            kind,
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
                        last_output_at: last_output_evidence_at.get(&session_id).copied(),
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
                        last_metadata.insert(session_id.clone(), metadata);
                    }
                }
            }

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
) -> Option<String> {
    if observed.is_some() {
        *missing_ticks = 0;
        return observed;
    }
    *missing_ticks = missing_ticks.saturating_add(1);
    if *missing_ticks < 2 {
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

fn monitor_refresh_interval(frontend_visible: bool) -> Duration {
    Duration::from_secs(if frontend_visible { 10 } else { 20 })
}

#[cfg(test)]
mod tests {
    use super::{monitor_cwd, monitor_refresh_interval, observe_live_agent_kind};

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
        for shell in ["zsh", "cmd.exe"] {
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
            store.ingest("quiet-shell", Evidence::last_output(output_at, 1, OutputOrigin::Pty));
            for elapsed in [10_000, 59_999, 60_000, 120_000, 3_600_000] {
                clock.store(output_at + elapsed, Ordering::SeqCst);
                let (observed, _) = super::super::process_status_from_observation(Some(shell), Some(100), false);
                let emit = super::monitor_status_changed(Some(&previous), &observed);
                assert!(!emit, "unchanged real shell classification must not emit monitor Idle");
                if emit {
                    store.ingest("quiet-shell", Evidence::monitor_status(output_at + elapsed, 1, MonitorStatus::Idle, None));
                }
                let snapshot = feed.frontend_snapshot();
                assert_eq!(snapshot.sessions[0].status.ui_state, if elapsed < QUIET_AFTER_MS { UiSessionState::Working } else { UiSessionState::Idle });
                assert_eq!(store.current_view("quiet-shell").unwrap().activity, Activity::Streaming);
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
        let held = observe_live_agent_kind(Some("claude"), None, &mut missing);
        assert_eq!(
            observe_live_agent_kind(held.as_deref(), None, &mut missing),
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
        let first = observe_live_agent_kind(meta.live_agent_kind.as_deref(), None, &mut missing);
        assert_eq!(first.as_deref(), Some("claude"));
        meta.live_agent_kind = first;
        let second = observe_live_agent_kind(meta.live_agent_kind.as_deref(), None, &mut missing);
        assert_ne!(second, meta.live_agent_kind);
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
        assert_eq!(observe_live_agent_kind(None, None, &mut missing), None);
        assert_eq!(
            observe_live_agent_kind(None, Some("hermes".into()), &mut missing).as_deref(),
            Some("hermes")
        );
        assert_eq!(missing, 0);
        assert_eq!(
            observe_live_agent_kind(Some("hermes"), None, &mut missing).as_deref(),
            Some("hermes")
        );
        assert_eq!(
            observe_live_agent_kind(Some("hermes"), Some("codex".into()), &mut missing).as_deref(),
            Some("codex")
        );
        assert_eq!(missing, 0);
        assert_eq!(
            observe_live_agent_kind(Some("codex"), None, &mut missing).as_deref(),
            Some("codex")
        );
        assert_eq!(
            observe_live_agent_kind(Some("codex"), None, &mut missing),
            None
        );
        for _ in 0..300 {
            assert_eq!(observe_live_agent_kind(None, None, &mut missing), None);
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
