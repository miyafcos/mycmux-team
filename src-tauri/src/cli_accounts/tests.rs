use super::*;
use super::{claude::ClaudePaths, codex::CodexPaths, json_splice::*};
use std::fs;
use tempfile::tempdir;

const CLAUDE_JSON: &str = include_str!("fixtures/claude_json_sample.json");
const CREDS: &str = include_str!("fixtures/claude_credentials_sample.json");
const CODEX: &str = include_str!("fixtures/codex_auth_sample.json");
const GROK: &str = include_str!("fixtures/grok_auth_sample.json");

fn fixture_owner(token: &str) -> Option<TokenOwner> {
    Some(TokenOwner { account_uuid: match token {
        "synthetic-access-b" => "claude-account-b",
        "synthetic-access-other" => "other",
        _ => "claude-account-a",
    }.into(), email: None, organization_uuid: None })
}

#[test]
fn splice_replaces_only_target_member() {
    let (s, e) = find_top_level_member(CLAUDE_JSON, "oauthAccount")
        .unwrap()
        .unwrap();
    let out =
        replace_top_level_member(CLAUDE_JSON, "oauthAccount", r#"{"accountUuid":"b"}"#).unwrap();
    assert_eq!(&out[..s], &CLAUDE_JSON[..s]);
    assert_eq!(
        &out[out.len() - (CLAUDE_JSON.len() - e)..],
        &CLAUDE_JSON[e..]
    );
}
#[test]
fn splice_inserts_when_key_absent() {
    assert_eq!(
        replace_top_level_member("{}", "x", "1").unwrap(),
        r#"{"x":1}"#
    );
    assert_eq!(
        replace_top_level_member(r#"{"a":1}"#, "x", "true").unwrap(),
        r#"{"x":true,"a":1}"#
    );
}
#[test]
fn splice_ignores_nested_key_of_same_name() {
    let v = extract_top_level_member(CLAUDE_JSON, "oauthAccount")
        .unwrap()
        .unwrap();
    assert!(v.contains("claude-account-a"));
}
#[test]
fn splice_rejects_invalid_json() {
    assert!(replace_top_level_member("{", "x", "1").is_err());
    assert!(replace_top_level_member("{}", "x", "{").is_err());
}
#[test]
fn splice_handles_escaped_quotes_and_unicode() {
    let t = r#"{"name":"\"日本語\"","oauthAccount":{"x":1}}"#;
    assert!(replace_top_level_member(t, "oauthAccount", r#"{"x":2}"#)
        .unwrap()
        .contains("日本語"));
}
#[test]
fn codex_identity_from_id_token() {
    let d = tempdir().unwrap();
    let p = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&p.auth, CODEX).unwrap();
    let x = codex::read_live_identity(&p);
    assert_eq!(x.email.as_deref(), Some("codex@example.test"));
    assert_eq!(x.identity_key.as_deref(), Some("codex-account-a"));
    assert_eq!(x.plan.as_deref(), Some("pro"));
}
#[test]
fn codex_identity_survives_expired_id_token() {
    let d = tempdir().unwrap();
    let p = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&p.auth, CODEX).unwrap();
    assert!(codex::read_live_identity(&p).present);
}
#[test]
fn codex_identity_rejects_malformed_jwt() {
    for s in ["one", "a.!.c", "a.e30.c.d"] {
        assert!(codex::decode_id_token_claims(s).is_err());
    }
}
#[test]
fn grok_identity_reads_fixture_and_tier() {
    let d = tempdir().unwrap();
    let paths = grok::GrokPaths { auth: d.path().join("auth.json"), lock: d.path().join("auth.json.lock") };
    fs::write(&paths.auth, GROK).unwrap();
    let live = grok::read_live_identity(&paths);
    assert_eq!(live.email.as_deref(), Some("grok@example.test"));
    assert_eq!(live.identity_key.as_deref(), Some("grok-user-a"));
    assert_eq!(live.plan.as_deref(), Some("supergrok"));
    fs::write(&paths.auth, "{}").unwrap();
    let logged_out = grok::read_live_identity(&paths);
    assert!(!logged_out.present);
    assert!(logged_out.error.is_none());
}
#[test]
fn claude_identity_and_relogin() {
    let d = tempdir().unwrap();
    let p = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("c.json"),
        claude_json: d.path().join("x.json"),
    };
    fs::write(&p.credentials, CREDS).unwrap();
    fs::write(&p.claude_json, CLAUDE_JSON).unwrap();
    assert_eq!(
        claude::read_live_identity(&p).email.as_deref(),
        Some("a@example.test")
    );
    assert!(!claude::needs_relogin(CREDS));
    assert!(claude::needs_relogin(
        r#"{"claudeAiOauth":{"refreshTokenExpiresAt":1}}"#
    ));
    assert!(claude::needs_relogin("not-json"));
    assert!(claude::needs_relogin(r#"{"claudeAiOauth":{}}"#));
}
#[test]
fn registry_round_trip_and_defaults() {
    let d = tempdir().unwrap();
    let mut f = registry::CliAccountsFile::default();
    let p = CliAccountProfile {
        id: "claude-12345678".into(),
        provider: CliProvider::Claude,
        label: "a".into(),
        email: None,
        identity_key: "a".into(),
        plan: None,
        org_name: None,
        captured_at: "x".into(),
        last_switched_at: None,
        needs_relogin: false,
        refresh_rejected_at: None,
        foreign_token_owner: None,
    };
    registry::upsert_by_identity_key(&mut f, p);
    registry::save(d.path(), &f).unwrap();
    assert_eq!(registry::load(d.path()).unwrap().profiles.len(), 1);
    fs::write(d.path().join("cli_accounts.json"), "{}").unwrap();
    assert!(registry::load(d.path()).unwrap().profiles.is_empty());
}

#[test]
fn registry_loads_legacy_profile_without_refresh_rejection() {
    let d = tempdir().unwrap();
    fs::write(
        d.path().join("cli_accounts.json"),
        r#"{
  "version": 1,
  "profiles": [{
    "id": "claude-legacy",
    "provider": "claude",
    "label": "legacy",
    "identity_key": "legacy-account",
    "captured_at": "2026-08-08T00:00:00Z",
    "needs_relogin": false
  }],
  "active": {}
}"#,
    )
    .unwrap();

    let file = registry::load(d.path()).unwrap();
    assert!(file.profiles[0].refresh_rejected_at.is_none());
    assert!(file.profiles[0].foreign_token_owner.is_none());
    registry::save(d.path(), &file).unwrap();
    assert!(!fs::read_to_string(d.path().join("cli_accounts.json"))
        .unwrap()
        .contains("refresh_rejected_at"));
}
#[test]
fn backup_rotation_keeps_ten_newest() {
    let d = tempdir().unwrap();
    let live = d.path().join("live.json");
    fs::write(&live, "x").unwrap();
    for n in 0..11 {
        let p = d
            .path()
            .join("cli_account_backups")
            .join(format!("20260101T000000.{n:03}Z-00000000"));
        fs::create_dir_all(p).unwrap();
    }
    let unrelated = d.path().join("cli_account_backups").join("keep-user-data");
    fs::create_dir_all(&unrelated).unwrap();
    snapshot::backup_live_files(d.path(), &[&live]).unwrap();
    assert_eq!(
        fs::read_dir(d.path().join("cli_account_backups"))
            .unwrap()
            .count(),
        11
    );
    assert!(unrelated.is_dir());
}
#[test]
fn snapshot_round_trip_is_byte_identical() {
    let d = tempdir().unwrap();
    let s = snapshot::StoredSnapshot::Codex(snapshot::CodexSnapshot {
        version: 1,
        provider: CliProvider::Codex,
        captured_at: "x".into(),
        auth_text: CODEX.into(),
    });
    snapshot::save(d.path(), "codex-12345678", &s).unwrap();
    match snapshot::load(d.path(), "codex-12345678").unwrap() {
        snapshot::StoredSnapshot::Codex(x) => assert_eq!(x.auth_text, CODEX),
        _ => panic!(),
    }
}

#[test]
fn grok_snapshot_round_trip_is_distinct_from_codex() {
    let d = tempdir().unwrap();
    let stored = snapshot::StoredSnapshot::Grok(snapshot::GrokSnapshot {
        version: 1,
        provider: CliProvider::Grok,
        captured_at: "x".into(),
        grok_auth_text: GROK.into(),
    });
    let wire = serde_json::to_string(&stored).unwrap();
    assert!(wire.contains("grok_auth_text"));
    assert!(!wire.contains("\"auth_text\""));
    let decoded: snapshot::StoredSnapshot = serde_json::from_str(&wire).unwrap();
    match decoded {
        snapshot::StoredSnapshot::Grok(value) => assert_eq!(value.grok_auth_text, GROK),
        _ => panic!("grok snapshot must not deserialize as codex"),
    }
    snapshot::save(d.path(), "grok-12345678", &stored).unwrap();
    assert!(matches!(snapshot::load(d.path(), "grok-12345678").unwrap(), snapshot::StoredSnapshot::Grok(_)));
}

#[test]
fn legacy_registry_without_grok_pointer_loads() {
    let d = tempdir().unwrap();
    fs::write(d.path().join("cli_accounts.json"), r#"{"active":{"claude":"claude-a","codex":null}}"#).unwrap();
    let file = registry::load(d.path()).unwrap();
    assert_eq!(file.active.claude.as_deref(), Some("claude-a"));
    assert!(file.active.grok.is_none());
}

#[test]
fn snapshot_paths_reject_traversal_and_non_owned_ids() {
    let d = tempdir().unwrap();
    let stored = snapshot::StoredSnapshot::Codex(snapshot::CodexSnapshot {
        version: 1,
        provider: CliProvider::Codex,
        captured_at: "x".into(),
        auth_text: CODEX.into(),
    });
    for id in [
        "../codex-outside",
        "..\\codex-outside",
        "C:\\codex-outside",
        "foreign-id",
    ] {
        assert_eq!(
            snapshot::save(d.path(), id, &stored),
            Err(ERR_SNAPSHOT_INVALID.to_string())
        );
        assert!(snapshot::load(d.path(), id).is_err());
        assert!(snapshot::remove(d.path(), id).is_err());
    }
}

#[test]
fn orphan_metadata_rejects_provider_or_prefix_mismatch() {
    let stored = snapshot::StoredSnapshot::Codex(snapshot::CodexSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        auth_text: CODEX.into(),
    });
    assert!(snapshot::metadata_for_orphan("unregistered-codex-x", &stored).is_err());

    let stored = snapshot::StoredSnapshot::Codex(snapshot::CodexSnapshot {
        version: 1,
        provider: CliProvider::Codex,
        captured_at: "x".into(),
        auth_text: CODEX.into(),
    });
    assert!(snapshot::metadata_for_orphan("unregistered-claude-x", &stored).is_err());
}
#[test]
fn switch_flow_end_to_end_in_tempdir() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let first = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let changed = CLAUDE_JSON
        .replace("claude-account-a", "claude-account-b")
        .replace("a@example.test", "b@example.test");
    fs::write(&cp.claude_json, &changed).unwrap();
    fs::write(&cp.credentials, CREDS.replace("synthetic-access", "synthetic-access-b")).unwrap();
    let second = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    fs::write(&cp.credentials, CREDS).unwrap();
    switch_account(d.path(), &cp, &xp, CliProvider::Claude, &second.id, &fixture_owner).unwrap();
    assert!(fs::read_to_string(&cp.claude_json)
        .unwrap()
        .contains("claude-account-b"));
    assert!(snapshot::load(d.path(), &first.id).is_ok());
    assert!(d.path().join("cli_account_backups").is_dir());
}

