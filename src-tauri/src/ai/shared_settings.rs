//! Settings every window must agree on.
//!
//! Only the main window writes data.json, so a value changed in another window
//! (or while saving fails) is held here, sits on top of data.json for this run,
//! and is sent to every window.

use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

use serde_json::{json, Value};
use tauri::Emitter;

use crate::db::storage::{AiFeatureSet, AppSettings};

pub const CHANGED_EVENT: &str = "mycmux://shared-settings";

const KEYS: &[&str] = &[
    "ai_provider",
    "ai_model",
    "ai_enabled",
    "ai_link_enabled",
    "ai_model_family",
    "ai_effort",
    "ai_feature_sets",
    "chat_font_size",
    "ailog_auto_summary_enabled",
    "tab_naming_ai_enabled",
    "auto_pane_naming_enabled",
    "auto_workspace_naming_enabled",
    "reply_draft_suggestions_enabled",
    "theme_id",
    "font_size",
    "line_height",
    "font_family",
    "theme_tweaks",
    "ui_density",
    "ui_font_scale",
    "ui_font_source",
    "keybindings",
    "pet_display_mode",
    "pet_new_ws_mode",
    "pet_disabled",
    "pet_fixed_id",
];

#[derive(Default)]
struct SharedSettings {
    changes: BTreeMap<String, Value>,
    keybindings: HashMap<String, String>,
    key_revision: u64,
    feature_sets: BTreeMap<String, AiFeatureSet>,
    feature_revision: u64,
}

static LIVE: LazyLock<Mutex<SharedSettings>> = LazyLock::new(Mutex::default);

fn overlaid(
    settings: &AppSettings,
    live: &BTreeMap<String, Value>,
) -> Result<AppSettings, serde_json::Error> {
    let mut value = serde_json::to_value(settings)?;
    for (key, changed) in live {
        value[key.as_str()] = changed.clone();
    }
    serde_json::from_value(value)
}

impl SharedSettings {
    // One window can still be editing an older snapshot when another commits a row.
    fn merge(&mut self, mut patch: BTreeMap<String, Value>) -> Result<BTreeMap<String, Value>, String> {
        if patch.keys().any(|key| !KEYS.contains(&key.as_str())) {
            return Err("not a shared setting".to_string());
        }
        let edits = patch.remove("keybindings")
            .map(serde_json::from_value::<BTreeMap<String, Option<String>>>)
            .transpose()
            .map_err(|_| "invalid setting value".to_string())?;
        let feature_edits = patch.remove("ai_feature_sets")
            .map(serde_json::from_value::<BTreeMap<String, Option<AiFeatureSet>>>)
            .transpose()
            .map_err(|_| "invalid setting value".to_string())?;
        let mut next = self.changes.clone();
        next.extend(patch.clone());
        overlaid(&AppSettings::default(), &next).map_err(|_| "invalid setting value".to_string())?;
        self.changes = next;
        if let Some(edits) = edits {
            for (action, shortcut) in edits {
                // An empty string disables the action. Only null restores its default.
                if let Some(value) = shortcut {
                    self.keybindings.insert(action, value);
                } else {
                    self.keybindings.remove(&action);
                }
            }
            self.key_revision += 1;
            patch.insert("keybindings".into(), json!(self.keybindings));
        }
        if let Some(edits) = feature_edits {
            for (feature, edit) in edits {
                if let Some(set) = edit {
                    self.feature_sets.insert(feature, set);
                } else {
                    self.feature_sets.remove(&feature);
                }
            }
            self.feature_revision += 1;
            patch.insert("ai_feature_sets".into(), json!(self.feature_sets));
        }
        Ok(patch)
    }

    fn apply(&mut self, settings: &mut AppSettings) {
        if !self.changes.is_empty() {
            if let Ok(next) = overlaid(settings, &self.changes) {
                *settings = next;
            }
        }
        if self.key_revision == 0 {
            self.keybindings.clone_from(&settings.keybindings);
        }
        if self.feature_revision == 0 {
            self.feature_sets.clone_from(&settings.ai_feature_sets);
        }
        self.apply_edited_tables(settings);
    }

    fn apply_edited_tables(&self, settings: &mut AppSettings) {
        if self.key_revision != 0 {
            settings.keybindings.clone_from(&self.keybindings);
        }
        if self.feature_revision != 0 {
            settings.ai_feature_sets.clone_from(&self.feature_sets);
        }
    }
}

/// Puts the values changed in this run over the ones read from data.json.
pub fn apply(settings: &mut AppSettings) {
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).apply(settings);
}

/// A save can already be queued when the window receives the merged table.
pub(crate) fn apply_tables_for_save(settings: &mut AppSettings) {
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).apply_edited_tables(settings);
}

// The caller sends one change at a time, so they land in the order made.
#[tauri::command]
pub async fn set_shared_settings(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app_handle: tauri::AppHandle,
    window: tauri::Window,
    patch: BTreeMap<String, Value>,
) -> Result<(), String> {
    let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let patch = live.merge(patch)?;
    let _ = app_handle.emit(CHANGED_EVENT, json!({
        "source": window.label(), "patch": patch, "keyRevision": live.key_revision,
        "featureRevision": live.feature_revision,
    }));
    Ok(())
}

