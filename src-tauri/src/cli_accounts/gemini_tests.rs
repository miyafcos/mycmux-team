use super::*;
use std::sync::Mutex;

/// Same shape as agy's real `gemini:antigravity` credential (2026-12-02):
/// token{access_token, token_type "Bearer", refresh_token, expiry with seven
/// fractional digits and an offset, expires_in}, auth_method "consumer",
/// id_token_email. Values are synthetic.
fn credential(email: &str, access: &str) -> CredentialRecord {
    CredentialRecord {
        text: format!(
            r#"{{"token":{{"access_token":"synthetic-access-{access}","token_type":"Bearer","refresh_token":"synthetic-refresh-{email}","expiry":"2026-12-02T15:25:44.1234567+09:00","expires_in":3599}},"auth_method":"consumer","id_token_email":"{email}"}}"#
        ),
        user_name: "synthetic11".into(),
        persist: 2,
        comment: None,
        target_alias: None,
    }
}

#[derive(Default)]
struct FakeStore {
    live: Mutex<Option<CredentialRecord>>,
    writes: Mutex<Vec<CredentialRecord>>,
    fail_next_write: Mutex<bool>,
    deletes: Mutex<u32>,
    /// Simulate a store that accepts a write but keeps the old value.
    ignore_writes: bool,
}

impl FakeStore {
    fn signed_in(record: CredentialRecord) -> Self {
        Self { live: Mutex::new(Some(record)), ..Self::default() }
    }
    fn live(&self) -> Option<CredentialRecord> {
        self.live.lock().unwrap().clone()
    }
}

impl CredentialStore for FakeStore {
    fn read(&self) -> Result<Option<CredentialRecord>, String> {
        Ok(self.live())
    }
    fn write(&self, record: &CredentialRecord) -> Result<(), String> {
        let mut fail = self.fail_next_write.lock().unwrap();
        if *fail {
            *fail = false;
            return Err("synthetic write failure".into());
        }
        self.writes.lock().unwrap().push(record.clone());
        if !self.ignore_writes {
            *self.live.lock().unwrap() = Some(record.clone());
        }
        Ok(())
    }
    fn delete(&self) -> Result<(), String> {
        *self.deletes.lock().unwrap() += 1;
        *self.live.lock().unwrap() = None;
        Ok(())
    }
}

#[test]
fn identity_accepts_the_real_shape_and_lowercases_the_key() {
    let identity = identity(&credential("User-A@Example.Test", "1").text).unwrap();
    assert_eq!(identity.email, "User-A@Example.Test");
    assert_eq!(identity.key, "user-a@example.test");
}

#[test]
fn identity_refuses_other_sign_ins_and_incomplete_documents() {
    let good = credential("user-a@example.test", "1").text;
    for broken in [
        good.replace("\"consumer\"", "\"enterprise\""),
        good.replace("\"auth_method\":\"consumer\",", ""),
        good.replace("synthetic-refresh-user-a@example.test", ""),
        good.replace("user-a@example.test\"}", "\"}"),
        format!("{{\"token\":{{}},{}", &good[1..]),
        "not json".into(),
    ] {
        assert_eq!(identity(&broken).err().as_deref(), Some(ERR_GEMINI_IDENTITY_INVALID), "{}", broken.len());
    }
}

#[test]
fn listing_registers_the_live_login_once_and_keeps_its_newest_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let store = FakeStore::signed_in(credential("user-a@example.test", "1"));
    let first = list(dir.path(), &store).unwrap();
    assert_eq!(first.profiles.len(), 1);
    let id = first.profiles[0].id.clone();
    assert_eq!(first.live.matched_profile_id.as_deref(), Some(id.as_str()));
    assert_eq!(first.profiles[0].label, "user-a@example.test");

    *store.live.lock().unwrap() = Some(credential("user-a@example.test", "2"));
    let second = list(dir.path(), &store).unwrap();
    assert_eq!(second.profiles.len(), 1, "a refreshed token is the same account");
    assert_eq!(load_snapshot(dir.path(), &id).unwrap(), credential("user-a@example.test", "2"));
    assert!(store.writes.lock().unwrap().is_empty(), "listing never writes agy's credential");
}

