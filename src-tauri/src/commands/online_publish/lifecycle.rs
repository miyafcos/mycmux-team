fn atomic_swap_dir(tmp_dir: &Path, target_dir: &Path) -> Result<(), String> {
    let parent = target_dir
        .parent()
        .ok_or_else(|| "Bundle parent directory not found".to_string())?;
    let old_dir = parent.join(format!(
        "{}.old-{}-{}",
        target_dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        std::process::id(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    // The script can publish concurrently with the GUI. Recheck immediately
    // before staging, and never stage a head that appeared after a vacant read.
    if let Some(current) = read_head(target_dir)? {
        let incoming: Value = read_json(&tmp_dir.join("manifest.json"))?;
        if manifest_identity(&current) != manifest_identity(&incoming) {
            return Err(format!("Savepoint identity changed: {}", target_dir.display()));
        }
        fs::rename(target_dir, &old_dir)
            .map_err(|error| format!("Failed to stage old bundle: {error}"))?;
    }
    if let Err(error) = fs::rename(tmp_dir, target_dir) {
        if old_dir.exists() {
            let _ = fs::rename(&old_dir, target_dir);
        }
        return Err(format!("Failed to swap in new bundle: {error}"));
    }
    if old_dir.exists() {
        let _ = fs::remove_dir_all(&old_dir);
    }
    Ok(())
}

fn atomic_create_dir(tmp_dir: &Path, target_dir: &Path) -> Result<bool, String> {
    if target_dir.exists() {
        return Ok(false);
    }
    match fs::rename(tmp_dir, target_dir) {
        Ok(()) => Ok(true),
        Err(_error) if target_dir.exists() => Ok(false),
        Err(error) => Err(format!("Failed to create immutable record: {error}")),
    }
}

fn safe_final_records_dir(online_dir: &Path, create: bool) -> Result<Option<PathBuf>, String> {
    let online_root = fs::canonicalize(online_dir)
        .map_err(|error| format!("Failed to resolve {}: {error}", online_dir.display()))?;
    let candidate = online_dir.join(FINAL_RECORDS_DIR);
    if candidate.exists() {
        if is_link_or_reparse_point(&candidate) || !candidate.is_dir() {
            return Err(format!(
                "Final records path must be a real directory: {}",
                candidate.display()
            ));
        }
    } else if create {
        fs::create_dir(&candidate)
            .map_err(|error| format!("Failed to create {}: {error}", candidate.display()))?;
    } else {
        return Ok(None);
    }
    let records_root = fs::canonicalize(&candidate)
        .map_err(|error| format!("Failed to resolve {}: {error}", candidate.display()))?;
    if records_root.parent() != Some(online_root.as_path()) || is_link_or_reparse_point(&candidate)
    {
        return Err(format!(
            "Final records path escapes {}",
            online_root.display()
        ));
    }
    Ok(Some(candidate))
}

fn write_bundle_temp(
    tmp_dir: &Path,
    manifest: &Value,
    handoff_md: &str,
    jsonl_path: &Path,
) -> Result<(), String> {
    fs::create_dir_all(tmp_dir.join("transcript"))
        .map_err(|error| format!("Failed to create bundle temp dir: {error}"))?;
    let manifest_json = serde_json::to_string_pretty(manifest)
        .map_err(|error| format!("Failed to serialize manifest: {error}"))?;
    fs::write(tmp_dir.join("manifest.json"), manifest_json)
        .map_err(|error| format!("Failed to write manifest: {error}"))?;
    fs::write(tmp_dir.join("handoff.md"), handoff_md)
        .map_err(|error| format!("Failed to write handoff.md: {error}"))?;
    let transcript_name = jsonl_path
        .file_name()
        .ok_or_else(|| format!("Invalid transcript path: {}", jsonl_path.display()))?;
    crate::transcript_io::copy("online_publish", jsonl_path, &tmp_dir.join("transcript").join(transcript_name))
        .map_err(|error| format!("Failed to copy transcript: {error}"))?;
    Ok(())
}

fn lifecycle_from_manifest(manifest: Option<&Value>) -> SavepointLifecycle {
    manifest
        .and_then(|value| value.get("lifecycle"))
        .and_then(|value| serde_json::from_value::<SavepointLifecycle>(value.clone()).ok())
        .unwrap_or_default()
        .normalized()
}

fn is_hybrid_uuid(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()
}

// Older CLI bundles used the compact UUID verbatim as the transcript stem.
// Preserve that spelling for identity comparisons, including head collisions.
pub(super) fn is_hybrid_manifest_uuid(id: &str) -> bool {
    matches!(id.len(), 32 | 36) && uuid::Uuid::parse_str(id).is_ok()
}

// Keep the legacy Claude shape and the generic identities in sync with
// manifest_identity in scripts/savepoint_publish.py.
fn manifest_identity(manifest: &Value) -> Option<(SavepointAgentKind, &str)> {
    for key in ["agent_kind", "agent_session_id", "claude_session_id"] {
        if !manifest[key].is_null() && !manifest[key].is_string() {
            return None;
        }
    }
    let identity = match (
        manifest["agent_kind"].as_str(),
        manifest["agent_session_id"].as_str(),
        manifest["claude_session_id"].as_str(),
    ) {
        (None, None, Some(id)) => (SavepointAgentKind::Claude, id),
        (Some("claude"), Some(id), Some(legacy)) if id == legacy => {
            (SavepointAgentKind::Claude, id)
        }
        (Some("codex"), Some(id), None) => (SavepointAgentKind::Codex, id),
        (Some("claude-codex"), Some(id), None) if is_hybrid_manifest_uuid(id) => {
            (SavepointAgentKind::ClaudeCodex, id)
        }
        _ => return None,
    };
    (!identity.1.is_empty() && identity.1.trim() == identity.1).then_some(identity)
}

fn read_head(head: &Path) -> Result<Option<Value>, String> {
    match fs::symlink_metadata(head) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Failed to inspect {}: {e}", head.display())),
        Ok(meta) if !meta.is_dir() || is_link_or_reparse_point(head) => {
            return Err(format!("Unsafe savepoint directory: {}", head.display()));
        }
        Ok(_) => {}
    }
    let path = head.join("manifest.json");
    if is_link_or_reparse_point(&path) {
        return Err(format!("Unsafe savepoint manifest: {}", path.display()));
    }
    let manifest: Value = read_json(&path)?;
    if manifest_identity(&manifest).is_none()
        || lifecycle_from_manifest(Some(&manifest)).final_checkpoint
    {
        return Err(format!("Invalid savepoint identity: {}", path.display()));
    }
    Ok(Some(manifest))
}

fn read_head_manifest_with_recovery(head: &Path) -> Result<Option<Value>, String> {
    // A broken live head must never be mistaken for an interrupted swap.
    if let Some(manifest) = read_head(head)? {
        return Ok(Some(manifest));
    }
    let parent = head.parent().ok_or("Bundle parent directory not found")?;
    let name = head.file_name().ok_or("Missing savepoint name")?;
    let prefix = format!("{}.old-", name.to_string_lossy());
    let entries = fs::read_dir(parent)
        .map_err(|e| format!("Failed to scan {}: {e}", parent.display()))?;
    let mut backups = Vec::new();
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            if let Ok(modified) = entry.metadata().and_then(|m| m.modified()) {
                backups.push((modified, entry.path()));
            }
        }
    }
    // Interrupted cleanup may leave a partial backup. Only the live head
    // requires a strict read; prefer the newest verifiable backup.
    backups.sort_unstable();
    Ok(backups
        .into_iter()
        .rev()
        .find_map(|(_, path)| read_head(&path).ok().flatten()))
}