/// Test-only: holds a change made in this run until dropped. The caller holds
/// `persistence_test_lock`, so no other reader of data.json sees it.
#[cfg(test)]
pub(crate) struct ChangeForTest;

#[cfg(test)]
impl ChangeForTest {
    pub(crate) fn new(patch: Value) -> Self {
        let patch = serde_json::from_value(patch).unwrap();
        LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).merge(patch).unwrap();
        Self
    }
}

#[cfg(test)]
impl Drop for ChangeForTest {
    fn drop(&mut self) {
        *LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = SharedSettings::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(value: Value) -> BTreeMap<String, Value> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_change_sits_on_top_of_what_the_file_says() {
        let mut live = SharedSettings::default();
        live.merge(patch(json!({ "ai_link_enabled": false, "chat_font_size": 18 }))).unwrap();
        live.merge(patch(json!({ "ai_provider": "claude-code" }))).unwrap();
        let mut seen = AppSettings { font_size: 9, ..AppSettings::default() };
        live.apply(&mut seen);
        assert_eq!(seen.ai_link_enabled, Some(false));
        assert_eq!(seen.chat_font_size, Some(18));
        assert_eq!(seen.ai_provider, "claude-code");
        assert_eq!(seen.font_size, 9);
    }

    #[test]
    fn delayed_windows_merge_only_the_rows_they_edited() {
        let mut live = SharedSettings::default();
        let mut file = AppSettings::default();
        file.keybindings.insert("workspace.new".into(), "ctrl+shift+i".into());
        live.apply(&mut file);

        let first = live.merge(patch(json!({ "keybindings": { "sidebar.toggle": "" } }))).unwrap();
        let second = live.merge(patch(json!({ "keybindings": { "pane.close": "ctrl+plus" } }))).unwrap();
        assert_eq!(first["keybindings"], json!({ "workspace.new": "ctrl+shift+i", "sidebar.toggle": "" }));
        assert_eq!(second["keybindings"], json!({
            "workspace.new": "ctrl+shift+i", "sidebar.toggle": "", "pane.close": "ctrl+plus"
        }));
        assert_eq!(live.key_revision, 2);
        live.apply(&mut file);
        assert_eq!(json!(file.keybindings), second["keybindings"]);

        let reset = live.merge(patch(json!({ "keybindings": { "workspace.new": null } }))).unwrap();
        assert_eq!(reset["keybindings"], json!({ "sidebar.toggle": "", "pane.close": "ctrl+plus" }));
        let bad = json!({ "keybindings": { "pane.close": null }, "ai_provider": null });
        assert!(live.merge(patch(bad)).is_err());
        assert_eq!(live.key_revision, 3);
        assert_eq!(json!(live.keybindings), reset["keybindings"]);
    }

    #[test]
    fn feature_edits_keep_other_rows_and_only_reset_the_selected_feature() {
        let mut live = SharedSettings::default();
        let base = json!({ "provider": "codex", "model": "fixture", "family": null, "effort": "low" });
        let mut settings = AppSettings::default();
        settings.ai_feature_sets.insert("reply_draft".into(), serde_json::from_value(base.clone()).unwrap());
        live.apply(&mut settings);
        let check = json!({ "provider": "claude-code", "model": "haiku", "family": "haiku", "effort": "low" });
        let naming = json!({ "effort": "medium", "provider": "codex", "model": "fixture", "family": null });
        let first = live.merge(patch(json!({ "ai_feature_sets": { "presend": check } }))).unwrap();
        assert_eq!(first["ai_feature_sets"], json!({ "reply_draft": base, "presend": check }));
        let both = live.merge(patch(json!({ "ai_feature_sets": { "tab_naming": naming } }))).unwrap();
        live.apply(&mut settings);
        assert_eq!(both["ai_feature_sets"], json!({
            "reply_draft": base, "presend": check, "tab_naming": naming
        }));
        assert_eq!(json!(settings.ai_feature_sets), both["ai_feature_sets"]);
        assert_eq!(live.feature_revision, 2);
        assert!(live.merge(patch(json!({
            "ai_feature_sets": { "presend": null }, "keybindings": { "tab.new": false }
        }))).is_err());
        assert_eq!(live.feature_revision, 2);
        let reset = live.merge(patch(json!({ "ai_feature_sets": { "tab_naming": null } }))).unwrap();
        assert_eq!(reset["ai_feature_sets"], first["ai_feature_sets"]);
    }

    #[test]
    fn other_keys_and_wrong_shapes_are_refused_as_a_whole() {
        let mut live = SharedSettings::default();
        for bad in [
            json!({ "ai_link_enabled": true, "sidebar_width": 300 }),
            json!({ "ai_link_enabled": true, "ai_feature_sets": 3 }),
            json!({ "ai_feature_sets": { "presend": { "provider": 42 } } }),
            json!({ "ai_provider": null }),
            json!({ "keybindings": { "pane.close": false } }),
            json!({ "keybindings": null }),
        ] {
            assert!(live.merge(patch(bad)).is_err());
            assert!(live.changes.is_empty());
            assert_eq!(live.key_revision, 0);
        }
    }
}