#[test]
fn listing_without_a_login_or_with_a_foreign_sign_in_registers_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let empty = list(dir.path(), &FakeStore::default()).unwrap();
    assert!(!empty.live.present && empty.profiles.is_empty());
    let mut enterprise = credential("user-a@example.test", "1");
    enterprise.text = enterprise.text.replace("consumer", "enterprise");
    let other = list(dir.path(), &FakeStore::signed_in(enterprise)).unwrap();
    assert!(other.live.present && other.profiles.is_empty());
    assert_eq!(other.live.error.as_deref(), Some(ERR_GEMINI_IDENTITY_INVALID));
}

fn two_accounts(dir: &Path) -> (FakeStore, String, String) {
    let store = FakeStore::signed_in(credential("user-a@example.test", "1"));
    let a = list(dir, &store).unwrap().live.matched_profile_id.unwrap();
    *store.live.lock().unwrap() = Some(credential("user-b@example.test", "1"));
    let b = list(dir, &store).unwrap().live.matched_profile_id.unwrap();
    (store, a, b)
}

#[test]
fn switching_writes_the_saved_credential_back_unchanged_and_saves_the_previous_one() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, b) = two_accounts(dir.path());
    // agy refreshed B's token after the last listing.
    *store.live.lock().unwrap() = Some(credential("user-b@example.test", "2"));

    let result = switch(dir.path(), &store, &a).unwrap();
    assert_eq!(result.profile.id, a);
    assert!(result.profile.last_switched_at.is_some());
    assert_eq!(store.live(), Some(credential("user-a@example.test", "1")));
    assert_eq!(load_snapshot(dir.path(), &b).unwrap(), credential("user-b@example.test", "2"));
    let backup = fs::read_to_string(Path::new(&result.backup_dir).join(BACKUP_FILE)).unwrap();
    let saved: CredentialRecord = serde_json::from_str(&backup).unwrap();
    assert_eq!(saved, credential("user-b@example.test", "2"));

    switch(dir.path(), &store, &b).unwrap();
    assert_eq!(store.live(), Some(credential("user-b@example.test", "2")));
}

#[test]
fn a_failed_write_restores_the_previous_login() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    *store.fail_next_write.lock().unwrap() = true;
    assert_eq!(switch(dir.path(), &store, &a).err().as_deref(), Some(ERR_GEMINI_SWITCH_ROLLED_BACK));
    assert_eq!(store.live(), Some(credential("user-b@example.test", "1")));
}

#[test]
fn a_write_that_does_not_take_is_reported_and_rolled_back() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    let stuck = FakeStore { live: Mutex::new(store.live()), ignore_writes: true, ..FakeStore::default() };
    assert_eq!(switch(dir.path(), &stuck, &a).err().as_deref(), Some(ERR_GEMINI_SWITCH_ROLLED_BACK));
    let writes = stuck.writes.lock().unwrap();
    assert_eq!(writes.len(), 2, "the target, then the previous login again");
    assert_eq!(writes[1], credential("user-b@example.test", "1"));
}

#[test]
fn a_snapshot_for_another_account_is_refused_before_anything_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    save_snapshot(dir.path(), &a, &credential("user-c@example.test", "1")).unwrap();
    assert_eq!(switch(dir.path(), &store, &a).err().as_deref(), Some(ERR_SNAPSHOT_INVALID));
    assert!(store.writes.lock().unwrap().is_empty());
}

#[test]
fn unknown_or_unsafe_profile_ids_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _, _) = two_accounts(dir.path());
    for id in ["gemini-../x", "claude-1", "gemini-0000"] {
        assert!(switch(dir.path(), &store, id).is_err());
    }
    assert!(store.writes.lock().unwrap().is_empty());
}