#[test]
fn switch_persists_live_rejection_clear_before_target_validation() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let first = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let changed = CLAUDE_JSON
        .replace("claude-account-a", "claude-account-b")
        .replace("a@example.test", "b@example.test");
    fs::write(&cp.claude_json, &changed).unwrap();
    fs::write(&cp.credentials, CREDS.replace("synthetic-access", "synthetic-access-b")).unwrap();
    let second = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    record_refresh_rejection(d.path(), &first.id, "2026-08-09T00:00:00Z".into()).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(
        snapshot::snapshot_dir(d.path()).join(format!("{}.json", second.id)),
        "{}",
    )
    .unwrap();

    let result = switch_account(d.path(), &cp, &xp, CliProvider::Claude, &second.id, &fixture_owner);
    assert!(matches!(
        result,
        Err(ref error) if error == ERR_SNAPSHOT_UNAVAILABLE
    ));
    let saved = registry::load(d.path()).unwrap();
    assert!(saved
        .profiles
        .iter()
        .find(|profile| profile.id == first.id)
        .unwrap()
        .refresh_rejected_at
        .is_none());
}

#[test]
fn update_snapshot_tokens_rejects_stale_refresh_token() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let profile = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let path = snapshot::snapshot_dir(d.path()).join(format!("{}.json", profile.id));
    let before = fs::read(&path).unwrap();
    assert_eq!(
        update_snapshot_tokens(
            d.path(),
            &profile.id,
            CliProvider::Claude,
            "synthetic-stale-refresh",
            |text| Ok(text.replace("synthetic-access", "synthetic-next-access")),
        ),
        Ok(SnapshotUpdate::Conflict)
    );
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn refreshed_snapshot_still_restores_byte_exact() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let first = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let changed = CLAUDE_JSON
        .replace("claude-account-a", "claude-account-b")
        .replace("a@example.test", "b@example.test");
    fs::write(&cp.claude_json, &changed).unwrap();
    fs::write(&cp.credentials, CREDS.replace("synthetic-access", "synthetic-access-b")).unwrap();
    let second = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let expected = CREDS
        .replace("synthetic-access", "synthetic-refreshed-access")
        .replace("synthetic-refresh", "synthetic-refreshed-refresh");
    assert_eq!(
        update_snapshot_tokens(
            d.path(),
            &second.id,
            CliProvider::Claude,
            "synthetic-refresh",
            |_| Ok(expected.clone()),
        ),
        Ok(SnapshotUpdate::Applied)
    );
    // The chained replace above also rewrites the "synthetic-refresh" prefix
    // inside the new access token, so name the owner of the access token the
    // refreshed credentials actually carry instead of guessing its spelling.
    let refreshed_access = token_owner::claude_access_token(&expected).unwrap();
    let owner_of_refreshed = |token: &str| {
        if token == refreshed_access {
            Some(TokenOwner { account_uuid: "claude-account-b".into(), email: None, organization_uuid: None })
        } else {
            fixture_owner(token)
        }
    };
    switch_account(d.path(), &cp, &xp, CliProvider::Claude, &second.id, &owner_of_refreshed).unwrap();
    assert_eq!(fs::read(&cp.credentials).unwrap(), expected.as_bytes());
    assert_eq!(
        claude::read_live_identity(&cp).identity_key.as_deref(),
        Some(second.identity_key.as_str())
    );
    assert!(snapshot::load(d.path(), &first.id).is_ok());
}
#[test]
fn switch_writes_orphan_snapshot_for_unregistered_live_login() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let target = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let changed = CLAUDE_JSON.replace("claude-account-a", "other");
    fs::write(&cp.claude_json, changed).unwrap();
    fs::write(&cp.credentials, CREDS.replace("synthetic-access", "synthetic-access-other")).unwrap();
    switch_account(d.path(), &cp, &xp, CliProvider::Claude, &target.id, &fixture_owner).unwrap();
    assert!(fs::read_dir(d.path().join("cli_account_snapshots"))
        .unwrap()
        .flatten()
        .any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("unregistered-claude-")));
}

fn test_profile(id: &str) -> CliAccountProfile {
    CliAccountProfile {
        id: id.into(),
        provider: CliProvider::Claude,
        label: "original".into(),
        email: Some("person@example.test".into()),
        identity_key: "identity".into(),
        plan: Some("pro".into()),
        org_name: Some("org".into()),
        captured_at: "captured".into(),
        last_switched_at: Some("switched".into()),
        needs_relogin: true,
        refresh_rejected_at: None,
        foreign_token_owner: None,
    }
}
#[test]
fn remove_resolved_deletes_snapshot_and_clears_active_pointer() {
    let d = tempdir().unwrap();
    let profile = test_profile("claude-12345678");
    let mut file = registry::CliAccountsFile::default();
    registry::upsert_by_identity_key(&mut file, profile.clone());
    registry::set_active(&mut file, CliProvider::Claude, Some(profile.id.clone()));
    registry::save(d.path(), &file).unwrap();
    let stored = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        credentials_text: CREDS.into(),
        oauth_account_text: CLAUDE_JSON.into(),
    });
    snapshot::save(d.path(), &profile.id, &stored).unwrap();
    remove_resolved(d.path(), &profile.id).unwrap();
    let saved = registry::load(d.path()).unwrap();
    assert!(saved.profiles.is_empty());
    assert!(saved.active.claude.is_none());
    assert!(!snapshot::snapshot_dir(d.path())
        .join(format!("{}.json", profile.id))
        .exists());
}
/// Registry + snapshot for one account, with no live login files on disk.
fn rescue_fixture(dir: &Path, id: &str, identity: &str) -> CliAccountProfile {
    let mut profile = test_profile(id);
    profile.identity_key = identity.into();
    let mut file = registry::CliAccountsFile::default();
    registry::upsert_by_identity_key(&mut file, profile.clone());
    registry::set_active(&mut file, CliProvider::Claude, Some(profile.id.clone()));
    registry::save(dir, &file).unwrap();
    let stored = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        credentials_text: CREDS.into(),
        oauth_account_text: r#"{"accountUuid":"claude-account-a","emailAddress":"a@example.test","organizationName":"Example Org"}"#.into(),
    });
    snapshot::save(dir, &profile.id, &stored).unwrap();
    profile
}

fn archived_snapshot(dir: &Path, id: &str) -> std::path::PathBuf {
    let profile = rescue_fixture(dir, id, "claude-account-a");
    let live = snapshot::snapshot_dir(dir).join(format!("{}.json", profile.id));
    let archive =
        snapshot::snapshot_dir(dir).join(format!("{}.rejected-20260810.json", profile.id));
    fs::rename(live, &archive).unwrap();
    let mut file = registry::load(dir).unwrap();
    assert!(registry::remove_profile(&mut file, &profile.id));
    registry::save(dir, &file).unwrap();
    archive
}

#[test]
fn list_rejected_keeps_only_the_newest_archive_per_id() {
    let d = tempdir().unwrap();
    let old = archived_snapshot(d.path(), "claude-12345678");
    let old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&old)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(old_time))
        .unwrap();
    let profile = rescue_fixture(d.path(), "claude-12345678", "claude-account-a");
    let live = snapshot::snapshot_dir(d.path()).join(format!("{}.json", profile.id));
    let latest =
        snapshot::snapshot_dir(d.path()).join(format!("{}.rejected-20260810-2.json", profile.id));
    fs::rename(live, &latest).unwrap();
    let mut file = registry::load(d.path()).unwrap();
    assert!(registry::remove_profile(&mut file, &profile.id));
    registry::save(d.path(), &file).unwrap();

    assert_eq!(
        snapshot::list_rejected(d.path()).unwrap(),
        vec![(profile.id, latest)]
    );
}

#[test]
fn rescue_restores_a_rejected_snapshot() {
    let d = tempdir().unwrap();
    let archive = archived_snapshot(d.path(), "claude-12345678");
    assert_eq!(
        snapshot::list_rejected(d.path()).unwrap(),
        vec![("claude-12345678".into(), archive.clone())]
    );
    let restored = rescue_rejected_snapshots(d.path()).unwrap();

    assert_eq!(restored, vec!["claude-12345678"]);
    let saved = registry::load(d.path()).unwrap();
    assert_eq!(saved.profiles.len(), 1);
    assert!(saved.profiles[0].needs_relogin);
    assert!(saved.profiles[0].refresh_rejected_at.is_some());
    assert!(snapshot::snapshot_dir(d.path())
        .join("claude-12345678.json")
        .is_file());
    assert!(!archive.exists());
}

#[test]
fn rescue_skips_when_a_live_snapshot_exists() {
    let d = tempdir().unwrap();
    let archive = archived_snapshot(d.path(), "claude-12345678");
    let stored: snapshot::StoredSnapshot =
        serde_json::from_str(&fs::read_to_string(&archive).unwrap()).unwrap();
    snapshot::save(d.path(), "claude-12345678", &stored).unwrap();

    assert!(rescue_rejected_snapshots(d.path()).unwrap().is_empty());
    assert!(registry::load(d.path()).unwrap().profiles.is_empty());
    assert!(archive.is_file());
}

#[test]
fn rescue_skips_a_duplicate_identity() {
    let d = tempdir().unwrap();
    let archive = archived_snapshot(d.path(), "claude-12345678");
    let mut duplicate = test_profile("claude-87654321");
    duplicate.identity_key = "claude-account-a".into();
    let mut file = registry::CliAccountsFile::default();
    registry::upsert_by_identity_key(&mut file, duplicate);
    registry::save(d.path(), &file).unwrap();

    assert!(rescue_rejected_snapshots(d.path()).unwrap().is_empty());
    assert_eq!(registry::load(d.path()).unwrap().profiles.len(), 1);
    assert!(archive.is_file());
}

#[test]
fn rename_resolved_changes_only_label() {
    let d = tempdir().unwrap();
    let mut profile = test_profile("claude-12345678");
    profile.refresh_rejected_at = Some("2026-08-09T00:00:00Z".into());
    let mut file = registry::CliAccountsFile::default();
    registry::upsert_by_identity_key(&mut file, profile.clone());
    registry::save(d.path(), &file).unwrap();
    let renamed = rename_resolved(d.path(), &profile.id, "renamed".into()).unwrap();
    assert_eq!(renamed.label, "renamed");
    assert_eq!(renamed.id, profile.id);
    assert_eq!(renamed.email, profile.email);
    assert_eq!(renamed.identity_key, profile.identity_key);
    assert_eq!(renamed.plan, profile.plan);
    assert_eq!(renamed.org_name, profile.org_name);
    assert_eq!(renamed.captured_at, profile.captured_at);
    assert_eq!(renamed.last_switched_at, profile.last_switched_at);
    assert_eq!(renamed.needs_relogin, profile.needs_relogin);
    assert_eq!(renamed.refresh_rejected_at, profile.refresh_rejected_at);
}

#[test]
fn list_recomputes_relogin_without_rewriting_registry() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let profile = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    let stored = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        credentials_text: r#"{"claudeAiOauth":{"refreshTokenExpiresAt":1}}"#.into(),
        oauth_account_text: r#"{"accountUuid":"claude-account-a"}"#.into(),
    });
    snapshot::save(d.path(), &profile.id, &stored).unwrap();
    let registry_before = fs::read_to_string(d.path().join("cli_accounts.json")).unwrap();
    let result = list(d.path(), &cp, &xp).unwrap();
    assert!(result.profiles[0].needs_relogin);
    assert_eq!(
        fs::read_to_string(d.path().join("cli_accounts.json")).unwrap(),
        registry_before
    );
}