fn resolve_head(
    online_dir: &Path,
    author_slug: &str,
    kind: SavepointAgentKind,
    id: &str,
) -> Result<(PathBuf, Option<Value>), String> {
    if id.is_empty() || id.contains(['/', '\\', ':']) || id.ends_with(['.', ' ']) {
        return Err("Invalid savepoint session ID".to_string());
    }
    let prefix = match kind {
        SavepointAgentKind::Claude => "",
        SavepointAgentKind::Codex => "codex_",
        SavepointAgentKind::ClaudeCodex => "claude-codex_",
    };
    let short: String = id.chars().take(8).collect();
    let legacy = online_dir.join(format!("{author_slug}_{prefix}{short}"));
    let previous = read_head_manifest_with_recovery(&legacy)?;
    if previous.as_ref().and_then(manifest_identity) == Some((kind, id)) {
        return Ok((legacy, previous));
    }

    // Keep using a collision's long name even if the short head has gone.
    let suffix = if id == short {
        format!("{short}_{id}")
    } else {
        id.to_string()
    };
    let full = online_dir.join(format!("{author_slug}_{prefix}{suffix}"));
    let other = read_head_manifest_with_recovery(&full)?;
    if other.is_some() && other.as_ref().and_then(manifest_identity) != Some((kind, id)) {
        return Err(format!("Savepoint identity mismatch: {}", full.display()));
    }
    if previous.is_none() && other.is_none() {
        Ok((legacy, None))
    } else {
        Ok((full, other))
    }
}