#[test]
fn removing_keeps_the_saved_credential_in_a_backup_and_leaves_agy_alone() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, b) = two_accounts(dir.path());
    remove(dir.path(), &store, &a).unwrap();
    let listed = list(dir.path(), &store).unwrap();
    assert_eq!(listed.profiles.iter().map(|profile| profile.id.clone()).collect::<Vec<_>>(), vec![b.clone()]);
    assert!(!snapshot_path(dir.path(), &a).unwrap().exists());
    let removed = backup_root(dir.path()).join(REMOVED_DIR);
    let kept = || fs::read_dir(&removed).unwrap().flatten()
        .any(|entry| entry.file_name().to_string_lossy().ends_with(&format!("-{a}.json")));
    assert!(kept());
    assert!(store.writes.lock().unwrap().is_empty());

    // Many switches later the removed login is still there.
    *store.live.lock().unwrap() = Some(credential("user-c@example.test", "1"));
    let c = list(dir.path(), &store).unwrap().live.matched_profile_id.unwrap();
    for _ in 0..(KEEP_SWITCH_BACKUPS + 3) {
        switch(dir.path(), &store, &b).unwrap();
        switch(dir.path(), &store, &c).unwrap();
    }
    assert!(kept());
}

#[test]
fn a_switch_waits_while_the_usage_poller_refreshes_agy() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    let store = std::sync::Arc::new(store);
    let held = CREDENTIAL_LOCK.blocking_lock();
    let base = dir.path().to_path_buf();
    let (worker_store, id) = (store.clone(), a.clone());
    let worker = std::thread::spawn(move || switch(&base, worker_store.as_ref(), &id).map(|result| result.profile.id));
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(store.writes.lock().unwrap().is_empty(), "nothing is written while agy may be refreshing");
    drop(held);
    assert_eq!(worker.join().unwrap().unwrap(), a);
    assert_eq!(store.live(), Some(credential("user-a@example.test", "1")));
}

#[test]
fn c2i_r3_003_a_waiting_gemini_switch_leaves_other_account_changes_free() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    let store = std::sync::Arc::new(store);
    // The usage poller holds this while agy runs (up to AGY_REFRESH_TIMEOUT).
    let held = CREDENTIAL_LOCK.blocking_lock();
    let base = dir.path().to_path_buf();
    let (worker_store, id) = (store.clone(), a.clone());
    let worker = std::thread::spawn(move || switch(&base, worker_store.as_ref(), &id).map(|result| result.profile.id));
    std::thread::sleep(std::time::Duration::from_millis(300));
    // A Claude, Codex or Grok switch takes the shared guard, waiting for it as here. Other tests
    // take it too: the launch-token tests hold it through each disk write, back to back, and a
    // second of polling `try_lock` lost to them (C3g, 12/5: failed twice in the full suite, passed
    // 5 of 5 alone). If the Gemini switch held it while waiting for agy, it would stay held until
    // `held` is dropped below, so the wait still fails then.
    let (taken, shared) = std::sync::mpsc::channel();
    std::thread::spawn(move || { let _ = taken.send(super::super::mutation_guard().is_ok()); });
    let shared_free = shared.recv_timeout(std::time::Duration::from_secs(10)).unwrap_or(false);
    assert!(store.writes.lock().unwrap().is_empty(), "nothing is written while agy may be refreshing");
    drop(held);
    assert_eq!(worker.join().unwrap().unwrap(), a);
    assert!(shared_free, "the Gemini switch held the shared account guard while it waited for agy");
}

#[test]
fn the_signed_in_account_cannot_be_removed() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _, b) = two_accounts(dir.path());
    assert_eq!(remove(dir.path(), &store, &b).err().as_deref(), Some(ERR_GEMINI_REMOVE_ACTIVE));
    assert_eq!(list(dir.path(), &store).unwrap().profiles.len(), 2);
}

#[test]
fn switching_to_the_signed_in_account_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _, b) = two_accounts(dir.path());
    *store.live.lock().unwrap() = Some(credential("user-b@example.test", "newer"));
    let result = switch(dir.path(), &store, &b).unwrap();
    assert_eq!(result.profile.id, b);
    assert!(store.writes.lock().unwrap().is_empty());
    assert_eq!(store.live(), Some(credential("user-b@example.test", "newer")));
}

#[test]
fn a_failed_switch_while_signed_out_leaves_agy_signed_out() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    let stuck = FakeStore { ignore_writes: true, ..FakeStore::default() };
    assert_eq!(switch(dir.path(), &stuck, &a).err().as_deref(), Some(ERR_GEMINI_SWITCH_ROLLED_BACK));
    assert_eq!(*stuck.deletes.lock().unwrap(), 1);
    drop(store);
}