#[test]
fn refresh_rejection_forces_relogin_with_future_expiry() {
    let d = tempdir().unwrap();
    let mut profile = test_profile("claude-12345678");
    profile.needs_relogin = false;
    profile.refresh_rejected_at = Some("2026-08-09T00:00:00Z".into());
    let stored = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        credentials_text: CREDS.into(),
        oauth_account_text: CLAUDE_JSON.into(),
    });
    snapshot::save(d.path(), &profile.id, &stored).unwrap();

    let profiles = refreshed_profiles(d.path(), &[profile], &GrokHistory::default());
    assert!(profiles[0].needs_relogin);

    let mut codex = test_profile("codex-12345678");
    codex.provider = CliProvider::Codex;
    codex.needs_relogin = false;
    codex.refresh_rejected_at = Some("2026-08-09T00:00:00Z".into());
    assert!(refreshed_profiles(d.path(), &[codex], &GrokHistory::default())[0].needs_relogin);
}

#[test]
fn refresh_rejection_marks_but_keeps_profile() {
    let d = tempdir().unwrap();
    let profile = rescue_fixture(d.path(), "claude-12345678", "claude-account-a");
    record_refresh_rejection(d.path(), &profile.id, "2026-08-10T00:00:00Z".into()).unwrap();

    assert_eq!(registry::load(d.path()).unwrap().profiles.len(), 1);
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("live-credentials.json"),
        claude_json: d.path().join("live-claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("live-auth.json"),
    };
    assert!(list(d.path(), &cp, &xp).unwrap().profiles[0].needs_relogin);
    assert!(snapshot::snapshot_dir(d.path())
        .join("claude-12345678.json")
        .is_file());
    assert!(snapshot::list_rejected(d.path()).unwrap().is_empty());
}

#[test]
fn no_refresh_rejection_uses_stored_expiry_only() {
    let d = tempdir().unwrap();
    let mut profile = test_profile("claude-12345678");
    profile.refresh_rejected_at = None;
    let future = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "x".into(),
        credentials_text: CREDS.into(),
        oauth_account_text: CLAUDE_JSON.into(),
    });
    snapshot::save(d.path(), &profile.id, &future).unwrap();
    assert!(!refreshed_profiles(d.path(), &[profile.clone()], &GrokHistory::default())[0].needs_relogin);

    let expired = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        credentials_text: r#"{"claudeAiOauth":{"refreshTokenExpiresAt":1}}"#.into(),
        ..match future {
            snapshot::StoredSnapshot::Claude(stored) => stored,
            _ => unreachable!(),
        }
    });
    snapshot::save(d.path(), &profile.id, &expired).unwrap();
    assert!(refreshed_profiles(d.path(), &[profile], &GrokHistory::default())[0].needs_relogin);
}

#[test]
fn recapture_clears_refresh_rejection() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    fs::write(&cp.credentials, CREDS).unwrap();
    fs::write(&cp.claude_json, CLAUDE_JSON).unwrap();
    let first = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    record_refresh_rejection(d.path(), &first.id, "2026-08-09T00:00:00Z".into()).unwrap();
    assert_eq!(
        registry::load(d.path()).unwrap().profiles[0]
            .refresh_rejected_at
            .as_deref(),
        Some("2026-08-09T00:00:00Z")
    );

    let recaptured = capture_account(d.path(), &cp, &xp, CliProvider::Claude, None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
    assert_eq!(recaptured.id, first.id);
    assert!(recaptured.refresh_rejected_at.is_none());
    let saved = registry::load(d.path()).unwrap();
    assert_eq!(saved.profiles.len(), 1);
    assert!(saved.profiles[0].refresh_rejected_at.is_none());
}

#[test]
fn list_exposes_intended_active_pointer() {
    let d = tempdir().unwrap();
    let cp = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: d.path().join("credentials.json"),
        claude_json: d.path().join("claude.json"),
    };
    let xp = CodexPaths {
        auth: d.path().join("auth.json"),
    };
    let mut file = registry::CliAccountsFile::default();
    registry::set_active(
        &mut file,
        CliProvider::Claude,
        Some("claude-intended".into()),
    );
    registry::save(d.path(), &file).unwrap();
    let result = list(d.path(), &cp, &xp).unwrap();
    assert_eq!(result.active.claude.as_deref(), Some("claude-intended"));
}

#[test]
fn orphan_can_be_registered_without_moving_or_exposing_secret_text() {
    let d = tempdir().unwrap();
    let stored = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        version: 1,
        provider: CliProvider::Claude,
        captured_at: "2026-08-08T00:00:00Z".into(),
        credentials_text: CREDS.into(),
        oauth_account_text:
            r#"{"accountUuid":"orphan-account","emailAddress":"orphan@example.test"}"#.into(),
    });
    let path = snapshot::save_orphan(d.path(), CliProvider::Claude, &stored).unwrap();
    let id = path.file_stem().unwrap().to_string_lossy().to_string();
    let listed = snapshot::list_orphans(d.path(), &[]).unwrap();
    assert_eq!(listed.len(), 1);
    let wire = serde_json::to_string(&listed[0]).unwrap();
    assert!(!wire.contains("accessToken"));
    assert!(!wire.contains("refreshToken"));

    let registered = resolve_orphan_inner(
        d.path(),
        &id,
        CliOrphanAction::Register,
        Some("saved".into()),
    )
    .unwrap()
    .unwrap();
    assert_eq!(registered.id, id);
    assert_eq!(registered.label, "saved");
    assert!(path.is_file());
    assert!(snapshot::list_orphans(d.path(), &[registered])
        .unwrap()
        .is_empty());
}

#[test]
fn orphan_discard_rejects_unsafe_ids_and_removes_only_the_target() {
    let d = tempdir().unwrap();
    assert_eq!(
        snapshot::discard_orphan(d.path(), "..\\cli_accounts"),
        Err(ERR_ORPHAN_INVALID.to_string())
    );
    let stored = snapshot::StoredSnapshot::Codex(snapshot::CodexSnapshot {
        version: 1,
        provider: CliProvider::Codex,
        captured_at: "x".into(),
        auth_text: CODEX.into(),
    });
    let path = snapshot::save_orphan(d.path(), CliProvider::Codex, &stored).unwrap();
    let id = path.file_stem().unwrap().to_string_lossy().to_string();
    resolve_orphan_inner(d.path(), &id, CliOrphanAction::Discard, None).unwrap();
    assert!(!path.exists());
}

fn synthetic_owner(identity: &str) -> TokenOwner {
    TokenOwner { account_uuid: identity.into(), email: Some(format!("{identity}@example.test")), organization_uuid: None }
}

fn owner_lookup(token: &str) -> Option<TokenOwner> {
    match token {
        "p-access" => Some(synthetic_owner("P")),
        "x-access" | "x-live" => Some(synthetic_owner("X")),
        _ => None,
    }
}

fn owner_credentials(token: &str) -> String {
    CREDS.replace("synthetic-access", token)
        .replace("synthetic-refresh", &format!("{token}-refresh"))
}

struct OwnerCase {
    dir: tempfile::TempDir,
    cp: ClaudePaths,
    xp: CodexPaths,
    p: CliAccountProfile,
    x: CliAccountProfile,
}

impl OwnerCase {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let cp = ClaudePaths { store: claude::CredentialStore::File,
            credentials: dir.path().join("live-credentials.json"), claude_json: dir.path().join("live-name.json") };
        let xp = CodexPaths { auth: dir.path().join("codex-auth.json") };
        fs::write(&cp.claude_json, CLAUDE_JSON.replace("claude-account-a", "P")).unwrap();
        fs::write(&cp.credentials, owner_credentials("p-access")).unwrap();
        let p = capture_account(dir.path(), &cp, &xp, CliProvider::Claude, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
        fs::write(&cp.claude_json, CLAUDE_JSON.replace("claude-account-a", "X")).unwrap();
        fs::write(&cp.credentials, owner_credentials("x-access")).unwrap();
        let x = capture_account(dir.path(), &cp, &xp, CliProvider::Claude, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
        let case = Self { dir, cp, xp, p, x };
        case.live("P", "x-live");
        case
    }

    fn live(&self, identity: &str, token: &str) {
        fs::write(&self.cp.claude_json, CLAUDE_JSON.replace("claude-account-a", identity)).unwrap();
        fs::write(&self.cp.credentials, owner_credentials(token)).unwrap();
    }

    fn path(&self, id: &str) -> std::path::PathBuf {
        snapshot::snapshot_dir(self.dir.path()).join(format!("{id}.json"))
    }

    fn stored(&self, id: &str) -> snapshot::ClaudeSnapshot {
        match snapshot::load(self.dir.path(), id).unwrap() {
            snapshot::StoredSnapshot::Claude(stored) => stored,
            _ => panic!("expected Claude"),
        }
    }

    fn tick(&self, stamps: &mut live_sync::FileStamps, lookup: OwnerLookup) -> live_sync::SyncOutcome {
        live_sync::sync_provider(self.dir.path(), CliProvider::Claude, &self.cp, &self.xp, stamps, lookup)
    }

    fn switch(&self, id: &str, lookup: OwnerLookup) -> Result<CliSwitchResult, String> {
        switch_account(self.dir.path(), &self.cp, &self.xp, CliProvider::Claude, id, lookup)
    }

    fn live_bytes(&self) -> (Vec<u8>, Vec<u8>) {
        (fs::read(&self.cp.credentials).unwrap(), fs::read(&self.cp.claude_json).unwrap())
    }
}

#[test]
fn classify_claude_live_filing_table() {
    let mut x = test_profile("claude-x"); x.identity_key = "X".into();
    let profiles = [x.clone()];
    assert_eq!(classify_claude_live("P", &owner_credentials("p-access"), &profiles, &owner_lookup), ClaudeLiveFiling::Claimed);
    assert_eq!(classify_claude_live("P", &owner_credentials("x-live"), &profiles, &owner_lookup),
        ClaudeLiveFiling::ToOwner { profile_id: x.id, owner: synthetic_owner("X") });
    assert_eq!(classify_claude_live("P", &owner_credentials("x-live"), &[], &owner_lookup),
        ClaudeLiveFiling::ForeignUnregistered(synthetic_owner("X")));
    assert_eq!(classify_claude_live("P", "{}", &profiles, &owner_lookup), ClaudeLiveFiling::Unverified);
    assert_eq!(classify_claude_live("P", &owner_credentials("p-access"), &profiles, &|_| None), ClaudeLiveFiling::Unverified);
    let mut codex = profiles[0].clone(); codex.provider = CliProvider::Codex;
    assert!(matches!(classify_claude_live("P", &owner_credentials("x-live"), &[codex], &owner_lookup), ClaudeLiveFiling::ForeignUnregistered(_)));
}

#[test]
fn live_sync_files_mismatched_tokens_only_to_the_owner() {
    let c = OwnerCase::new();
    let p_before = fs::read(c.path(&c.p.id)).unwrap();
    let x_name = c.stored(&c.x.id).oauth_account_text;
    record_refresh_rejection(c.dir.path(), &c.x.id, "old".into()).unwrap();
    record_foreign_token_owner(c.dir.path(), &c.x.id, &synthetic_owner("P"), "old".into()).unwrap();
    assert_eq!(c.tick(&mut live_sync::FileStamps::new(), &owner_lookup), live_sync::SyncOutcome::FiledToOwner(c.x.id.clone()));
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), p_before);
    assert_eq!(c.stored(&c.x.id).credentials_text, owner_credentials("x-live"));
    assert_eq!(c.stored(&c.x.id).oauth_account_text, x_name);
    let profiles = registry::load(c.dir.path()).unwrap().profiles;
    let x = profiles.iter().find(|profile| profile.id == c.x.id).unwrap();
    assert!(x.foreign_token_owner.is_none() && x.refresh_rejected_at.is_none());
}

