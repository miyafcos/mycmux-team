pub mod storage;

#[cfg(test)]
mod tests {
    use super::storage::{self, PersistentData};
    use std::fs;

    #[test]
    fn lane_fb2_layout_roundtrip_scrubs_grok_switch_from_panes_and_tabs() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("data.json");
        let mut old = serde_json::to_value(PersistentData::default()).unwrap();
        old["workspaces"] = serde_json::json!([{
            "id": "fixture", "name": "Old", "grid_template_id": "1x1", "created_at": 1,
            "panes": [{
                "agent_id": "shell-starter", "launch_env": {"mYcMuX_GroK_keePaLivE": "off", "KEEP": "pane"},
                "tabs": [{"agent_id": "shell-starter", "launch_env": {"mycmux_grok_keepalive": "off", "KEEP": "tab"}}]
            }],
        }]);
        fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();

        #[cfg(windows)]
        {
            let _serial = storage::persistence_test_lock();
            storage::reset_quarantined_schema_for_test();
            let loaded = storage::load(path.as_path()).unwrap();
            assert_eq!(loaded.workspaces[0].name, "Old");
            storage::update(path.as_path(), |data| data.workspaces[0].name = "Renamed".into()).unwrap();
            assert_eq!(storage::load(path.as_path()).unwrap().workspaces[0].name, "Renamed");
        }
        #[cfg(not(windows))]
        {
            // Use the same typed reader/writer without opening the runtime directory's lock.
            let mut loaded: PersistentData = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            loaded.workspaces[0].name = "Renamed".into();
            fs::write(&path, serde_json::to_vec(&loaded).unwrap()).unwrap();
        }
        let bytes = fs::read(&path).unwrap();
        let saved: PersistentData = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(saved.workspaces[0].name, "Renamed");
        let pane = &saved.workspaces[0].panes[0];
        for (env, value) in [
            (pane.launch_env.as_ref().unwrap(), "pane"),
            (pane.tabs.as_ref().unwrap()[0].launch_env.as_ref().unwrap(), "tab"),
        ] {
            assert_eq!(env.len(), 1);
            assert_eq!(env.get("KEEP").map(String::as_str), Some(value));
        }
        assert!(!std::str::from_utf8(&bytes).unwrap().to_ascii_uppercase().contains("MYCMUX_GROK_KEEPALIVE"));
    }
}