#[test]
fn switching_from_signed_out_writes_the_saved_login() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    *store.live.lock().unwrap() = None;
    switch(dir.path(), &store, &a).unwrap();
    assert_eq!(store.live(), Some(credential("user-a@example.test", "1")));
}

#[test]
fn renaming_changes_only_the_label() {
    let dir = tempfile::tempdir().unwrap();
    let (store, a, _) = two_accounts(dir.path());
    assert_eq!(rename(dir.path(), &a, "  北斗学院  ").unwrap().label, "北斗学院");
    assert!(rename(dir.path(), &a, "   ").is_err());
    let listed = list(dir.path(), &store).unwrap();
    let profile = listed.profiles.iter().find(|profile| profile.id == a).unwrap();
    assert_eq!((profile.label.as_str(), profile.email.as_str()), ("北斗学院", "user-a@example.test"));
}

#[test]
fn the_registry_and_snapshots_stay_out_of_the_other_providers_files() {
    let dir = tempfile::tempdir().unwrap();
    two_accounts(dir.path());
    assert!(dir.path().join(REGISTRY_FILE).is_file());
    assert!(!dir.path().join("cli_accounts.json").exists());
    assert!(!super::super::snapshot::snapshot_dir(dir.path()).exists());
}

#[test]
fn records_never_print_their_tokens() {
    let record = credential("user-a@example.test", "1");
    assert_eq!(format!("{record:?}"), "CredentialRecord(<redacted>)");
}

/// Exercises the real Windows API on a throwaway credential name, never
/// agy's own `gemini:antigravity`.
#[cfg(windows)]
#[test]
fn windows_store_round_trips_a_throwaway_credential() {
    use windows::core::PCWSTR;
    use windows::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
    let name = format!("mycmux-test-gemini:{}", Uuid::new_v4().simple());
    assert_ne!(name, GEMINI_TARGET);
    let store = WindowsCredentialStore::new(&name);
    // Remove only the credential this test created, even when it panics.
    struct Cleanup(Vec<u16>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = unsafe { CredDeleteW(PCWSTR(self.0.as_ptr()), CRED_TYPE_GENERIC, 0) };
        }
    }
    let _cleanup = Cleanup(name.encode_utf16().chain(std::iter::once(0)).collect());
    assert!(store.read().unwrap().is_none());
    let mut record = credential("user-a@example.test", "1");
    record.comment = Some("synthetic comment".into());
    store.write(&record).unwrap();
    assert_eq!(store.read().unwrap(), Some(record));
    store.delete().unwrap();
    assert!(store.read().unwrap().is_none());
}

/// Real check, run only by name on a Windows PC signed in to agy, with
/// `MYCMUX_G23_REAL_BASE` naming an empty folder for the registry and the
/// backups. Registers the signed-in account, writes the same login back to
/// agy's own credential the way a switch does (approved by the owner on
/// 2026-12-02), then switches to it (no write) and checks every field reads
/// back unchanged.
/// Prints only booleans and counts.
#[cfg(windows)]
#[test]
#[ignore = "writes agy's real credential"]
fn real_agy_credential_survives_a_switch_to_itself() {
    let base = std::path::PathBuf::from(std::env::var("MYCMUX_G23_REAL_BASE").expect("MYCMUX_G23_REAL_BASE"));
    let store = WindowsCredentialStore::new(GEMINI_TARGET);
    let before = store.read().unwrap().expect("agy is signed in");
    let listed = list(&base, &store).unwrap();
    let id = listed.live.matched_profile_id.clone().expect("the signed-in account is registered");
    // Write the same login back through CredWriteW, as a switch does.
    store.write(&before).unwrap();
    // Switching to the signed-in account must not write (it would replace a
    // newer token); this reads back that nothing changed.
    let result = switch(&base, &store, &id).unwrap();
    let after = store.read().unwrap().expect("still signed in");
    println!(
        "REAL_GEMINI_SWITCH profiles={} matched=true same_text={} same_user={} same_persist={} has_comment={} has_alias={} wrote={}",
        listed.profiles.len(), after.text == before.text, after.user_name == before.user_name,
        after.persist == before.persist, before.comment.is_some(), before.target_alias.is_some(), !result.backup_dir.is_empty(),
    );
    assert_eq!(after, before);
}