#[test]
fn live_sync_unverified_leaves_every_snapshot_and_retries_next_tick() {
    let c = OwnerCase::new();
    let before = (fs::read(c.path(&c.p.id)).unwrap(), fs::read(c.path(&c.x.id)).unwrap(), fs::read(registry::path(c.dir.path())).unwrap());
    let mut stamps = live_sync::FileStamps::new();
    for _ in 0..2 {
        assert_eq!(c.tick(&mut stamps, &|_| None), live_sync::SyncOutcome::Unverified);
    }
    assert_eq!((fs::read(c.path(&c.p.id)).unwrap(), fs::read(c.path(&c.x.id)).unwrap(), fs::read(registry::path(c.dir.path())).unwrap()), before);
    assert_eq!(c.tick(&mut stamps, &owner_lookup), live_sync::SyncOutcome::FiledToOwner(c.x.id.clone()));
}

#[test]
fn live_sync_never_registers_an_unregistered_name_with_foreign_tokens() {
    let c = OwnerCase::new();
    registry::save(c.dir.path(), &registry::CliAccountsFile::default()).unwrap();
    let before = fs::read(registry::path(c.dir.path())).unwrap();
    assert_eq!(c.tick(&mut live_sync::FileStamps::new(), &owner_lookup), live_sync::SyncOutcome::ForeignUnregistered);
    assert_eq!(fs::read(registry::path(c.dir.path())).unwrap(), before);
    assert!(registry::load(c.dir.path()).unwrap().profiles.is_empty());
}

#[test]
fn switch_to_named_profile_preserves_its_real_tokens_and_files_live_to_owner() {
    let c = OwnerCase::new();
    let p_before = fs::read(c.path(&c.p.id)).unwrap();
    let x_name = c.stored(&c.x.id).oauth_account_text;
    let result = c.switch(&c.p.id, &owner_lookup).unwrap();
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), p_before);
    assert_eq!(c.stored(&c.x.id).credentials_text, owner_credentials("x-live"));
    assert_eq!(c.stored(&c.x.id).oauth_account_text, x_name);
    assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), c.stored(&c.p.id).credentials_text);
    assert_eq!(result.wrote_back_to, Some(c.x.id));
    assert!(result.warnings.contains(&WARN_LIVE_TOKEN_FILED_TO_OWNER.to_string()));
}

fn api_switch(c: &OwnerCase, provider: CliProvider, id: &str, lookup: OwnerLookup) -> Result<CliSwitchResult, String> {
    let gp = grok::GrokPaths { auth: c.dir.path().join("grok-auth.json"), lock: c.dir.path().join("grok-auth.lock") };
    api::switch_with_paths(c.dir.path(), &c.cp, &c.xp, &gp, provider, id, lookup)
}

#[test]
fn api_switch_writes_cli_updated_keys_back_through_pc_core() {
    let c = OwnerCase::new();
    c.live("P", "p-live");
    let lookup = |token: &str| if token == "p-live" { Some(synthetic_owner("P")) } else { owner_lookup(token) };
    let result = api_switch(&c, CliProvider::Claude, &c.x.id, &lookup).unwrap();
    assert_eq!(result.wrote_back_to, Some(c.p.id.clone()));
    assert_eq!(c.stored(&c.p.id).credentials_text, owner_credentials("p-live"));
    assert_eq!(claude::read_live_identity(&c.cp).identity_key.as_deref(), Some("X"));
    assert_eq!(registry::load(c.dir.path()).unwrap().active.claude.as_deref(), Some(c.x.id.as_str()));
}

#[test]
fn api_switch_foreign_and_unverified_keys_keep_pc_filing_rules() {
    for verified in [true, false] {
        let c = OwnerCase::new();
        let before = fs::read(c.path(&c.p.id)).unwrap();
        let unknown = |_: &str| None;
        let lookup: OwnerLookup = if verified { &owner_lookup } else { &unknown };
        let result = api_switch(&c, CliProvider::Claude, &c.p.id, lookup).unwrap();
        assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), before);
        if verified {
            assert_eq!(result.wrote_back_to.as_deref(), Some(c.x.id.as_str()));
            assert_eq!(c.stored(&c.x.id).credentials_text, owner_credentials("x-live"));
            assert!(result.warnings.contains(&WARN_LIVE_TOKEN_FILED_TO_OWNER.to_string()));
        } else {
            assert!(result.wrote_back_to.is_none());
            assert!(result.warnings.contains(&WARN_LIVE_TOKEN_NOT_SAVED.to_string()));
        }
        assert!(Path::new(&result.backup_dir).exists());
    }
}

#[test]
fn api_switch_rejections_and_healthy_noop_leave_files_unchanged() {
    let c = OwnerCase::new();
    c.live("P", "p-access");
    let bytes = || (c.live_bytes(), fs::read(c.path(&c.p.id)).unwrap(), fs::read(c.path(&c.x.id)).unwrap(), fs::read(registry::path(c.dir.path())).unwrap());
    let before = bytes();
    for (provider, id) in [(CliProvider::Claude, "claude-missing"), (CliProvider::Codex, c.p.id.as_str()), (CliProvider::Claude, "../outside"), (CliProvider::Claude, "live:claude")] {
        assert_eq!(api_switch(&c, provider, id, &owner_lookup).err().as_deref(), Some(ERR_PROFILE_NOT_FOUND));
        assert_eq!(bytes(), before);
    }
    assert_eq!(api_switch(&c, CliProvider::Claude, &c.p.id, &owner_lookup).err().as_deref(), Some(api::ALREADY_ACTIVE));
    assert_eq!(bytes(), before);
    assert!(!snapshot::backup_root(c.dir.path()).exists());
    record_refresh_rejection(c.dir.path(), &c.p.id, "synthetic-time".into()).unwrap();
    let rejected_before = bytes();
    assert_eq!(api_switch(&c, CliProvider::Claude, &c.p.id, &owner_lookup).err().as_deref(), Some(ERR_NEEDS_RELOGIN));
    assert_eq!(bytes(), rejected_before);
    assert!(!snapshot::backup_root(c.dir.path()).exists());
}

#[test]
fn api_switch_core_failure_after_writeback_keeps_error_provenance() {
    let c = OwnerCase::new();
    c.live("P", "p-access");
    let expired = owner_credentials("p-access").replace("\"refreshTokenExpiresAt\":4102444800000", "\"refreshTokenExpiresAt\":1");
    fs::write(&c.cp.credentials, &expired).unwrap();
    let before = fs::read(c.path(&c.p.id)).unwrap();
    let error = api_switch(&c, CliProvider::Claude, &c.p.id, &owner_lookup).err().unwrap();
    assert_ne!(fs::read(c.path(&c.p.id)).unwrap(), before);
    assert_eq!(c.stored(&c.p.id).credentials_text, expired);
    assert_eq!(error, "cli_account.api.core_error:cli_account.error.needs_relogin");
}

#[test]
fn api_switch_known_relogin_rejection_has_no_core_marker_or_write() {
    let c = OwnerCase::new();
    record_refresh_rejection(c.dir.path(), &c.p.id, "synthetic-time".into()).unwrap();
    let before = (c.live_bytes(), fs::read(c.path(&c.p.id)).unwrap(), fs::read(registry::path(c.dir.path())).unwrap());
    assert_eq!(api_switch(&c, CliProvider::Claude, &c.p.id, &owner_lookup).err().as_deref(), Some(ERR_NEEDS_RELOGIN));
    assert_eq!((c.live_bytes(), fs::read(c.path(&c.p.id)).unwrap(), fs::read(registry::path(c.dir.path())).unwrap()), before);
}

#[test]
fn api_switch_codex_and_grok_use_the_same_core_and_noop_policy() {
    let c = OwnerCase::new();
    let gp = grok::GrokPaths { auth: c.dir.path().join("grok-auth.json"), lock: c.dir.path().join("grok-auth.lock") };
    fs::write(&c.xp.auth, CODEX).unwrap();
    fs::write(&gp.auth, GROK.replace("2026-08-20", "2099-08-20")).unwrap();
    let forbidden_lookup = |_: &str| panic!("only Claude may consult token ownership");
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        let profile = capture_account_with_grok(c.dir.path(), &c.cp, &c.xp, Some(&gp), provider, None, &forbidden_lookup, UnverifiedPolicy::Refuse).unwrap();
        assert_eq!(api_switch(&c, provider, &profile.id, &forbidden_lookup).err().as_deref(), Some(api::ALREADY_ACTIVE));
        if provider == CliProvider::Codex { fs::remove_file(&c.xp.auth).unwrap(); } else { fs::remove_file(&gp.auth).unwrap(); }
        let result = api_switch(&c, provider, &profile.id, &forbidden_lookup).unwrap();
        assert_eq!(result.profile.id, profile.id);
        assert!(result.warnings.is_empty());
    }
    fs::write(c.dir.path().join("config.toml"), "cli_auth_credentials_store = \"keyring\"\n").unwrap();
    let profile = registry::load(c.dir.path()).unwrap().profiles.into_iter().find(|p| p.provider == CliProvider::Codex).unwrap();
    assert_eq!(api_switch(&c, CliProvider::Codex, &profile.id, &forbidden_lookup).err().as_deref(), Some(ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED));
}