fn validate_final_record(
    manifest: &Value,
    target_dir: &Path,
    agent_kind: SavepointAgentKind,
    session_id: &str,
    checkpoint_id: &str,
) -> Result<SavepointLifecycle, String> {
    let lifecycle = lifecycle_from_manifest(Some(manifest));
    if manifest_identity(manifest) != Some((agent_kind, session_id))
        || lifecycle.status != SavepointLifecycleStatus::Closed
        || !lifecycle.final_checkpoint
        || lifecycle.checkpoint_id.as_deref() != Some(checkpoint_id)
    {
        return Err(format!(
            "Immutable record identity mismatch: {}",
            target_dir.display()
        ));
    }
    Ok(lifecycle)
}

fn find_bundle_transcript(bundle_dir: &Path) -> Result<PathBuf, String> {
    let transcript_dir = bundle_dir.join("transcript");
    let mut transcripts = fs::read_dir(&transcript_dir)
        .map_err(|error| format!("Failed to scan {}: {error}", transcript_dir.display()))?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect::<Vec<_>>();
    transcripts.sort();
    transcripts
        .into_iter()
        .next()
        .ok_or_else(|| format!("No transcript JSONL found in {}", transcript_dir.display()))
}

fn write_head_from_final_record(final_dir: &Path, head_dir: &Path) -> Result<Value, String> {
    let final_manifest: Value = read_json(&final_dir.join("manifest.json"))?;
    let mut head_lifecycle = lifecycle_from_manifest(Some(&final_manifest));
    let current_head = read_head(head_dir)?;
    let current_head_id = lifecycle_from_manifest(current_head.as_ref()).checkpoint_id;
    let replaces_trashed_parent = current_head.as_ref().is_some_and(|manifest| {
        manifest
            .get(TRASHED_FINAL_CHECKPOINT_FIELD)
            .and_then(Value::as_str)
            == current_head_id.as_deref()
            && current_head_id.as_deref() == head_lifecycle.parent_checkpoint_id.as_deref()
    });
    if current_head.is_some()
        && current_head_id.is_some()
        && current_head_id != head_lifecycle.checkpoint_id
        && !replaces_trashed_parent
    {
        return Ok(final_manifest);
    }

    head_lifecycle.final_checkpoint = false;
    let mut head_manifest = final_manifest.clone();
    let object = head_manifest
        .as_object_mut()
        .ok_or_else(|| format!("Invalid manifest object: {}", final_dir.display()))?;
    object.insert(
        "lifecycle".to_string(),
        serde_json::to_value(head_lifecycle)
            .map_err(|error| format!("Failed to serialize lifecycle: {error}"))?,
    );
    let handoff_md = fs::read_to_string(final_dir.join("handoff.md"))
        .map_err(|error| format!("Failed to read final handoff: {error}"))?;
    let transcript = find_bundle_transcript(final_dir)?;
    let parent = head_dir
        .parent()
        .ok_or_else(|| "Bundle parent directory not found".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Failed to create {}: {error}", parent.display()))?;
    let head_tmp = parent.join(format!(
        ".{}.tmp-{}",
        head_dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let outcome = (|| -> Result<(), String> {
        write_bundle_temp(&head_tmp, &head_manifest, &handoff_md, &transcript)?;
        atomic_swap_dir(&head_tmp, head_dir)
    })();
    if head_tmp.exists() {
        let _ = fs::remove_dir_all(&head_tmp);
    }
    outcome?;
    Ok(final_manifest)
}
