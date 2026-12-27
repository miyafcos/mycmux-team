    use super::*;
    use std::time::Duration;

    #[test]
    fn dropped_paths_require_a_single_shell_chain_ending_in_cmd() {
        let pid = Pid::from_u32;
        let names = |id| match id {
            i if i == pid(1) => Some("CMD.EXE"),
            i if i == pid(2) => Some("bash.exe"),
            i if i == pid(3) => Some("conhost.exe"),
            i if i == pid(4) => Some("cmd.exe"),
            _ => None,
        };
        let mut children = HashMap::from([(pid(1), vec![pid(3)])]);
        assert!(cmd_at_prompt(pid(1), &children, names));
        children.insert(pid(1), vec![pid(3), pid(2)]);
        assert!(!cmd_at_prompt(pid(1), &children, names));
        children.insert(pid(2), vec![pid(4)]);
        assert!(cmd_at_prompt(pid(1), &children, names));
        children.insert(pid(1), vec![pid(2), pid(4)]);
        assert!(!cmd_at_prompt(pid(1), &children, names));
        children.insert(pid(1), vec![pid(5)]);
        assert!(!cmd_at_prompt(pid(1), &children, names));
    }

    fn write_jsonl(path: &std::path::Path, lines: &[serde_json::Value]) {
        let contents = lines
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(path, contents).unwrap();
    }

    fn write_no_cwd_jsonl(path: &std::path::Path) {
        write_jsonl(path, &[serde_json::json!({"type": "last-prompt"})]);
    }

    #[test]
    fn codex_process_emits_kind_before_session_id_is_detected() {
        let (agent_kind, agent_session_id, claude_session_id) =
            codex_agent_metadata_fields(None, None);
        let metadata = PtyMetadata {
            session_epoch: 1,
            session_id: "pane-session".to_string(),
            cwd: r"C:\work".to_string(),
            git_branch: None,
            process_name: Some("codex".to_string()),
            process_status: Some("working".to_string()),
            process_status_at: None,
            last_output_at: Some(1_725_000_000_123),
            agent_active: true,
            claude_session_id,
            agent_session_trusted: false,
            observed_at: Some(1_725_000_000_123),
            agent_started_at: Some(1_725_000_000_000),
            agent_pid: Some(101),
            live_agent_kind: agent_kind.clone(),
            agent_kind,
            agent_session_id,
        };

        assert_eq!(metadata.agent_kind.as_deref(), Some("codex"));
        assert!(metadata.agent_session_id.is_none());
        assert_eq!(metadata.last_output_at, Some(1_725_000_000_123));
    }

    #[test]
    fn a_replacement_codex_cannot_inherit_the_launch_between_monitor_passes() {
        let manager = SessionManager::new();
        manager.install_fixture_owner("pane", 0, Duration::ZERO, new_metadata_store());
        manager.remember_requested_conversation("pane", "codex", "old");
        let session_epoch = manager.session_observation("pane").unwrap().0;
        let observe = |pid, started_at, argument: Option<&str>| {
            let snapshot = manager.agent_identity_snapshot("pane").unwrap();
            let identity = launched_conversation(
                &manager, "pane", DetectedAgentKind::Codex, (pid, started_at),
                argument.map(str::to_string), |_| false,
            ).map(|(kind, session_id)| crate::pty::manager::TrustedAgentIdentity {
                kind, session_id, session_epoch, agent_pid: pid, agent_started_at: started_at, from_hook: false,
            });
            let mut metadata = PtyMetadata::unobserved("pane".into());
            metadata.session_epoch = session_epoch;
            metadata.agent_pid = Some(pid);
            metadata.agent_started_at = Some(started_at * 1_000);
            metadata.live_agent_kind = Some("codex".into());
            metadata.agent_kind = Some("codex".into());
            // The previous display ID can linger until the new CLI writes its first record.
            metadata.agent_session_id = Some("old".into());
            assert!(manager.publish_agent_observation(&snapshot, identity, metadata, |_| {}));
            manager.trusted_agent_identity("pane").map(|owner| owner.session_id)
        };
        assert_eq!(observe(7, 10, Some("old")).as_deref(), Some("old"));
        assert_eq!(observe(7, 10, None).as_deref(), Some("old"));
        assert_eq!(observe(8, 10, None), None);
        assert_eq!(observe(8, 10, None), None);
        assert_eq!(observe(7, 11, None), None);
        assert_eq!(observe(7, 11, Some("old")).as_deref(), Some("old"));
    }

    #[test]
    fn a_left_conversation_is_no_longer_the_saved_identity_of_its_process() {
        let manager = crate::pty::manager::SessionManager::new();
        manager.install_fixture_owner("pane", 0, Duration::ZERO, new_metadata_store());
        manager.remember_requested_conversation("pane", "codex", "old");
        let mut history = ConversationOwnershipHistory::default();
        let saved = |history: &mut ConversationOwnershipHistory, pid, argument: Option<&str>| {
            history.observe_process("pane", Pid::from_u32(pid));
            launched_conversation(
                &manager,
                "pane",
                DetectedAgentKind::Codex,
                (pid, 1),
                argument.map(str::to_string),
                |id| history.abandoned("pane", id),
            )
            .map(|(_, id)| id)
        };
        assert_eq!(saved(&mut history, 7, None).as_deref(), Some("old"));
        history.abandon("pane", "old");
        manager.leave_requested_conversation("pane", "old");
        assert_eq!(saved(&mut history, 7, Some("old")), None);
        assert_eq!(saved(&mut history, 7, None), None);
        // A new process is back on it only if its arguments resume it.
        assert_eq!(saved(&mut history, 8, None), None);
        assert_eq!(saved(&mut history, 8, Some("old")).as_deref(), Some("old"));
    }

    #[test]
    fn a_hook_on_another_conversation_ends_the_claim_of_the_launched_one() {
        for kind in [DetectedAgentKind::Codex, DetectedAgentKind::Grok, DetectedAgentKind::Claude] {
            let manager = crate::pty::manager::SessionManager::new();
            manager.install_fixture_owner("pane", 0, Duration::ZERO, new_metadata_store());
            manager.remember_requested_conversation("pane", kind.display_kind(), "a");
            let hook = |id: &str| crate::pty::manager::TrustedAgentIdentity {
                kind: kind.display_kind().to_string(), session_epoch: 0, session_id: id.to_string(),
                agent_pid: 7, agent_started_at: 1, from_hook: true,
            };
            let resumed = |manager: &SessionManager| manager.current_requested_conversation("pane").map(|(_, id)| id);
            assert_eq!(hooked_identity(&manager, "pane", hook("a")).session_id, "a");
            assert_eq!(resumed(&manager).as_deref(), Some("a"));
            // /new: the process ends later, and a new one starts without an ID in its arguments.
            assert_eq!(hooked_identity(&manager, "pane", hook("b")).session_id, "b");
            assert_eq!(resumed(&manager), None);
            assert_eq!(launched_conversation(&manager, "pane", kind, (8, 2), None, |_| false), None);
        }
    }

    #[test]
    fn a_codex_pane_is_on_the_hooked_conversation_then_the_one_it_moved_to() {
        let mut history = ConversationOwnershipHistory::default();
        let id = |value: &str| Some(value.to_string());
        let current = |history: &ConversationOwnershipHistory, hook, previous| {
            current_codex_conversation(hook, previous, id("a"), history, "pane")
        };
        // `codex resume a`, then the hook reports b.
        assert_eq!(current(&history, id("b"), id("a")), id("b"));
        assert_eq!(current(&history, None, id("x")), id("a"));
        history.abandon("pane", "a");
        assert_eq!(current(&history, None, id("b")), id("b"));
        assert_eq!(current(&history, id("c"), id("b")), id("c"));
        // The arguments still name the one that was left.
        assert_eq!(current(&history, None, None), None);
        assert_eq!(current(&history, None, id("a")), None);
    }

    /// Ticks of one hookless pane on "old", at seconds after its launch.
    struct Successor {
        pending: HashMap<String, PendingSessionSwitch>,
        watch: SuccessorWatch,
    }

    impl Successor {
        fn new() -> Self {
            Self { pending: HashMap::new(), watch: SuccessorWatch::default() }
        }

        /// `made` is when the sole other record of the folder was created, and
        /// `quiet` how long "old" has not been written.
        fn tick(&mut self, at: u64, quiet: u64, rival: bool, made: Option<u64>) -> (bool, bool) {
            let time = |seconds| std::time::UNIX_EPOCH + Duration::from_secs(seconds);
            let mut scanned = false;
            let selection = follow_codex_successor(
                &mut self.pending, &mut self.watch, "pane", Pid::from_u32(7), "old".into(),
                Some((time(at - quiet), time(at - quiet))), None, time(at), rival,
                |floor| {
                    scanned = true;
                    made.filter(|made| floor.is_none_or(|floor| time(*made) >= floor))
                        .map(|_| "new".to_string())
                },
            );
            let moved = selection.switched_from.is_some();
            assert_eq!(selection.attribution.unwrap().session_id, if moved { "new" } else { "old" });
            (scanned, moved)
        }
    }

    #[test]
    fn a_hookless_codex_follows_a_sole_successor_seen_twice() {
        let mut pane = Successor::new();
        // Still being written.
        assert_eq!(pane.tick(1_000, 5, false, Some(999)), (false, false));
        assert_eq!(pane.tick(1_010, 15, false, Some(999)), (false, false));
        assert_eq!(pane.tick(1_100, 90, false, Some(1_050)), (true, false));
        assert_eq!(pane.tick(1_110, 100, false, Some(1_050)), (true, true));
        // An empty search rests before the next one.
        let mut pane = Successor::new();
        assert_eq!(pane.tick(1_100, 90, false, None), (true, false));
        assert_eq!(pane.tick(1_110, 100, false, Some(1_105)), (false, false));
        assert_eq!(pane.tick(1_160, 150, false, Some(1_105)), (true, false));
        assert_eq!(pane.tick(1_170, 160, false, Some(1_105)), (true, true));
    }

    #[test]
    fn a_record_made_beside_another_codex_is_not_followed_after_it_exits() {
        let mut pane = Successor::new();
        // It comes and goes, here while "old" is still being written.
        assert_eq!(pane.tick(1_000, 5, true, Some(999)), (false, false));
        assert_eq!(pane.tick(1_100, 105, true, Some(999)), (false, false));
        // Its last record was made between two ticks.
        assert_eq!(pane.tick(1_110, 115, false, Some(1_105)), (true, false));
        assert_eq!(pane.tick(1_180, 185, false, Some(1_105)), (true, false));
        // A /new of this pane after that is followed.
        assert_eq!(pane.tick(1_250, 255, false, Some(1_200)), (true, false));
        assert_eq!(pane.tick(1_260, 265, false, Some(1_200)), (true, true));
    }

    #[test]
    fn grok_mapping_matches_the_detected_grok_process() {
        let mapping = AgentSessionMapping {
            hook_confirmed: false,
            agent_kind: Some("grok".to_string()),
            session_id: "grok-session".to_string(),
        };
        assert!(mapping_matches_detected_agent_kind(&mapping, DetectedAgentKind::Grok));
    }

    #[test]
    fn process_status_timestamp_uses_the_stable_os_process_start_time() {
        let (status, status_at) =
            process_status_from_observation(Some("codex.exe"), Some(100), true);
        assert_eq!(status.as_deref(), Some("working"));
        assert_eq!(status_at, Some(100));

        let (idle_status, idle_at) =
            process_status_from_observation(Some("pwsh.exe"), Some(300), false);
        assert_eq!(idle_status.as_deref(), Some("idle"));
        assert_eq!(idle_at, Some(300));

        assert_eq!(process_status_from_observation(None, None, false), (None, None));
    }

    #[test]
    fn live_codex_and_shell_observations_both_produce_process_status() {
        for (process_name, expected_status) in
            [("codex.exe", "working"), ("pwsh.exe", "idle")]
        {
            let (status, status_at) =
                process_status_from_observation(Some(process_name), Some(500), process_name == "codex.exe");
            assert_eq!(status.as_deref(), Some(expected_status));
            assert_eq!(status_at, Some(500));
        }
    }

    #[test]
    fn fresh_monitors_do_not_replace_process_start_times_with_poll_times() {
        for index in 0..33 {
            let process_started_at = 1_000 + index;
            let first = process_status_from_observation(
                Some("codex.exe"),
                Some(process_started_at),
                true,
            );
            let after_restart = process_status_from_observation(
                Some("codex.exe"),
                Some(process_started_at),
                true,
            );
            let (status, status_at) = first;
            assert_eq!(status.as_deref(), Some("working"));
            assert_eq!(status_at, Some(process_started_at));
            assert_eq!(after_restart.1, status_at);
        }
    }

    fn write_claude_jsonl(path: &std::path::Path, cwd: &str) {
        write_jsonl(
            path,
            &[
                serde_json::json!({"type": "last-prompt"}),
                serde_json::json!({"type": "mode", "mode": "default"}),
                serde_json::json!({"type": "permission-mode", "permissionMode": "default"}),
                serde_json::json!({"type": "user", "cwd": cwd, "sessionId": "sid"}),
            ],
        );
    }

    fn wait_for_distinct_mtime() {
        std::thread::sleep(Duration::from_millis(25));
    }

    /// Default for the cases that predate rollover handling: every transcript
    /// the pane is pinned to is still being written, so nothing may move.
    fn never_stale(_agent_kind: &str, _session_id: &str) -> bool {
        false
    }

    #[test]
    fn detect_claude_session_id_in_dir_uses_matching_cwd_not_newest() {
        let dir = tempfile::tempdir().unwrap();
        write_claude_jsonl(
            &dir.path().join("matching-session.jsonl"),
            r"C:\Users\example\work",
        );
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &dir.path().join("newer-other-cwd.jsonl"),
            r"C:\Users\example\other",
        );

        assert_eq!(
            detect_claude_session_id_in_dir(
                dir.path(),
                r"C:/Users/example/work",
                None,
                &HashSet::new(),
            )
            .as_deref(),
            Some("matching-session")
        );
    }

    #[test]
    fn detect_claude_codex_session_id_in_dir_falls_back_to_newest_when_no_cwd_is_readable() {
        let dir = tempfile::tempdir().unwrap();
        write_no_cwd_jsonl(&dir.path().join("older-session.jsonl"));
        wait_for_distinct_mtime();
        write_no_cwd_jsonl(&dir.path().join("newer-session.jsonl"));

        assert_eq!(
            detect_claude_codex_session_id_in_dir(
                dir.path(),
                r"C:\Users\example\work",
                None,
                &HashSet::new(),
            )
            .as_deref(),
            Some("newer-session")
        );
    }

    #[test]
    fn detect_claude_session_id_in_dir_returns_none_when_readable_cwds_do_not_match() {
        let dir = tempfile::tempdir().unwrap();
        write_claude_jsonl(
            &dir.path().join("first-session.jsonl"),
            r"C:\Users\example\one",
        );
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &dir.path().join("second-session.jsonl"),
            r"C:\Users\example\two",
        );

        assert_eq!(
            detect_claude_session_id_in_dir(
                dir.path(),
                r"C:\Users\example\three",
                None,
                &HashSet::new(),
            ),
            None
        );
    }

    #[test]
    fn detect_claude_session_id_in_dir_skips_claimed_newest_candidate() {
        let dir = tempfile::tempdir().unwrap();
        write_claude_jsonl(
            &dir.path().join("older-unclaimed.jsonl"),
            r"C:\Users\example\work",
        );
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &dir.path().join("newer-claimed.jsonl"),
            r"C:\Users\example\work",
        );
        let excluded = HashSet::from(["newer-claimed".to_string()]);

        assert_eq!(
            detect_claude_session_id_in_dir(dir.path(), r"C:\Users\example\work", None, &excluded,)
                .as_deref(),
            Some("older-unclaimed")
        );
    }

    #[test]
    fn claude_process_uses_claude_codex_mapping_authoritatively() {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        write_claude_jsonl(
            &claude_dir.join("plain-dir-session.jsonl"),
            r"C:\Users\example\work",
        );
        write_claude_jsonl(
            &claude_codex_dir.join("codex-dir-session.jsonl"),
            r"C:\Users\example\work",
        );
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude-codex".to_string()),
                session_id: "mapped-session".to_string(),
            },
        )]);
        let excluded = HashSet::new();
        let exact = Some("exact-session".to_string());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            never_stale,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude-codex",
                "mapped-session".to_string(),
            ))
        );
    }

    #[test]
    fn claude_process_falls_back_to_claude_codex_project_dir() {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        write_claude_jsonl(
            &claude_codex_dir.join("codex-dir-session.jsonl"),
            r"C:\Users\example\work",
        );
        let excluded = HashSet::from(["codex-dir-session".to_string()]);
        let detection_exclusions =
            detection_exclusions_for_exact_session(&excluded, Some("codex-dir-session"));

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            None,
            Some("codex-dir-session".to_string()),
            None,
            None,
            None,
            &excluded,
            never_stale,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &detection_exclusions,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude-codex",
                "codex-dir-session".to_string(),
            ))
        );
    }

    #[test]
    fn claude_process_preserves_previous_claude_codex_identity() {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        let excluded = HashSet::new();

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            None,
            None,
            None,
            Some("claude-codex"),
            Some("previous-codex-session".to_string()),
            &excluded,
            never_stale,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude-codex",
                "previous-codex-session".to_string(),
            ))
        );
    }

    #[test]
    fn plain_claude_session_wins_when_both_project_dirs_match() {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        write_claude_jsonl(
            &claude_dir.join("plain-dir-session.jsonl"),
            r"C:\Users\example\work",
        );
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &claude_codex_dir.join("newer-codex-dir-session.jsonl"),
            r"C:\Users\example\work",
        );
        let excluded = HashSet::new();

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            None,
            None,
            None,
            None,
            None,
            &excluded,
            never_stale,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "plain-dir-session".to_string(),
            ))
        );
    }

    #[test]
    fn plain_claude_exact_session_wins_over_stale_plain_mapping() {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        write_claude_jsonl(
            &claude_dir.join("exact-session.jsonl"),
            r"C:\Users\example\work",
        );
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude".to_string()),
                session_id: "stale-mapped-session".to_string(),
            },
        )]);
        let excluded = HashSet::from(["exact-session".to_string()]);
        let exact = Some("exact-session".to_string());
        let detection_exclusions =
            detection_exclusions_for_exact_session(&excluded, exact.as_deref());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            never_stale,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &detection_exclusions,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "exact-session".to_string(),
            ))
        );
    }

    #[test]
    fn cached_agent_session_id_is_reserved_from_another_same_cwd_pane() {
        let dir = tempfile::tempdir().unwrap();
        write_claude_jsonl(
            &dir.path().join("older-pane-session.jsonl"),
            r"C:\Users\example\work",
        );
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &dir.path().join("newer-owner-session.jsonl"),
            r"C:\Users\example\work",
        );
        let mut cache = HashMap::from([(
            "owner-pane".to_string(),
            DetectedAgentCacheEntry {
                agent_pid: Pid::from_u32(101),
                agent_kind: DetectedAgentKind::Claude,
                session_id: "newer-owner-session".to_string(),
            },
        )]);
        let owners = reserve_cached_agent_session_ids(&mut cache, &HashSet::new());
        let excluded = agent_session_id_exclusions_for_pane(
            &HashSet::new(),
            &owners,
            &HashMap::new(),
            "second-pane",
        );

        assert_eq!(
            detect_claude_session_id_in_dir(dir.path(), r"C:\Users\example\work", None, &excluded,)
                .as_deref(),
            Some("older-pane-session")
        );
    }

    #[test]
    fn cached_agent_session_id_remains_adoptable_by_its_owner() {
        let agent_pid = Pid::from_u32(101);
        let mut cache = HashMap::from([(
            "owner-pane".to_string(),
            DetectedAgentCacheEntry {
                agent_pid,
                agent_kind: DetectedAgentKind::Claude,
                session_id: "owner-session".to_string(),
            },
        )]);
        let owners = reserve_cached_agent_session_ids(&mut cache, &HashSet::new());
        let excluded = agent_session_id_exclusions_for_pane(
            &HashSet::new(),
            &owners,
            &HashMap::new(),
            "owner-pane",
        );
        let adopted = cached_detected_agent_session_id(
            &cache,
            "owner-pane",
            agent_pid,
            DetectedAgentKind::Claude,
        )
        .filter(|candidate| !excluded.contains(candidate));

        assert_eq!(adopted.as_deref(), Some("owner-session"));
    }

    #[test]
    fn pane_mapping_prevents_cross_pane_marker_overwrite_with_empty_cache() {
        let pane_a_session = "db723e1e-618b-4566-802c-c9486f7701b7";
        let pane_b_session = "b15c0d1c-e7ae-4d8a-beeb-39dbc5437dac";
        let mappings = HashMap::from([
            (
                "pane-a".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: pane_a_session.to_string(),
                },
            ),
            (
                "pane-b".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: pane_b_session.to_string(),
                },
            ),
        ]);
        let mapped_owners = mapped_agent_session_owners(&mappings);
        let excluded = agent_session_id_exclusions_for_pane(
            &HashSet::new(),
            &HashMap::new(),
            &mapped_owners,
            "pane-a",
        );

        let detected = preferred_known_agent_session_id(
            None,
            &mappings,
            &HashMap::new(),
            "pane-a",
            Pid::from_u32(101),
            DetectedAgentKind::Claude,
            &excluded,
        )
        // This is the same-CWD newest-file result that caused the live overwrite.
        .or_else(|| (!excluded.contains(pane_b_session)).then(|| pane_b_session.to_string()));

        assert!(excluded.contains(pane_b_session));
        assert!(!excluded.contains(pane_a_session));
        assert_eq!(detected.as_deref(), Some(pane_a_session));
        assert!(mapping_matches_agent_session(
            &mappings,
            "pane-a",
            "claude",
            pane_a_session,
        ));
        assert!(!mapping_matches_agent_session(
            &mappings,
            "pane-a",
            "claude",
            pane_b_session,
        ));
        assert!(!should_write_agent_session_mapping(
            &mappings,
            "pane-a",
            "claude",
            pane_a_session,
        ));
        assert!(should_write_agent_session_mapping(
            &mappings,
            "pane-a",
            "claude",
            pane_b_session,
        ));
    }

    #[test]
    fn duplicate_mapping_is_contested_until_one_owner_is_repaired() {
        let duplicate = "b15c0d1c-e7ae-4d8a-beeb-39dbc5437dac";
        let mappings = HashMap::from([
            (
                "pane-a".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: duplicate.to_string(),
                },
            ),
            (
                "pane-b".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: duplicate.to_string(),
                },
            ),
        ]);
        let mapped_owners = mapped_agent_session_owners(&mappings);

        for pane in ["pane-a", "pane-b"] {
            let excluded = agent_session_id_exclusions_for_pane(
                &HashSet::new(),
                &HashMap::new(),
                &mapped_owners,
                pane,
            );
            assert!(excluded.contains(duplicate));
            assert_eq!(
                mapped_agent_session_id_for_pane(
                    &mappings,
                    pane,
                    DetectedAgentKind::Claude,
                    &excluded,
                ),
                None
            );
        }
    }

    #[test]
    fn explicit_claim_supersedes_another_panes_cached_reservation() {
        let explicit_session = "explicit-session".to_string();
        let explicit_claims = HashSet::from([explicit_session.clone()]);
        let mut cache = HashMap::from([(
            "cached-pane".to_string(),
            DetectedAgentCacheEntry {
                agent_pid: Pid::from_u32(101),
                agent_kind: DetectedAgentKind::Claude,
                session_id: explicit_session.clone(),
            },
        )]);

        let owners = reserve_cached_agent_session_ids(&mut cache, &explicit_claims);
        let excluded = agent_session_id_exclusions_for_pane(
            &explicit_claims,
            &owners,
            &HashMap::new(),
            "cached-pane",
        );

        assert!(!cache.contains_key("cached-pane"));
        assert!(!owners.contains_key(&explicit_session));
        assert!(excluded.contains(&explicit_session));
    }

    #[test]
    fn session_id_from_args_ignores_resume_source_when_forking() {
        let source = "24680000-0000-4000-8000-000000000001";
        let args = vec![
            "claude".to_string(),
            "--resume".to_string(),
            source.to_string(),
            "--fork-session".to_string(),
        ];

        assert_eq!(session_id_from_args(&args, false), None);
    }

    #[test]
    fn session_id_from_args_keeps_exact_non_fork_ids() {
        let session = "24680000-0000-4000-8000-000000000002";
        let args = vec![
            "claude".to_string(),
            "--session-id".to_string(),
            session.to_string(),
        ];

        assert_eq!(session_id_from_args(&args, false).as_deref(), Some(session));
    }

    fn claude_family_dirs() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let claude_dir = root.path().join("claude");
        let claude_codex_dir = root.path().join("claude-codex");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&claude_codex_dir).unwrap();
        (root, claude_dir, claude_codex_dir)
    }

    #[test]
    fn rollover_moves_the_pane_when_the_pinned_transcript_stopped_growing() {
        // The live defect: the pane was launched with `--session-id <pinned>`,
        // the CLI rolled over to a new id mid-run, and both the mapping file and
        // argv kept pointing at the transcript that stopped being written.
        let (_root, claude_dir, claude_codex_dir) = claude_family_dirs();
        write_claude_jsonl(&claude_dir.join("pinned-session.jsonl"), r"C:\Users\example\work");
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &claude_dir.join("successor-session.jsonl"),
            r"C:\Users\example\work",
        );
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude".to_string()),
                session_id: "pinned-session".to_string(),
            },
        )]);
        let excluded = HashSet::new();
        let exact = Some("pinned-session".to_string());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            |_kind, session_id| session_id == "pinned-session",
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "successor-session".to_string(),
            ))
        );
    }

    #[test]
    fn a_live_pinned_transcript_is_never_re_detected() {
        // Negative case for the rollover path: while the mapped transcript is
        // still being written the pane must keep its id and the successor scan
        // must not even run.
        let (_root, claude_dir, claude_codex_dir) = claude_family_dirs();
        write_claude_jsonl(&claude_dir.join("pinned-session.jsonl"), r"C:\Users\example\work");
        wait_for_distinct_mtime();
        write_claude_jsonl(
            &claude_dir.join("newer-session.jsonl"),
            r"C:\Users\example\work",
        );
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude".to_string()),
                session_id: "pinned-session".to_string(),
            },
        )]);
        let excluded = HashSet::new();
        let exact = Some("pinned-session".to_string());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );
        let detected_ran = std::cell::Cell::new(false);

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            never_stale,
            || {
                detected_ran.set(true);
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert!(!detected_ran.get());
        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "pinned-session".to_string(),
            ))
        );
    }

    #[test]
    fn rollover_never_adopts_a_session_another_pane_owns() {
        // Same cwd, two panes. Pane A's transcript is silent and pane B's is the
        // newest file in the directory, but B's id is mapped to B, so the
        // successor scan must not hand it to A.
        let (_root, claude_dir, claude_codex_dir) = claude_family_dirs();
        write_claude_jsonl(&claude_dir.join("pane-a-session.jsonl"), r"C:\Users\example\work");
        wait_for_distinct_mtime();
        write_claude_jsonl(&claude_dir.join("pane-b-session.jsonl"), r"C:\Users\example\work");
        let mappings = HashMap::from([
            (
                "pane-a".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: "pane-a-session".to_string(),
                },
            ),
            (
                "pane-b".to_string(),
                AgentSessionMapping {
            hook_confirmed: false,
                    agent_kind: Some("claude".to_string()),
                    session_id: "pane-b-session".to_string(),
                },
            ),
        ]);
        let mapped_owners = mapped_agent_session_owners(&mappings);
        let excluded = agent_session_id_exclusions_for_pane(
            &HashSet::new(),
            &HashMap::new(),
            &mapped_owners,
            "pane-a",
        );
        assert!(excluded.contains("pane-b-session"));
        let exact = Some("pane-a-session".to_string());
        let detection_exclusions =
            detection_exclusions_for_exact_session(&excluded, exact.as_deref());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            |_kind, _session_id| true,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &detection_exclusions,
                )
            },
        );

        let attribution = attribution.unwrap();
        assert_ne!(attribution.session_id, "pane-b-session");
        assert_eq!(attribution.session_id, "pane-a-session");
    }

    #[test]
    fn a_silent_pin_survives_when_no_successor_exists() {
        // Giving up on the id would blank the pane's chat column; a frozen
        // transcript is still better than none.
        let (_root, claude_dir, claude_codex_dir) = claude_family_dirs();
        let excluded = HashSet::new();
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude".to_string()),
                session_id: "pinned-session".to_string(),
            },
        )]);
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            None,
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            None,
            None,
            None,
            None,
            &excluded,
            |_kind, _session_id| true,
            || {
                detect_claude_family_session_id_in_dirs(
                    &claude_dir,
                    &claude_codex_dir,
                    r"C:\Users\example\work",
                    None,
                    &excluded,
                )
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "pinned-session".to_string(),
            ))
        );
    }

    #[test]
    fn a_confirmed_mapping_survives_a_frozen_argv_id() {
        // The tick after a rollover was applied: argv still carries the old id
        // forever, so it must not drag the pane back to the frozen transcript.
        let excluded = HashSet::new();
        let mappings = HashMap::from([(
            "pane-a".to_string(),
            AgentSessionMapping {
            hook_confirmed: false,
                agent_kind: Some("claude".to_string()),
                session_id: "successor-session".to_string(),
            },
        )]);
        let exact = Some("pinned-session".to_string());
        let mapped = mapped_agent_session_attribution_for_pane(
            &mappings,
            "pane-a",
            DetectedAgentKind::Claude,
            &excluded,
            exact.as_deref(),
        );

        let attribution = select_claude_process_attribution(
            DetectedAgentKind::Claude,
            mapped,
            exact,
            None,
            None,
            None,
            &excluded,
            |_kind, session_id| session_id == "pinned-session",
            || -> Option<AgentSessionAttribution> {
                panic!("a live mapping must not trigger a successor scan")
            },
        );

        assert_eq!(
            attribution,
            Some(AgentSessionAttribution::new(
                "claude",
                "successor-session".to_string(),
            ))
        );
    }

    #[test]
    fn a_session_switch_needs_two_identical_observations() {
        let mut pending = HashMap::new();
        let agent_pid = Pid::from_u32(404);
        let pinned = AgentSessionAttribution::new("claude", "pinned-session".to_string());
        let successor = AgentSessionAttribution::new("claude", "successor-session".to_string());

        let first = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            agent_pid,
            Some(&pinned),
            Some(successor.clone()),
        );
        assert_eq!(first.attribution, Some(pinned.clone()));
        assert_eq!(first.switched_from, None);
        assert!(pending.contains_key("pane-a"));

        let second = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            agent_pid,
            Some(&pinned),
            Some(successor.clone()),
        );
        assert_eq!(second.attribution, Some(successor));
        assert_eq!(second.switched_from.as_deref(), Some("pinned-session"));
        assert!(!pending.contains_key("pane-a"));
    }

    #[test]
    fn an_unclaimed_neighbour_session_is_dropped_before_the_switch_lands() {
        // Tick 1 sees another lane's brand-new transcript before that lane has
        // claimed it. Tick 2 the owner has claimed it, so the proposal reverts
        // to the pinned id and the pane never moves.
        let mut pending = HashMap::new();
        let agent_pid = Pid::from_u32(404);
        let pinned = AgentSessionAttribution::new("claude", "pinned-session".to_string());
        let neighbour = AgentSessionAttribution::new("claude", "neighbour-session".to_string());

        let first = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            agent_pid,
            Some(&pinned),
            Some(neighbour),
        );
        assert_eq!(first.attribution, Some(pinned.clone()));

        let second = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            agent_pid,
            Some(&pinned),
            Some(pinned.clone()),
        );
        assert_eq!(second.attribution, Some(pinned));
        assert_eq!(second.switched_from, None);
        assert!(!pending.contains_key("pane-a"));
    }

    #[test]
    fn a_restarted_agent_process_does_not_confirm_an_older_proposal() {
        let mut pending = HashMap::new();
        let pinned = AgentSessionAttribution::new("claude", "pinned-session".to_string());
        let successor = AgentSessionAttribution::new("claude", "successor-session".to_string());

        confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            Pid::from_u32(404),
            Some(&pinned),
            Some(successor.clone()),
        );
        let after_restart = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            Pid::from_u32(505),
            Some(&pinned),
            Some(successor),
        );

        assert_eq!(after_restart.attribution, Some(pinned));
        assert_eq!(after_restart.switched_from, None);
    }

    #[test]
    fn a_pane_without_a_pin_switches_without_confirmation() {
        let mut pending = HashMap::new();
        let detected = AgentSessionAttribution::new("claude", "detected-session".to_string());

        let selection = confirm_agent_session_switch(
            &mut pending,
            "pane-a",
            Pid::from_u32(404),
            None,
            Some(detected.clone()),
        );

        assert_eq!(selection.attribution, Some(detected));
        assert_eq!(selection.switched_from, None);
        assert!(pending.is_empty());
    }

    #[test]
    fn a_transcript_is_silent_only_after_the_grace_period() {
        let now = std::time::SystemTime::now();
        assert!(!transcript_is_silent(None, now));
        assert!(!transcript_is_silent(Some(now), now));
        assert!(!transcript_is_silent(
            now.checked_sub(AGENT_TRANSCRIPT_SILENCE_GRACE / 2),
            now
        ));
        assert!(transcript_is_silent(
            now.checked_sub(AGENT_TRANSCRIPT_SILENCE_GRACE),
            now
        ));
        assert!(transcript_is_silent(
            now.checked_sub(AGENT_TRANSCRIPT_SILENCE_GRACE * 10),
            now
        ));
    }

    #[test]
    fn the_successor_scan_floor_never_drops_below_the_agent_start() {
        let now = std::time::SystemTime::now();
        let agent_started = now.checked_sub(Duration::from_secs(3_600)).unwrap();
        let pinned_last_write = now.checked_sub(Duration::from_secs(600)).unwrap();

        assert_eq!(successor_scan_floor(Some(agent_started), None), Some(agent_started));
        assert_eq!(successor_scan_floor(None, None), None);
        assert_eq!(
            successor_scan_floor(None, Some(pinned_last_write)),
            pinned_last_write.checked_sub(SUCCESSOR_CREATION_SLACK)
        );
        // The pinned transcript went silent long after the agent started, so the
        // floor rises to that moment: a file created while the pinned
        // conversation was alive cannot be its continuation.
        assert_eq!(
            successor_scan_floor(Some(agent_started), Some(pinned_last_write)),
            pinned_last_write.checked_sub(SUCCESSOR_CREATION_SLACK)
        );
        // A transcript that fell silent before the process started (a resume
        // handing over yesterday's id) must not lower the floor.
        let stale_last_write = now.checked_sub(Duration::from_secs(86_400)).unwrap();
        assert_eq!(
            successor_scan_floor(Some(agent_started), Some(stale_last_write)),
            Some(agent_started)
        );
    }

    #[test]
    fn the_successor_scan_floor_excludes_older_transcripts_from_the_scan() {
        let (_root, claude_dir, claude_codex_dir) = claude_family_dirs();
        write_claude_jsonl(&claude_dir.join("older-session.jsonl"), r"C:\Users\example\work");
        let floor = std::time::SystemTime::now()
            .checked_add(Duration::from_secs(60))
            .unwrap();

        assert_eq!(
            detect_claude_family_session_id_in_dirs(
                &claude_dir,
                &claude_codex_dir,
                r"C:\Users\example\work",
                Some(floor),
                &HashSet::new(),
            ),
            None
        );
    }

    #[test]
    fn transcript_paths_reject_ids_that_could_escape_the_project_dir() {
        assert!(claude_family_transcript_path("claude", r"C:\work", "..\\..\\etc").is_none());
        assert!(claude_family_transcript_path("claude", r"C:\work", "not-a-uuid").is_none());
        assert!(claude_family_transcript_path(
            "codex",
            r"C:\work",
            "24680000-0000-4000-8000-000000000002"
        )
        .is_none());
        let claude = claude_family_transcript_path(
            "claude",
            r"C:\work",
            "24680000-0000-4000-8000-000000000002",
        )
        .unwrap();
        assert!(claude.ends_with("24680000-0000-4000-8000-000000000002.jsonl"));
        assert!(claude.to_string_lossy().contains("C--work"));
        let claude_codex = claude_family_transcript_path(
            "claude-codex",
            r"C:\work",
            "24680000-0000-4000-8000-000000000002",
        )
        .unwrap();
        assert!(claude_codex.to_string_lossy().contains("claude-codex"));
    }

    #[test]
    fn hook_observe_updates_mapping_survives_monitor_ticks_and_rebinds_livebrief() {
        use crate::agent_state::{HookService, Provider};
        use crate::commands::session_mapping::{read_session_mapping_files_for_ids, write_session_mapping_file_to_dir};
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        for (kind, provider, detected_kind) in [
            ("claude", Provider::Claude, DetectedAgentKind::Claude),
            ("claude-codex", Provider::Claude, DetectedAgentKind::Claude),
            ("claude-codex", Provider::Claude, DetectedAgentKind::ClaudeCodex),
            ("codex", Provider::Codex, DetectedAgentKind::Codex),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let pty = "terminal-hook-test";
            write_session_mapping_file_to_dir(dir.path(), pty, kind, "old-session").unwrap();
            let service = HookService::for_mapping_test(Some(dir.path().to_path_buf()));
            let grant = runtime.block_on(service.issue_capability(pty.into(), provider, Some("layout-pane".into()))).unwrap();
            crate::livebrief::hook_tests::assert_hook_rebind(kind, pty, || {
                let response = runtime.block_on(service.handle_hook(1, grant.hook_cap, "hook.observe".into(), serde_json::json!({
                    "provider": provider.as_str(), "event_kind":"turn_active", "provider_session_id":"new-session",
                    "provider_turn_id":"turn-new", "source_event_id":"source-new", "sender_pid": 1,
                })));
                assert!(response.ok, "{:?}", response.reason);
                let mut pending = HashMap::new();
                for _ in 0..2 {
                    let mappings = read_session_mapping_files_for_ids(dir.path(), [pty]);
                    assert!(mappings[pty].hook_confirmed);
                    let chosen = if detected_kind == DetectedAgentKind::Codex {
                        preferred_known_agent_session_id(Some("old-session".into()), &mappings, &HashMap::new(),
                            pty, Pid::from_u32(1), detected_kind, &HashSet::new()).unwrap()
                    } else {
                        let mapped = mapped_agent_session_attribution_for_pane(&mappings, pty, detected_kind,
                            &HashSet::new(), Some("old-session"));
                        let candidate = select_claude_process_attribution(detected_kind, mapped.clone(), Some("old-session".into()),
                            Some("old-session".into()), Some(kind), Some("old-session".into()), &HashSet::new(),
                            |_, _| panic!("hook provenance must bypass silence heuristics"),
                            || panic!("hook provenance must bypass transcript scans"));
                        confirm_agent_session_switch(&mut pending, pty, Pid::from_u32(1), mapped.as_ref(), candidate)
                            .attribution.unwrap().session_id
                    };
                    assert_eq!(chosen, "new-session");
                    // A tick already in flight before hook.observe can still try this write.
                    write_session_mapping_file_to_dir(dir.path(), pty, kind, "old-session").unwrap();
                    assert_eq!(read_session_mapping_files_for_ids(dir.path(), [pty])[pty].session_id, "new-session");
                }
                assert!(!dir.path().join("layout-pane.txt").exists());
                read_session_mapping_files_for_ids(dir.path(), [pty]).remove(pty).unwrap()
            });
        }
    }
    #[test]
    fn si_t2_no_hook_scan_must_not_adopt_sdk_cli_job() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("job.jsonl"),
            r#"{"type":"user","entrypoint":"sdk-cli","cwd":"/shared","message":{"content":"job"}}"#).unwrap();
        assert_eq!(detect_claude_session_id_in_dir(directory.path(), "/shared", None, &HashSet::new()), None);
    }

    #[test]
    fn si_t2_verified_self_clear_switches_immediately_once() {
        let a = AgentSessionAttribution::new("claude", "a".into());
        let mappings = HashMap::from([("pane-a".to_string(), AgentSessionMapping {
            agent_kind: Some("claude".into()), session_id: "b".into(), hook_confirmed: true,
        })]);
        let b = mapped_agent_session_attribution_for_pane(&mappings, "pane-a", DetectedAgentKind::Claude, &HashSet::new(), None).unwrap();
        let mut pending = HashMap::new();
        let selected = confirm_agent_session_switch(&mut pending, "pane-a", Pid::from_u32(20), Some(&a), Some(b.clone()));
        assert_eq!(selected.switched_from.as_deref(), Some("a"));
        assert_eq!(selected.attribution.as_ref().unwrap().session_id, "b");
        for _ in 0..30 {
            let selected = confirm_agent_session_switch(&mut pending, "pane-a", Pid::from_u32(20), Some(&b), Some(b.clone()));
            assert!(selected.switched_from.is_none());
        }
    }

    #[test]
    fn si_t2_g_ownership_history_survives_pane_and_external_process_exit() {
        let mut history = ConversationOwnershipHistory::default();
        history.remember("conversation-b", "pane-b");
        history.remember("external-c", "process:20");
        for _ in 0..30 {
            let exclusions = history.exclusions("pane-a");
            assert!(exclusions.contains("conversation-b"));
            assert!(exclusions.contains("external-c"));
        }
        assert!(!history.exclusions("pane-b").contains("conversation-b"));
        history.abandon("pane-a", "conversation-a");
        assert!(history.exclusions("pane-a").contains("conversation-a"));
    }

    #[test]
    fn si_t2_a_and_c_self_hook_never_scans_and_clear_has_one_rollover_in_30_polls() {
        let mut pending = HashMap::new();
        let mut previous = AgentSessionAttribution::verified("claude", "conversation-a".into());
        let mut rollovers = 0;
        for expected in ["conversation-a", "conversation-b"] {
            for _ in 0..30 {
                let own = AgentSessionAttribution::verified("claude", expected.into());
                let selected = select_claude_process_attribution(DetectedAgentKind::Claude, Some(own),
                    Some("conversation-a".into()), Some("conversation-a".into()), Some("claude"),
                    Some(previous.session_id.clone()), &HashSet::new(),
                    |_, _| panic!("self-hook pane cannot read another transcript's silence"),
                    || panic!("SDK X and external CLI Y must not even be scanned"));
                let confirmed = confirm_agent_session_switch(&mut pending, "pane-a", Pid::from_u32(20), Some(&previous), selected);
                rollovers += usize::from(confirmed.switched_from.is_some());
                previous = confirmed.attribution.unwrap();
                assert_eq!(previous.session_id, expected);
            }
            assert_eq!(rollovers, usize::from(expected == "conversation-b"));
        }
    }

    #[test]
    fn si_t2_d_and_g_recorded_unhooked_neighbors_cannot_be_adopted_after_exit() {
        let directory = tempfile::tempdir().unwrap();
        let a = "182bd150-9bfa-4ef8-beff-ed63fa24b143";
        let b = "3af0998c-dd4d-4e21-a304-4160a6c8f715";
        let x = "0e6370c8-8839-431b-a3ca-8bf05d343e87";
        let mut history = ConversationOwnershipHistory::default();
        history.remember(b, "pane-b");
        history.remember(b, "process:outside-mycmux");
        std::fs::write(directory.path().join(format!("{b}.jsonl")),
            r#"{"type":"user","entrypoint":"cli","cwd":"/shared","message":{"content":"synthetic"}}"#).unwrap();
        std::fs::write(directory.path().join(format!("{x}.jsonl")),
            r#"{"type":"user","entrypoint":"sdk-cli","cwd":"/shared","message":{"content":"synthetic"}}"#).unwrap();
        let mut pending = HashMap::new();
        let pinned = AgentSessionAttribution::new("claude", a.into());
        for _ in 0..30 {
            // Neither live owner nor live process remains; history still excludes B.
            let excluded = history.exclusions("pane-a");
            let selected = select_claude_process_attribution(DetectedAgentKind::Claude, None,
                Some(a.into()), None, Some("claude"), Some(a.into()), &excluded, |_, _| true,
                || detect_claude_session_id_in_dir(directory.path(), "/shared", None, &excluded)
                    .map(|id| AgentSessionAttribution::new("claude", id)));
            let confirmed = confirm_agent_session_switch(&mut pending, "pane-a", Pid::from_u32(20), Some(&pinned), selected);
            assert_eq!(confirmed.attribution.unwrap().session_id, a);
            assert!(confirmed.switched_from.is_none());
        }
        // History is a scan exclusion, never an explicit resume refusal.
        let selected = select_claude_process_attribution(DetectedAgentKind::Claude, None,
            Some(b.into()), None, Some("claude"), None, &HashSet::new(), |_, _| false, || None).unwrap();
        assert_eq!(selected.session_id, b);
    }