#[test]
fn api_switch_identity_only_or_empty_tokens_are_not_healthy_noops() {
    let mut noops = Vec::new();
    for (provider, broken) in [
        (CliProvider::Codex, r#"{"tokens":{"account_id":"codex-account-a"}}"#),
        (CliProvider::Codex, r#"{"tokens":{"account_id":"codex-account-a","access_token":"","refresh_token":""}}"#),
        (CliProvider::Grok, r#"{"https://auth.x.ai::fixture":{"oidc_issuer":"https://auth.x.ai","user_id":"grok-user-a"}}"#),
        (CliProvider::Grok, r#"{"https://auth.x.ai::fixture":{"oidc_issuer":"https://auth.x.ai","user_id":"grok-user-a","key":"eyJhbGciOiJub25lIn0.eyJzdWIiOiJncm9rLXVzZXItYSJ9.","refresh_token":"","oidc_client_id":""}}"#),
        (CliProvider::Grok, r#"{"https://auth.x.ai::fixture":{"oidc_issuer":"https://auth.x.ai","user_id":"grok-user-a","key":"","refresh_token":"","oidc_client_id":""}}"#),
        (CliProvider::Codex, r#"{"tokens":{"account_id":"codex-account-a","access_token":"eyJhbGciOiJub25lIn0.eyJleHAiOjF9."}}"#),
        (CliProvider::Grok, r#"{"https://auth.x.ai::fixture":{"oidc_issuer":"https://auth.x.ai","user_id":"grok-user-a","key":"eyJhbGciOiJub25lIn0.eyJzdWIiOiJncm9rLXVzZXItYSJ9.","refresh_token":"synthetic","oidc_client_id":"synthetic","expires_at":"1970-01-01T00:00:00Z"}}"#),
    ] {
        let c = OwnerCase::new();
        let gp = grok::GrokPaths { auth: c.dir.path().join("grok-auth.json"), lock: c.dir.path().join("grok-auth.lock") };
        fs::write(&c.xp.auth, CODEX).unwrap();
        fs::write(&gp.auth, GROK.replace("2026-08-20", "2099-08-20")).unwrap();
        let p = capture_account_with_grok(c.dir.path(), &c.cp, &c.xp, Some(&gp), provider, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
        let path = if provider == CliProvider::Codex { &c.xp.auth } else { &gp.auth };
        fs::write(path, broken).unwrap();
        let result = api::switch_with_paths(c.dir.path(), &c.cp, &c.xp, &gp, provider, &p.id, &owner_lookup);
        if result.err().as_deref() == Some(api::ALREADY_ACTIVE) { noops.push((provider, broken)); }
    }
    assert!(noops.is_empty(), "unhealthy live credentials treated as no-op: {noops:?}");
}

fn grok_test_jwt(exp: Option<i64>) -> String {
    use base64::Engine;
    let mut claims = serde_json::json!({"sub": "grok-user-a"});
    if let Some(exp) = exp { claims["exp"] = exp.into(); }
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
    format!("eyJhbGciOiJub25lIn0.{payload}.")
}

#[test]
fn api_switch_fresh_grok_jwt_ignores_refresh_preserved_old_expiry() {
    let c = OwnerCase::new();
    let gp = grok::GrokPaths { auth: c.dir.path().join("grok-auth.json"), lock: c.dir.path().join("grok-auth.lock") };
    let old = serde_json::json!({"https://auth.x.ai::fixture": {"oidc_issuer":"https://auth.x.ai","user_id": "grok-user-a", "key": grok_test_jwt(Some(1)),
        "refresh_token": "old-refresh", "oidc_client_id": "synthetic", "expires_at": "1970-01-01T00:00:00Z"}});
    fs::write(&gp.auth, old.to_string()).unwrap();
    let p = capture_account_with_grok(c.dir.path(), &c.cp, &c.xp, Some(&gp), CliProvider::Grok, None,
        &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
    let fresh = grok_test_jwt(Some(4102444800));
    // Reproduce the on-disk pair left by the older access-only expiry writer.
    let mut previous_writer = old.clone();
    previous_writer["https://auth.x.ai::fixture"]["key"] = fresh.into();
    previous_writer["https://auth.x.ai::fixture"]["refresh_token"] = "next-refresh".into();
    fs::write(&gp.auth, previous_writer.to_string()).unwrap();
    let refreshed: serde_json::Value = serde_json::from_slice(&fs::read(&gp.auth).unwrap()).unwrap();
    assert_eq!(refreshed["https://auth.x.ai::fixture"]["expires_at"], old["https://auth.x.ai::fixture"]["expires_at"]);
    let live = fs::read(&gp.auth).unwrap();
    let saved = fs::read(c.path(&p.id)).unwrap();
    let registry = fs::read(registry::path(c.dir.path())).unwrap();
    let backups = snapshot::backup_root(c.dir.path());
    let backup_inventory = || if backups.exists() {
        let mut names: Vec<_> = fs::read_dir(&backups).unwrap().map(|e| e.unwrap().file_name()).collect();
        names.sort(); names
    } else { Vec::new() };
    let before = backup_inventory();
    assert_eq!(api::switch_with_paths(c.dir.path(), &c.cp, &c.xp, &gp, CliProvider::Grok, &p.id,
        &owner_lookup).err().as_deref(), Some(api::ALREADY_ACTIVE));
    assert_eq!(fs::read(&gp.auth).unwrap(), live);
    assert_eq!(fs::read(c.path(&p.id)).unwrap(), saved);
    assert_eq!(fs::read(registry::path(c.dir.path())).unwrap(), registry);
    assert_eq!(backup_inventory(), before);
}

#[test]
fn api_switch_grok_expired_and_unknown_key_expiry_keep_the_fallback() {
    for (key_expiry, stored_expiry, noop) in [
        (Some(1), Some("2099-01-01T00:00:00Z"), false),
        (None, Some("1970-01-01T00:00:00Z"), false),
        (None, Some("2099-01-01T00:00:00Z"), true),
        (None, None, true),
    ] {
        let c = OwnerCase::new();
        let gp = grok::GrokPaths { auth: c.dir.path().join("grok-auth.json"), lock: c.dir.path().join("grok-auth.lock") };
        let mut auth = serde_json::json!({"https://auth.x.ai::fixture": {"oidc_issuer":"https://auth.x.ai","user_id":"grok-user-a", "key": grok_test_jwt(key_expiry),
            "refresh_token":"synthetic", "oidc_client_id":"synthetic"}});
        if let Some(expiry) = stored_expiry { auth["https://auth.x.ai::fixture"]["expires_at"] = expiry.into(); }
        fs::write(&gp.auth, auth.to_string()).unwrap();
        let p = capture_account_with_grok(c.dir.path(), &c.cp, &c.xp, Some(&gp), CliProvider::Grok, None,
            &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
        let result = api::switch_with_paths(c.dir.path(), &c.cp, &c.xp, &gp, CliProvider::Grok, &p.id, &owner_lookup);
        assert_eq!(result.err().as_deref() == Some(api::ALREADY_ACTIVE), noop,
            "key expiry={key_expiry:?}, stored expiry={stored_expiry:?}");
    }
}

#[test]
fn switch_to_token_owner_does_not_poison_the_named_profile() {
    let c = OwnerCase::new();
    let before = fs::read(c.path(&c.p.id)).unwrap();
    let result = c.switch(&c.x.id, &owner_lookup).unwrap();
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), before);
    assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), owner_credentials("x-live"));
    assert_eq!(claude::read_live_identity(&c.cp).identity_key.as_deref(), Some("X"));
    assert!(result.warnings.contains(&WARN_LIVE_TOKEN_FILED_TO_OWNER.to_string()));
}

#[test]
fn switch_unverified_skips_writeback_and_keeps_backup() {
    let c = OwnerCase::new();
    let before = fs::read(c.path(&c.p.id)).unwrap();
    let live_before = c.live_bytes();
    let result = c.switch(&c.p.id, &|_| None).unwrap();
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), before);
    assert_eq!(result.wrote_back_to, None);
    assert!(result.warnings.contains(&WARN_LIVE_TOKEN_NOT_SAVED.to_string()));
    assert_eq!(fs::read(Path::new(&result.backup_dir).join("live-credentials.json")).unwrap(), live_before.0);
}

#[test]
fn switch_rejects_flagged_or_verified_foreign_target_without_live_writes() {
    for flagged in [true, false] {
        let c = OwnerCase::new();
        c.live("X", "x-live");
        if flagged {
            record_foreign_token_owner(c.dir.path(), &c.p.id, &synthetic_owner("X"), "now".into()).unwrap();
        } else {
            replace_claude_credentials(c.dir.path(), &c.p.id, "P", &owner_credentials("x-access")).unwrap();
        }
        let before = c.live_bytes();
        assert_eq!(c.switch(&c.p.id, &owner_lookup).err().as_deref(), Some(ERR_SNAPSHOT_FOREIGN));
        assert_eq!(c.live_bytes(), before);
        assert!(!snapshot::backup_root(c.dir.path()).exists());
        let listed = list(c.dir.path(), &c.cp, &c.xp).unwrap();
        let p = listed.profiles.iter().find(|profile| profile.id == c.p.id).unwrap();
        assert!(p.needs_relogin);
        assert_eq!(p.foreign_token_owner.as_ref().unwrap().account_uuid, "X");
    }
}

#[test]
fn capture_refuses_foreign_and_unverified_live_tokens_without_writes() {
    let c = OwnerCase::new();
    let before = fs::read(registry::path(c.dir.path())).unwrap();
    let p_before = fs::read(c.path(&c.p.id)).unwrap();
    for policy in [UnverifiedPolicy::Refuse, UnverifiedPolicy::Allow] {
        assert_eq!(capture_account(c.dir.path(), &c.cp, &c.xp, CliProvider::Claude, None, &owner_lookup, policy).err().as_deref(), Some(ERR_LIVE_TOKEN_FOREIGN));
    }
    assert_eq!(capture_account(c.dir.path(), &c.cp, &c.xp, CliProvider::Claude, None, &|_| None, UnverifiedPolicy::Refuse).err().as_deref(), Some(ERR_LIVE_TOKEN_UNVERIFIED));
    assert_eq!(fs::read(registry::path(c.dir.path())).unwrap(), before);
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), p_before);
}

#[test]
fn verified_capture_and_claimed_sync_clear_both_flags() {
    let c = OwnerCase::new();
    c.live("P", "p-access");
    for capture in [true, false] {
        record_foreign_token_owner(c.dir.path(), &c.p.id, &synthetic_owner("X"), "old".into()).unwrap();
        record_refresh_rejection(c.dir.path(), &c.p.id, "old".into()).unwrap();
        if capture {
            capture_account(c.dir.path(), &c.cp, &c.xp, CliProvider::Claude, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
        } else {
            assert_eq!(c.tick(&mut live_sync::FileStamps::new(), &owner_lookup), live_sync::SyncOutcome::Resynced(c.p.id.clone()));
        }
        let profiles = list(c.dir.path(), &c.cp, &c.xp).unwrap().profiles;
        let p = profiles.iter().find(|profile| profile.id == c.p.id).unwrap();
        assert!(p.foreign_token_owner.is_none() && p.refresh_rejected_at.is_none() && !p.needs_relogin);
    }
}

#[test]
fn switch_foreign_unregistered_or_missing_owner_snapshot_keeps_named_copy() {
    for registered in [false, true] {
        let c = OwnerCase::new();
        if registered {
            fs::write(c.path(&c.x.id), "{}").unwrap();
        } else {
            let mut file = registry::load(c.dir.path()).unwrap();
            file.profiles.retain(|profile| profile.id != c.x.id);
            registry::save(c.dir.path(), &file).unwrap();
        }
        let before = fs::read(c.path(&c.p.id)).unwrap();
        let result = c.switch(&c.p.id, &owner_lookup).unwrap();
        assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), before);
        assert!(result.warnings.contains(&if registered { WARN_LIVE_TOKEN_NOT_SAVED } else { WARN_LIVE_TOKEN_FOREIGN_UNREGISTERED }.to_string()));
        assert!(result.wrote_back_to.is_none());
    }
}

#[test]
fn captured_identity_bytes_must_match_the_filing_key() {
    let c = OwnerCase::new();
    let stored = c.stored(&c.p.id);
    assert!(claude_snapshot_names(&stored, "P"));
    assert!(!claude_snapshot_names(&stored, "X"));
    assert!(!claude_snapshot_names(&snapshot::ClaudeSnapshot { oauth_account_text: "{}".into(), ..stored }, "P"));
}

#[test]
fn owner_filing_refuses_broken_embedded_snapshot_metadata() {
    let c = OwnerCase::new();
    let broken = snapshot::StoredSnapshot::Claude(snapshot::ClaudeSnapshot {
        oauth_account_text: "{}".into(), ..c.stored(&c.x.id)
    });
    snapshot::save(c.dir.path(), &c.x.id, &broken).unwrap();
    let before = fs::read(c.path(&c.x.id)).unwrap();
    assert!(replace_claude_credentials(c.dir.path(), &c.x.id, "X", &owner_credentials("x-live")).is_err());
    assert_eq!(fs::read(c.path(&c.x.id)).unwrap(), before);
}

#[test]
fn owner_filing_refuses_a_destination_that_names_someone_else() {
    // Moving X's tokens into a copy whose identity bytes say P would recreate
    // the very split this filing exists to repair.
    let c = OwnerCase::new();
    let before = fs::read(c.path(&c.p.id)).unwrap();
    assert!(replace_claude_credentials(c.dir.path(), &c.p.id, "X", &owner_credentials("x-live")).is_err());
    assert_eq!(fs::read(c.path(&c.p.id)).unwrap(), before);
}

#[test]
fn switch_is_not_refused_on_a_flag_its_own_write_back_just_cleared() {
    // The live login is the target's own and verified: the write-back refreshes
    // the target's copy and clears its foreign flag, so the switch must not be
    // refused on the copy of the flag read before the write-back ran.
    let c = OwnerCase::new();
    c.live("P", "p-access");
    record_foreign_token_owner(c.dir.path(), &c.p.id, &synthetic_owner("X"), "old".into()).unwrap();
    let result = c.switch(&c.p.id, &owner_lookup).unwrap();
    assert_eq!(result.wrote_back_to.as_deref(), Some(c.p.id.as_str()));
    let profiles = registry::load(c.dir.path()).unwrap().profiles;
    let p = profiles.iter().find(|profile| profile.id == c.p.id).unwrap();
    assert!(p.foreign_token_owner.is_none());
}

#[test]
fn codex_and_grok_capture_switch_never_consult_claude_owner_lookup() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        let dir = tempdir().unwrap();
        let cp = ClaudePaths { store: claude::CredentialStore::File,
            credentials: dir.path().join("claude-credentials.json"), claude_json: dir.path().join("claude-name.json") };
        let xp = CodexPaths { auth: dir.path().join("codex-auth.json") };
        let gp = grok::GrokPaths { auth: dir.path().join("grok-auth.json"), lock: dir.path().join("grok-auth.lock") };
        fs::write(&xp.auth, CODEX).unwrap();
        fs::write(&gp.auth, GROK).unwrap();
        let forbidden_lookup = |_: &str| -> Option<TokenOwner> { panic!("Claude lookup must not run for Codex/Grok") };
        let profile = capture_account_with_grok(dir.path(), &cp, &xp, Some(&gp), provider, None, &forbidden_lookup, UnverifiedPolicy::Refuse).unwrap();
        let result = switch_account_with_grok(dir.path(), &cp, &xp, Some(&gp), provider, &profile.id, &forbidden_lookup).unwrap();
        assert_eq!(result.wrote_back_to.as_deref(), Some(profile.id.as_str()));
        assert!(result.warnings.contains(&WARN_ACTIVE_SNAPSHOT_REFRESHED.to_string()));
        assert!(result.profile.foreign_token_owner.is_none());
        assert!(!cp.credentials.exists() && !cp.claude_json.exists());
    }
}

#[test]
fn codex_switch_refuses_non_file_config_before_any_mutation() {
    for (text, code) in [
        ("cli_auth_credentials_store = 'keyring'", ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED),
        ("cli_auth_credentials_store = 'auto'", ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED),
        ("broken = [", ERR_CODEX_CONFIG_UNREADABLE),
    ] {
        let dir = tempdir().unwrap();
        let cp = staging::test_support::FileCredentials;
        let cp = staging::StagingCredentials::claude_paths(&cp, &dir.path().join("claude"));
        let xp = CodexPaths { auth: dir.path().join("codex/auth.json") };
        fs::create_dir_all(xp.auth.parent().unwrap()).unwrap();
        fs::write(&xp.auth, CODEX).unwrap();
        let target = capture_account(dir.path(), &cp, &xp, CliProvider::Codex,
            None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
        let snapshot_path = snapshot::snapshot_dir(dir.path()).join(format!("{}.json", target.id));
        let before_snapshot = fs::read(&snapshot_path).unwrap();
        let before_registry = fs::read(registry::path(dir.path())).unwrap();
        // Live credentials diverge from the saved account; an accidental
        // write-back would create an orphan or overwrite its snapshot.
        fs::write(&xp.auth, codex_fixture_for_identity("codex-account-b")).unwrap();
        let before_live = fs::read(&xp.auth).unwrap();
        let config = xp.auth.parent().unwrap().join("config.toml");
        fs::write(&config, text).unwrap();
        let result = switch_account(dir.path(), &cp, &xp, CliProvider::Codex,
            &target.id, &fixture_owner);
        assert_eq!(result.err().as_deref(), Some(code));
        assert_eq!(fs::read(&xp.auth).unwrap(), before_live);
        assert_eq!(fs::read(&snapshot_path).unwrap(), before_snapshot);
        assert_eq!(fs::read(registry::path(dir.path())).unwrap(), before_registry);
        assert_eq!(fs::read_to_string(config).unwrap(), text);
        assert_eq!(fs::read_dir(snapshot::snapshot_dir(dir.path())).unwrap().count(), 1);
        assert!(!snapshot::backup_root(dir.path()).exists());
    }
}

#[test]
fn codex_switch_with_file_store_restores_the_saved_account() {
    for config in [None, Some("cli_auth_credentials_store = 'file'")] {
        let dir = tempdir().unwrap();
        let cp = staging::test_support::FileCredentials;
        let cp = staging::StagingCredentials::claude_paths(&cp, &dir.path().join("claude"));
        let xp = CodexPaths { auth: dir.path().join("auth.json") };
        fs::write(&xp.auth, CODEX).unwrap();
        let target = capture_account(dir.path(), &cp, &xp, CliProvider::Codex,
            None, &fixture_owner, UnverifiedPolicy::Refuse).unwrap();
        fs::write(&xp.auth, codex_fixture_for_identity("codex-account-b")).unwrap();
        if let Some(text) = config {
            fs::write(dir.path().join("config.toml"), text).unwrap();
        }
        let result = switch_account(dir.path(), &cp, &xp, CliProvider::Codex,
            &target.id, &fixture_owner).unwrap();
        assert_eq!(fs::read_to_string(&xp.auth).unwrap(), CODEX);
        assert_eq!(codex::read_live_identity(&xp).identity_key.as_deref(), Some("codex-account-a"));
        assert_eq!(registry::load(dir.path()).unwrap().active.codex.as_deref(), Some(target.id.as_str()));
        assert!(result.warnings.contains(&WARN_UNREGISTERED_LIVE_LOGIN_SAVED.to_string()));
    }
}

fn codex_fixture_for_identity(identity: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let mut value: serde_json::Value = serde_json::from_str(CODEX).unwrap();
    let claims = serde_json::json!({
        "email": "other-codex@example.test",
        "https://api.openai.com/auth": {"chatgpt_account_id": identity},
    });
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
    value["tokens"]["id_token"] = serde_json::json!(format!("eyJhbGciOiJub25lIn0.{payload}."));
    value["tokens"]["account_id"] = serde_json::json!(identity);
    serde_json::to_string(&value).unwrap()
}

#[test]
fn lane_fb2_legacy_rejection_date_cannot_block_a_replaced_grok_snapshot() {
    let case = OwnerCase::new();
    let base = case.dir.path();
    let gp = grok::GrokPaths { auth: base.join("grok-auth.json"), lock: base.join("grok-auth.lock") };
    fs::write(&gp.auth, GROK).unwrap();
    let target = capture_account_with_grok(base, &case.cp, &case.xp, Some(&gp),
        CliProvider::Grok, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap();
    let mut registry = registry::load(base).unwrap();
    let row = registry.profiles.iter_mut().find(|row| row.id == target.id).unwrap();
    row.refresh_rejected_at = Some("2026-08-20T00:00:00Z".into());
    row.needs_relogin = true;
    registry::save(base, &registry).unwrap();

    let snapshot = snapshot::StoredSnapshot::Grok(snapshot::GrokSnapshot {
        version: 1, provider: CliProvider::Grok, captured_at: "2099-08-20T00:00:00Z".into(),
        grok_auth_text: GROK.replace("2026-08-20", "2099-08-20"),
    });
    snapshot::save(base, &target.id, &snapshot).unwrap();
    fs::write(&gp.auth, "{}").unwrap();

    let settings = list_with_grok(base, &case.cp, &case.xp, &gp).unwrap();
    let saved = settings.profiles.iter().find(|row| row.id == target.id).unwrap();
    assert!(!saved.needs_relogin);
    let result = switch_pc_with_paths(base, &case.cp, &case.xp, &gp,
        CliProvider::Grok, &target.id, &owner_lookup).unwrap();
    assert_eq!(result.profile.id, target.id);
    assert_eq!(fs::read_to_string(&gp.auth).unwrap(), GROK.replace("2026-08-20", "2099-08-20"));
}

#[test]
fn lane_fb2_grok_lock_wait_leaves_other_provider_switches_available() {
    use std::{sync::mpsc, thread, time::Duration};

    let case = OwnerCase::new();
    case.live("P", "p-access");
    let base = case.dir.path();
    let gp = grok::GrokPaths { auth: base.join("grok-auth.json"), lock: base.join("grok-auth.lock") };
    fs::write(&gp.auth, GROK).unwrap();
    fs::write(&case.xp.auth, CODEX).unwrap();
    let capture = |provider| capture_account_with_grok(base, &case.cp, &case.xp, Some(&gp),
        provider, None, &owner_lookup, UnverifiedPolicy::Refuse).unwrap().id;
    let grok_id = capture(CliProvider::Grok);
    let codex_id = capture(CliProvider::Codex);
    fs::write(&gp.auth, "{}").unwrap();
    fs::write(&case.xp.auth, codex_fixture_for_identity("codex-account-b")).unwrap();

    let lock = grok::try_auth_lock(&gp).unwrap();
    let (waiting_tx, waiting_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let cp = &case.cp;
    let xp = &case.xp;
    let claude_id = &case.x.id;
    thread::scope(|scope| {
        let waiting = scope.spawn(move || {
            grok::observe_switch_contention(&gp, move || waiting_tx.send(()).unwrap());
            switch_pc_with_paths(base, cp, xp, &gp, CliProvider::Grok, &grok_id, &owner_lookup)
        });
        waiting_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let others = scope.spawn(move || {
            let dummy = grok::GrokPaths { auth: base.join("unused-auth.json"), lock: base.join("unused.lock") };
            for (provider, id) in [(CliProvider::Claude, claude_id.as_str()), (CliProvider::Codex, codex_id.as_str())] {
                let result = switch_pc_with_paths(base, cp, xp, &dummy, provider, id, &owner_lookup);
                done_tx.send((provider, result.map(|outcome| outcome.profile.id))).unwrap();
            }
        });
        // The Grok lock stays held until the drop below, so a switch that waits for it never
        // finishes here. Both answers must arrive before Grok itself gives up after 5 s.
        let limit = std::time::Instant::now() + Duration::from_secs(4);
        let early = || done_rx.recv_timeout(limit.saturating_duration_since(std::time::Instant::now())).ok();
        let claude_early = early();
        let codex_early = claude_early.as_ref().and_then(|_| early());
        drop(lock);
        let grok = waiting.join().unwrap();
        others.join().unwrap();
        assert!(grok.is_ok());
        assert!(matches!(claude_early, Some((CliProvider::Claude, Ok(_)))));
        assert!(matches!(codex_early, Some((CliProvider::Codex, Ok(_)))));
    });
}

#[test]
fn lane_fb3_grok_credential_shaped_identity_is_never_listed_or_registered() {
    const SECRET: &str = "synthetic-registration-secret";
    const SCOPE: &str = "https://auth.x.ai::fixture";
    let fixture = tempdir().unwrap();
    let base = fixture.path();
    let claude_paths = ClaudePaths {
        store: claude::CredentialStore::File,
        credentials: base.join("claude-credentials.json"),
        claude_json: base.join("claude.json"),
    };
    let codex_paths = CodexPaths { auth: base.join("codex-auth.json") };
    let paths = grok::GrokPaths { auth: base.join("auth.json"), lock: base.join("auth.json.lock") };
    let document = serde_json::json!({
        "aaa": {"oidc_client_id": "auxiliary-client", "refresh_token": "synthetic-auxiliary"},
        (SCOPE): {
            "oidc_issuer": "https://auth.x.ai",
            "oidc_client_id": "primary-client",
            "user_id": SECRET,
            "key": grok_test_jwt(Some(4_102_444_800)),
            "refresh_token": SECRET,
        }
    });
    fs::write(&paths.auth, document.to_string()).unwrap();
    registry::save(base, &registry::CliAccountsFile::default()).unwrap();
    let registry_before = fs::read(registry::path(base)).unwrap();

    // The settings command serializes this same result from list_resolved.
    let accounts = list_with_grok(base, &claude_paths, &codex_paths, &paths).unwrap();
    let ipc = serde_json::to_string(&accounts).unwrap();
    let registration = capture_account_with_grok(
        base, &claude_paths, &codex_paths, Some(&paths), CliProvider::Grok,
        None, &fixture_owner, UnverifiedPolicy::Refuse,
    );
    let registry_after = fs::read(registry::path(base)).unwrap();
    assert_eq!(
        (ipc.contains(SECRET), std::str::from_utf8(&registry_after).unwrap().contains(SECRET)),
        (false, false),
        "the selected identity reaches the settings IPC or the registry",
    );
    let login = accounts.live.iter().find(|login| login.provider == CliProvider::Grok).unwrap();
    assert!(login.identity_key.is_none() && login.email.is_none());
    assert_eq!(login.error.as_deref(), Some(ERR_GROK_IDENTITY_INVALID));
    assert_eq!(registration.err().as_deref(), Some(ERR_GROK_IDENTITY_INVALID));
    assert_eq!(registry_after, registry_before);
    assert!(!snapshot::snapshot_dir(base).exists());
}

fn only_claude_asks_for_an_owner(_: &str) -> Option<TokenOwner> {
    panic!("only Claude may consult token ownership")
}

/// An account in use, signed in an hour ago and saved now.
struct RenewalCase {
    dir: tempfile::TempDir,
    cp: ClaudePaths,
    xp: CodexPaths,
    gp: grok::GrokPaths,
    provider: CliProvider,
    id: String,
    old: String,
}

impl RenewalCase {
    fn new(provider: CliProvider) -> Self {
        let dir = tempdir().unwrap();
        let path = |name: &str| dir.path().join(name);
        let cp = ClaudePaths { store: claude::CredentialStore::File,
            credentials: path("claude-credentials.json"), claude_json: path("claude-name.json") };
        let xp = CodexPaths { auth: path("codex-auth.json") };
        let gp = grok::GrokPaths { auth: path("grok-auth.json"), lock: path("grok-auth.lock") };
        let old = if provider == CliProvider::Codex { CODEX.to_string() } else { GROK.replace("2026-08-20", "2099-08-20") };
        let mut case = Self { dir, cp, xp, gp, provider, id: String::new(), old };
        fs::write(case.live(), &case.old).unwrap();
        let hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        fs::OpenOptions::new().write(true).open(case.live()).unwrap()
            .set_times(fs::FileTimes::new().set_modified(hour_ago)).unwrap();
        case.id = case.capture(&case.xp, &case.gp);
        case
    }

    fn live(&self) -> &Path {
        if self.provider == CliProvider::Codex { &self.xp.auth } else { &self.gp.auth }
    }

    fn capture(&self, xp: &CodexPaths, gp: &grok::GrokPaths) -> String {
        capture_account_with_grok(self.dir.path(), &self.cp, xp, Some(gp), self.provider, None,
            &only_claude_asks_for_an_owner, UnverifiedPolicy::Refuse).unwrap().id
    }

    /// Another login of this account, or one of another account.
    fn login(&self, account: Option<&str>) -> String {
        let text = match (self.provider, account) {
            (CliProvider::Codex, Some(account)) => codex_fixture_for_identity(account),
            _ => self.old.clone(),
        };
        let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
        if self.provider == CliProvider::Codex {
            value["tokens"]["refresh_token"] = "synthetic-renewed".into();
        } else {
            let entry = value.as_object_mut().unwrap().values_mut().next().unwrap();
            entry["refresh_token"] = "synthetic-renewed".into();
            if let Some(account) = account { entry["user_id"] = account.into(); }
        }
        value.to_string()
    }

    /// Finishes a login in the app's own folder, away from the file the CLI reads.
    fn sign_in(&self, text: &str) -> String {
        let home = self.dir.path().join("staging");
        fs::create_dir_all(&home).unwrap();
        let xp = CodexPaths { auth: home.join("codex.json") };
        let gp = grok::GrokPaths { auth: home.join("grok.json"), lock: home.join("grok.lock") };
        fs::write(if self.provider == CliProvider::Codex { &xp.auth } else { &gp.auth }, text).unwrap();
        self.capture(&xp, &gp)
    }

    fn saved(&self) -> String {
        self.saved_of(&self.id)
    }

    fn saved_of(&self, id: &str) -> String {
        match snapshot::load(self.dir.path(), id).unwrap() {
            snapshot::StoredSnapshot::Codex(stored) => stored.auth_text,
            snapshot::StoredSnapshot::Grok(stored) => stored.grok_auth_text,
            snapshot::StoredSnapshot::Claude(_) => panic!("expected Codex or Grok"),
        }
    }

    /// Puts `text` into the saved copy, leaving its row as it was.
    fn plant(&self, text: &str) {
        let mut stored = snapshot::load(self.dir.path(), &self.id).unwrap();
        match &mut stored {
            snapshot::StoredSnapshot::Codex(stored) => stored.auth_text = text.into(),
            snapshot::StoredSnapshot::Grok(stored) => stored.grok_auth_text = text.into(),
            snapshot::StoredSnapshot::Claude(_) => panic!("expected Codex or Grok"),
        }
        snapshot::save(self.dir.path(), &self.id, &stored).unwrap();
    }

    fn date_saved_copy(&self, captured_at: &str) {
        let mut stored = snapshot::load(self.dir.path(), &self.id).unwrap();
        match &mut stored {
            snapshot::StoredSnapshot::Codex(stored) => stored.captured_at = captured_at.into(),
            snapshot::StoredSnapshot::Grok(stored) => stored.captured_at = captured_at.into(),
            snapshot::StoredSnapshot::Claude(_) => panic!("expected Codex or Grok"),
        }
        snapshot::save(self.dir.path(), &self.id, &stored).unwrap();
    }

    fn switch(&self, id: &str) -> CliSwitchResult {
        switch_account_with_grok(self.dir.path(), &self.cp, &self.xp, Some(&self.gp), self.provider, id,
            &only_claude_asks_for_an_owner).unwrap()
    }

    fn tick(&self, stamps: &mut live_sync::FileStamps) -> live_sync::SyncOutcome {
        live_sync::sync_provider_with_grok(self.dir.path(), self.provider, &self.cp, &self.xp, Some(&self.gp),
            stamps, &only_claude_asks_for_an_owner)
    }
}

#[test]
fn a_renewed_login_of_the_account_in_use_survives_the_next_switch() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        let c = RenewalCase::new(provider);
        let renewed = c.login(None);
        assert_eq!(c.sign_in(&renewed), c.id, "the same account keeps its row");
        let result = c.switch(&c.id);
        assert_eq!(fs::read_to_string(c.live()).unwrap(), renewed, "{provider:?}: the CLI gets the new login");
        assert_eq!(c.saved(), renewed);
        assert_eq!(result.wrote_back_to.as_deref(), Some(c.id.as_str()));
        assert!(result.warnings.is_empty(), "{:?}", result.warnings);

        // Put off, and another account used first: the new login waits for its turn.
        let c = RenewalCase::new(provider);
        c.sign_in(&renewed);
        let other = c.sign_in(&c.login(Some("other-account")));
        assert_ne!(other, c.id);
        c.switch(&other);
        assert_eq!(c.saved(), renewed, "{provider:?}: leaving the account keeps its new login");
        c.switch(&c.id);
        assert_eq!(fs::read_to_string(c.live()).unwrap(), renewed);
    }
}

#[test]
fn a_tick_after_a_restart_leaves_a_renewed_login_waiting() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        let c = RenewalCase::new(provider);
        let renewed = c.login(None);
        c.sign_in(&renewed);
        let mut stamps = live_sync::FileStamps::new();
        assert_eq!(c.tick(&mut stamps), live_sync::SyncOutcome::RenewalWaiting);
        assert_eq!(c.tick(&mut stamps), live_sync::SyncOutcome::Unchanged);
        assert_eq!(c.saved(), renewed, "{provider:?}");
        c.switch(&c.id);
        assert_eq!(c.tick(&mut stamps), live_sync::SyncOutcome::Resynced(c.id.clone()));
        assert_eq!(c.saved(), renewed, "{provider:?}");
    }
}

/// Any token of one of the two accounts.
fn prefix_owner(token: &str) -> Option<TokenOwner> {
    match token.split('-').next()? {
        "p" => Some(synthetic_owner("P")),
        "x" => Some(synthetic_owner("X")),
        _ => None,
    }
}

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;

/// Claude's file, with the end of the login and the end of its current token, both from now.
fn claude_login(token: &str, login_ends: i64, token_ends: i64) -> String {
    let now = Utc::now().timestamp_millis();
    let mut value: serde_json::Value = serde_json::from_str(&owner_credentials(token)).unwrap();
    value["claudeAiOauth"]["refreshTokenExpiresAt"] = (now + login_ends).into();
    value["claudeAiOauth"]["expiresAt"] = (now + token_ends).into();
    value.to_string()
}

/// A login that does not say when it ends.
fn endless(login: &str) -> String {
    let mut value: serde_json::Value = serde_json::from_str(login).unwrap();
    value["claudeAiOauth"].as_object_mut().unwrap().remove("refreshTokenExpiresAt").unwrap();
    value.to_string()
}

impl OwnerCase {
    /// Finishes a login in the app's own folder, away from the files the CLI reads.
    fn sign_in(&self, identity: &str, login: &str) -> String {
        let home = self.dir.path().join("staging");
        fs::create_dir_all(&home).unwrap();
        let staged = ClaudePaths { store: claude::CredentialStore::File,
            credentials: home.join("credentials.json"), claude_json: home.join("name.json") };
        fs::write(&staged.claude_json, CLAUDE_JSON.replace("claude-account-a", identity)).unwrap();
        fs::write(&staged.credentials, login).unwrap();
        capture_account(self.dir.path(), &staged, &self.xp, CliProvider::Claude, None, &prefix_owner, UnverifiedPolicy::Refuse).unwrap().id
    }

    /// P in use with one login, and another one of P finished in the app's own folder.
    fn renewed(live: &str, saved: &str) -> Self {
        let c = Self::new();
        c.live("P", "p-access");
        fs::write(&c.cp.credentials, live).unwrap();
        assert_eq!(c.sign_in("P", saved), c.p.id, "the same account keeps its row");
        c
    }

    /// The name says P, the tokens are X's, and X signed in again in the app.
    fn owner_renewed(live: &str, saved: &str) -> Self {
        let c = Self::new();
        fs::write(&c.cp.credentials, live).unwrap();
        assert_eq!(c.sign_in("X", saved), c.x.id, "the same account keeps its row");
        c
    }
}

#[test]
fn a_renewed_login_of_the_token_owner_survives_the_watcher_and_the_switch() {
    let renewed = claude_login("x-new", 30 * DAY, 480 * MINUTE);
    for old in [claude_login("x-old", DAY, MINUTE), claude_login("x-old", -DAY, -DAY)] {
        let c = OwnerCase::owner_renewed(&old, &renewed);
        let mut stamps = live_sync::FileStamps::new();
        assert_eq!(c.tick(&mut stamps, &prefix_owner), live_sync::SyncOutcome::RenewalWaiting);
        assert_eq!(c.tick(&mut stamps, &prefix_owner), live_sync::SyncOutcome::Unchanged);
        assert_eq!(c.stored(&c.x.id).credentials_text, renewed);

        let c = OwnerCase::owner_renewed(&old, &renewed);
        let result = c.switch(&c.x.id, &prefix_owner).unwrap();
        assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), renewed, "the CLI gets the new login");
        assert_eq!(c.stored(&c.x.id).credentials_text, renewed);
        assert_eq!(result.wrote_back_to.as_deref(), Some(c.x.id.as_str()));
        assert!(result.warnings.is_empty(), "{:?}", result.warnings);

        // Another account first: the new login waits for its turn.
        let c = OwnerCase::owner_renewed(&old, &renewed);
        let result = c.switch(&c.p.id, &prefix_owner).unwrap();
        assert_eq!(c.stored(&c.x.id).credentials_text, renewed);
        assert_eq!(result.wrote_back_to.as_deref(), Some(c.x.id.as_str()));
        assert!(result.warnings.is_empty(), "{:?}", result.warnings);
        c.switch(&c.x.id, &prefix_owner).unwrap();
        assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), renewed);
    }
}

#[test]
fn a_renewed_claude_login_of_the_account_in_use_survives_the_watcher_and_the_next_switch() {
    let renewed = claude_login("p-new", 30 * DAY, 480 * MINUTE);
    // The login it replaces still works, has run out, has just been refreshed, or does not say when it ends.
    for old in [claude_login("p-old", DAY, MINUTE), claude_login("p-old", -DAY, -DAY),
        claude_login("p-old", DAY, 600 * MINUTE), endless(&claude_login("p-old", DAY, MINUTE))] {
        let c = OwnerCase::renewed(&old, &renewed);
        let mut stamps = live_sync::FileStamps::new();
        assert_eq!(c.tick(&mut stamps, &prefix_owner), live_sync::SyncOutcome::RenewalWaiting);
        assert_eq!(c.tick(&mut stamps, &prefix_owner), live_sync::SyncOutcome::Unchanged);
        assert_eq!(c.stored(&c.p.id).credentials_text, renewed);
        let result = c.switch(&c.p.id, &prefix_owner).unwrap();
        assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), renewed, "the CLI gets the new login");
        assert_eq!(c.stored(&c.p.id).credentials_text, renewed);
        assert_eq!(result.wrote_back_to.as_deref(), Some(c.p.id.as_str()));
        assert!(result.warnings.is_empty(), "{:?}", result.warnings);

        // Put off, and another account used first: the new login waits for its turn.
        let c = OwnerCase::renewed(&old, &renewed);
        c.switch(&c.x.id, &prefix_owner).unwrap();
        assert_eq!(c.stored(&c.p.id).credentials_text, renewed, "leaving the account keeps its new login");
        c.switch(&c.p.id, &prefix_owner).unwrap();
        assert_eq!(fs::read_to_string(&c.cp.credentials).unwrap(), renewed);
    }
}

#[test]
fn a_claude_login_the_cli_refreshed_or_replaced_is_still_filed() {
    let saved = claude_login("p-saved", 30 * DAY, 60 * MINUTE);
    let refreshed = claude_login("p-live", 30 * DAY, 480 * MINUTE);
    for (case, live) in [
        ("refreshed", refreshed.clone()),
        // The end is worked out again from the seconds left, so it can come out a little earlier.
        ("refreshed, ending seconds earlier", claude_login("p-live", 30 * DAY - 5_000, 480 * MINUTE)),
        ("refreshed, ending later", claude_login("p-live", 31 * DAY, 480 * MINUTE)),
        ("signed in again in the CLI", claude_login("p-live", 60 * DAY, 480 * MINUTE)),
        ("no end of the login", endless(&refreshed)),
    ] {
        let c = OwnerCase::renewed(&live, &saved);
        assert_eq!(c.tick(&mut live_sync::FileStamps::new(), &prefix_owner), live_sync::SyncOutcome::Resynced(c.p.id.clone()), "{case}");
        assert_eq!(c.stored(&c.p.id).credentials_text, live, "{case}");
        let c = OwnerCase::renewed(&live, &saved);
        c.switch(&c.x.id, &prefix_owner).unwrap();
        assert_eq!(c.stored(&c.p.id).credentials_text, live, "{case}");
    }
}

/// A Grok login issued to end at `ends`, unlike the one the case starts with.
fn grok_issued(login: &str, ends: i64) -> String {
    let mut value: serde_json::Value = serde_json::from_str(login).unwrap();
    let entry = value.as_object_mut().unwrap().values_mut().next().unwrap();
    entry["key"] = grok_test_jwt(Some(ends)).into();
    value.to_string()
}

/// Lets the keepalive be refused for `login` and leaves its record in `base`.
fn refuse_grok_login(base: &Path, login: &str, now: i64) {
    use crate::usage::grok_keepalive::{evaluate_fixture, FixtureOutcome};
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let (origin, posted) = crate::usage::reset_tickets::fake_http_sequence(
            vec![(400, r#"{"error":"invalid_grant"}"#.into())]).await;
        let fixture = tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let app = root.join("app-data");
        fs::create_dir_all(app.join("logs")).unwrap();
        fs::create_dir(root.join("cli")).unwrap();
        let paths = grok::GrokPaths { auth: root.join("cli/auth.json"), lock: root.join("cli/auth.json.lock") };
        fs::write(&paths.auth, login).unwrap();
        assert_eq!(evaluate_fixture(&root, &app, &paths, &origin, now).await, FixtureOutcome::Rejected);
        posted.await.unwrap();
        fs::copy(app.join("grok-keepalive.json"), base.join("grok-keepalive.json")).unwrap();
    });
}

#[test]
fn a_saved_login_known_to_be_bad_does_not_keep_the_live_one_out() {
    for foreign in [false, true] {
        let mark = |base: &Path, id: &str| if foreign {
            record_foreign_token_owner(base, id, &synthetic_owner("X"), "2026-12-27T00:00:00Z".into())
        } else {
            record_refresh_rejection(base, id, "2026-12-27T00:00:00Z".into())
        }.unwrap();
        let live = claude_login("p-live", DAY, 60 * MINUTE);
        let c = OwnerCase::renewed(&live, &claude_login("p-new", 30 * DAY, 480 * MINUTE));
        mark(c.dir.path(), &c.p.id);
        assert_eq!(c.tick(&mut live_sync::FileStamps::new(), &prefix_owner), live_sync::SyncOutcome::Resynced(c.p.id.clone()));
        assert_eq!(c.stored(&c.p.id).credentials_text, live);
        let c = RenewalCase::new(CliProvider::Codex);
        c.sign_in(&c.login(None));
        mark(c.dir.path(), &c.id);
        assert_eq!(c.tick(&mut live_sync::FileStamps::new()), live_sync::SyncOutcome::Resynced(c.id.clone()));
        assert_eq!(c.saved(), c.old, "Codex foreign={foreign}");
    }
    // Grok's refusals are in the keepalive's history, not on the account's row.
    const ENDS: i64 = 4_102_444_800;
    for switched in [false, true] {
        let c = RenewalCase::new(CliProvider::Grok);
        let refused = grok_issued(&c.login(None), ENDS);
        c.sign_in(&refused);
        refuse_grok_login(c.dir.path(), &refused, ENDS - 1_800);
        if switched {
            c.switch(&c.id);
            assert_eq!(fs::read_to_string(c.live()).unwrap(), c.old);
        } else {
            assert_eq!(c.tick(&mut live_sync::FileStamps::new()), live_sync::SyncOutcome::Resynced(c.id.clone()));
        }
        assert_eq!(c.saved(), c.old, "Grok switched={switched}");
    }
}

#[test]
fn a_login_the_cli_wrote_after_the_capture_is_still_filed() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        // A copy older than the file, and two dates nothing can be told from.
        for captured_at in [(Utc::now() - chrono::Duration::hours(2)).to_rfc3339(), "x".into(), "2099-01-01T00:00:00Z".into()] {
            for switched in [false, true] {
                let c = RenewalCase::new(provider);
                c.sign_in(&c.login(None));
                c.date_saved_copy(&captured_at);
                if switched {
                    let result = c.switch(&c.id);
                    assert!(result.warnings.contains(&WARN_ACTIVE_SNAPSHOT_REFRESHED.to_string()));
                } else {
                    assert_eq!(c.tick(&mut live_sync::FileStamps::new()), live_sync::SyncOutcome::Resynced(c.id.clone()));
                }
                assert_eq!(c.saved(), c.old, "{provider:?} {captured_at} switched={switched}");
            }
        }
        // Saving the same login again is no renewal, however old its file is.
        let c = RenewalCase::new(provider);
        assert_eq!(c.tick(&mut live_sync::FileStamps::new()), live_sync::SyncOutcome::Resynced(c.id.clone()));
    }
}

#[test]
fn a_login_replaced_while_it_is_read_is_filed_only_under_its_own_account() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        // The watcher: the file is refreshed, then another account signs in while it is read.
        let c = RenewalCase::new(provider);
        let (refreshed, another) = (c.login(None), c.login(Some("other-account")));
        fs::write(c.live(), &refreshed).unwrap();
        between_reads::sign_in_after_next_read(c.live(), &another);
        let mut stamps = live_sync::FileStamps::new();
        assert_eq!(c.tick(&mut stamps), live_sync::SyncOutcome::Resynced(c.id.clone()));
        assert_eq!(c.saved(), refreshed, "{provider:?}");
        // The next tick sees the other account and registers it.
        let live_sync::SyncOutcome::Registered(other) = c.tick(&mut stamps) else { panic!("{provider:?}") };
        assert_eq!(c.saved_of(&other), another);
        assert_eq!(c.saved(), refreshed);

        // A switch saves the account in use before it restores the target.
        let c = RenewalCase::new(provider);
        let target = c.sign_in(&c.login(Some("target-account")));
        let (refreshed, another) = (c.login(None), c.login(Some("other-account")));
        fs::write(c.live(), &refreshed).unwrap();
        between_reads::sign_in_after_next_read(c.live(), &another);
        let result = c.switch(&target);
        assert_eq!(c.saved(), refreshed, "{provider:?}");
        assert_eq!(result.wrote_back_to.as_deref(), Some(c.id.as_str()));
        // The login that arrived in between is kept with the replaced files.
        let file = c.live().file_name().unwrap();
        assert_eq!(fs::read_to_string(Path::new(&result.backup_dir).join(file)).unwrap(), another);

        // Registering the login in use.
        let c = RenewalCase::new(provider);
        let (refreshed, another) = (c.login(None), c.login(Some("other-account")));
        fs::write(c.live(), &refreshed).unwrap();
        between_reads::sign_in_after_next_read(c.live(), &another);
        assert_eq!(c.capture(&c.xp, &c.gp), c.id, "{provider:?}");
        assert_eq!(c.saved(), refreshed);

        // An unregistered login is replaced by the old one of an account with a renewal waiting.
        let c = RenewalCase::new(provider);
        let renewed = c.login(None);
        c.sign_in(&renewed);
        let unregistered = c.login(Some("new-account"));
        fs::write(c.live(), &unregistered).unwrap();
        between_reads::sign_in_after_next_read(c.live(), &c.old);
        let live_sync::SyncOutcome::Registered(new) = c.tick(&mut live_sync::FileStamps::new()) else { panic!("{provider:?}") };
        assert_ne!(new, c.id);
        assert_eq!(c.saved_of(&new), unregistered);
        assert_eq!(c.saved(), renewed, "{provider:?}");
    }
}

#[test]
fn a_saved_copy_holding_another_account_is_refused_before_anything_is_written() {
    for provider in [CliProvider::Codex, CliProvider::Grok] {
        let c = RenewalCase::new(provider);
        let other = c.login(Some("other-account"));
        c.sign_in(&other);
        c.plant(&other);
        fs::write(c.live(), &other).unwrap();
        let registry_before = fs::read(registry::path(c.dir.path())).unwrap();
        let result = switch_account_with_grok(c.dir.path(), &c.cp, &c.xp, Some(&c.gp), provider, &c.id,
            &only_claude_asks_for_an_owner);
        assert_eq!(result.err().as_deref(), Some(ERR_SNAPSHOT_FOREIGN), "{provider:?}");
        assert_eq!(fs::read_to_string(c.live()).unwrap(), other);
        assert!(!snapshot::backup_root(c.dir.path()).exists());
        assert_eq!(fs::read(registry::path(c.dir.path())).unwrap(), registry_before);

        // A copy that does not say whose it is still restores.
        let nameless = if provider == CliProvider::Codex {
            r#"{"tokens":{"refresh_token":"synthetic-nameless"}}"#
        } else {
            r#"{"entry":{"refresh_token":"synthetic-nameless"}}"#
        };
        c.plant(nameless);
        let result = c.switch(&c.id);
        assert_eq!(fs::read_to_string(c.live()).unwrap(), nameless, "{provider:?}");
        assert!(result.warnings.contains(&WARN_RESTORED_IDENTITY_MISMATCH.to_string()));
    }
}
