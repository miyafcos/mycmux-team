use super::placement::{Place, RecoveryTab, Tab};
use super::protocol::Preferences;
use super::trial::{durable_replace, is_link, open_record};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const VERSION: u32 = 1;
const MAX_RECORD_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Conversation {
    pub tab: Uuid,
    pub allocation: Uuid,
    pub place: Place,
    pub cwd: PathBuf,
    pub preferences: Preferences,
    pub thread: Option<Uuid>,
    pub draft: String,
    pub account: Uuid,
    pub archived: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct ChildIntent {
    pub operation: Uuid,
    pub generation: Uuid,
    pub phase: Phase,
    pub targets: Vec<Uuid>,
    pub boot_session: Option<Uuid>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) enum Phase {
    Prepared,
    Spawning,
    Observed { pid: u32, birth: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct CloseRecord {
    pub window: String,
    pub targets: Vec<Tab>,
    pub trial_tabs: Vec<Uuid>,
    #[serde(default)]
    pub trial_results: Vec<super::close::TrialTarget>,
    #[serde(default)]
    pub recovery: Vec<RecoveryTab>,
    #[serde(default)]
    pub recovery_order: Option<u64>,
    pub stopped: Vec<String>,
    pub waiting: Option<String>,
    pub refused: Option<String>,
}

impl CloseRecord {
    pub(super) fn recoverable(&self) -> impl DoubleEndedIterator<Item = &RecoveryTab> {
        self.recovery.iter().filter(|row| row.reopen_id.is_some()
            && row.tab["tab_id"].as_str().is_some_and(|id| self.stopped.iter().any(|stopped| stopped == id)))
    }

    pub(super) fn awaiting_stop_of(&self, tabs: &[Tab]) -> bool {
        self.waiting.as_ref().and_then(|waiting| self.targets.iter().find(|tab| &tab.id == waiting))
            .is_some_and(|waiting| tabs.iter().any(|tab| tab.session_id == waiting.session_id))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct ClosedTab {
    pub window: String,
    pub tab: Uuid,
    pub order: u64,
}

impl ClosedTab {
    pub(super) fn projection(&self, place: &Place) -> serde_json::Value {
        serde_json::json!({"tabId": self.tab, "place": place, "order": self.order.to_string()})
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Data {
    version: u32,
    pub account: Uuid,
    pub verified_account: bool,
    #[serde(default)]
    pub account_switch_uncertain: bool,
    pub child: Option<ChildIntent>,
    pub conversations: BTreeMap<Uuid, Conversation>,
    pub closes: BTreeMap<Uuid, CloseRecord>,
    #[serde(default)]
    pub close_order: u64,
    #[serde(default)]
    pub closed_tabs: BTreeMap<Uuid, ClosedTab>,
}

impl Data {
    pub(super) fn visible_account(&self) -> Option<Uuid> {
        (!self.account_switch_uncertain).then_some(self.account)
    }

    /// The dedicated home and the default account were found to match.
    pub(super) fn confirm_account(&mut self) {
        if self.account_switch_uncertain {
            self.account = Uuid::new_v4();
            self.account_switch_uncertain = false;
        }
        self.verified_account = true;
    }

    pub(super) fn next_close_order(&mut self) -> Result<u64, &'static str> {
        self.close_order = self.close_order.checked_add(1).ok_or("trial_close_capacity")?;
        Ok(self.close_order)
    }

    pub(super) fn closed_head(&self, window: &str) -> Option<&ClosedTab> {
        self.closed_tabs.values().filter(|row| row.window == window
            && self.conversations.get(&row.tab).is_some_and(|conversation|
                conversation.archived && Some(conversation.account) == self.visible_account()))
            .max_by_key(|row| row.order)
    }

    pub(super) fn restore_closed(&mut self, window: &str, tab: Uuid, order: u64, place: Place) -> Result<(), &'static str> {
        if !self.closed_head(window).is_some_and(|head| head.tab == tab && head.order == order) {
            return Err("trial_closed_tab_changed");
        }
        let record = self.conversations.get_mut(&tab).filter(|record| record.archived)
            .ok_or("trial_closed_tab_changed")?;
        if self.child.as_ref().is_some_and(|child| child.targets.contains(&tab)) {
            return Err("trial_process_unconfirmed");
        }
        record.place = place;
        record.archived = false;
        self.closed_tabs.remove(&tab);
        Ok(())
    }

    pub(super) fn recovery_head(&self, window: &str) -> Option<(Uuid, u64, &RecoveryTab)> {
        self.closes.iter().filter_map(|(operation, record)| {
            if record.window != window { return None; }
            let order = record.recovery_order?;
            let target = record.recoverable().next_back()?;
            Some((*operation, order, target))
        }).max_by_key(|(_, order, _)| *order)
    }

    pub(super) fn recovery_insert_index(&self, operation: Uuid, snapshot: &RecoveryTab) -> usize {
        let missing_before = self.closes.get(&operation).map_or(0, |record| record.recoverable()
            .filter(|tab| tab.place == snapshot.place && tab.tab_index < snapshot.tab_index).count());
        snapshot.tab_index.saturating_sub(missing_before)
    }

    pub(super) fn acknowledge_recovery(
        &mut self, window: &str, operation: Uuid, order: u64, reopened: Uuid,
    ) -> Result<(), &'static str> {
        if !self.recovery_head(window).is_some_and(|(id, saved_order, target)|
            id == operation && saved_order == order && target.reopen_id == Some(reopened))
        {
            return Err("trial_closed_tab_changed");
        }
        let record = self.closes.get_mut(&operation).ok_or("trial_closed_tab_changed")?;
        record.recovery.retain(|target| target.reopen_id != Some(reopened));
        if record.waiting.is_none() && record.recoverable().next().is_none() {
            self.closes.remove(&operation);
        }
        Ok(())
    }

    fn fresh() -> Self {
        Self {
            version: VERSION,
            account: Uuid::new_v4(),
            verified_account: false,
            account_switch_uncertain: false,
            child: None,
            conversations: BTreeMap::new(),
            closes: BTreeMap::new(),
            close_order: 0,
            closed_tabs: BTreeMap::new(),
        }
    }
}

pub(super) struct Store {
    directory: PathBuf,
    data: Data,
    uncertain: bool,
    /// The child recorded when this boot opened the store (a boot that ended without stopping it).
    inherited_child: Option<Uuid>,
}

impl Store {
    pub(super) fn open(runtime: &Path) -> io::Result<Self> {
        directory(runtime)?;
        let root = runtime.join("agent-wire");
        match fs::symlink_metadata(&root) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => initialize(runtime, &root)?,
            Ok(meta) if meta.is_dir() && !is_link(&meta) => {}
            Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
            Err(error) => return Err(error),
        }
        let directory_path = root.join("v1");
        directory(&directory_path)?;
        let mut data = load(&directory_path)?;
        let retired_child = data.child.as_ref().is_some_and(|child|
            matches!(child.phase, Phase::Prepared)
                || child.boot_session.zip(super::connection::os_boot())
                    .is_some_and(|(before, after)| super::connection::rebooted(before, after)));
        if retired_child { data.child = None; }
        let close_count = data.closes.len();
        data.closes.retain(|_, close| close.waiting.is_some() || close.recoverable().next().is_some());
        let interrupted: Vec<_> = data.closes.iter().filter_map(|(id, close)|
            (close.recovery_order.is_none() && close.recoverable().next().is_some()).then_some(*id)).collect();
        for id in &interrupted {
            let order = data.next_close_order().map_err(io::Error::other)?;
            data.closes.get_mut(id).unwrap().recovery_order = Some(order);
        }
        if retired_child || data.closes.len() != close_count || !interrupted.is_empty() {
            save(&directory_path, &data)?;
        }
        let inherited_child = data.child.as_ref().map(|child| child.generation);
        Ok(Self { directory: directory_path, data, uncertain: false, inherited_child })
    }

    /// The recorded child is the one an earlier boot left: nothing in this boot
    /// started it or holds it, so nothing here can stop it.
    pub(super) fn child_from_earlier_boot(&self) -> bool {
        self.inherited_child.is_some() && self.data.child.as_ref().map(|child| child.generation) == self.inherited_child
    }

    pub(super) fn directory(&self) -> &Path {
        &self.directory
    }

    pub(super) fn view(&self) -> Result<&Data, &'static str> {
        if self.uncertain {
            return Err("trial_store_unconfirmed");
        }
        Ok(&self.data)
    }

    pub(super) fn edit<T>(
        &mut self,
        update: impl FnOnce(&mut Data) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let mut data = self.view()?.clone();
        let value = update(&mut data)?;
        if save(&self.directory, &data).is_err() {
            self.uncertain = true;
            return Err("trial_store_unconfirmed");
        }
        self.data = data;
        Ok(value)
    }
}

pub(super) fn directory(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn initialize(runtime: &Path, root: &Path) -> io::Result<()> {
    let stage = tempfile::Builder::new().prefix(".agent-wire-new-").tempdir_in(runtime)?;
    let directory = stage.path().join("v1");
    fs::create_dir(&directory)?;
    save(&directory, &Data::fresh())?;
    #[cfg(unix)]
    File::open(stage.path())?.sync_all()?;
    let staged = stage.keep();
    fs::rename(staged, root)?;
    #[cfg(unix)]
    File::open(runtime)?.sync_all()?;
    Ok(())
}

fn load(directory: &Path) -> io::Result<Data> {
    let file = open_record(&directory.join("ledger.json"))?;
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let data: Data = serde_json::from_slice(&bytes).map_err(|_| io::ErrorKind::InvalidData)?;
    if data.version != VERSION || data.account.is_nil() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(data)
}

fn save(directory: &Path, data: &Data) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(data).map_err(|_| io::ErrorKind::InvalidData)?;
    if bytes.len() as u64 >= MAX_RECORD_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    bytes.push(b'\n');
    let mut temp = tempfile::Builder::new().prefix(".ledger-").tempfile_in(directory)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    durable_replace(temp, &directory.join("ledger.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c2c_restores_only_the_current_window_head_and_keeps_its_draft() {
        let root = tempfile::tempdir().unwrap();
        let mut store = Store::open(root.path()).unwrap();
        let older = Uuid::new_v4();
        let newer = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let origin = Place { workspace_id: "workspace".into(), pane_id: "source".into() };
        let target = Place { workspace_id: "workspace".into(), pane_id: "target".into() };
        store.edit(|data| {
            data.close_order = 9_007_199_254_740_992;
            for (tab, window) in [(older, "main"), (newer, "main"), (peer, "peer")] {
                let order = data.next_close_order()?;
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(), place: origin.clone(), cwd: PathBuf::from("fixture"),
                    preferences: Preferences::default(), thread: None, draft: "sample draft".into(),
                    account: data.account, archived: true,
                });
                data.closed_tabs.insert(tab, ClosedTab { window: window.into(), tab, order });
            }
            Ok(())
        }).unwrap();
        let before = store.view().unwrap().closed_head("main").unwrap().order;
        assert_eq!(before, 9_007_199_254_740_994);
        assert!(store.edit(|data| data.restore_closed("main", older, before, target.clone())).is_err());
        assert!(store.edit(|data| data.restore_closed("peer", newer, before, target.clone())).is_err());
        assert_eq!(store.view().unwrap().closed_head("main").unwrap().tab, newer);
        store.edit(|data| data.restore_closed("main", newer, before, target.clone())).unwrap();
        let store = Store::open(root.path()).unwrap();
        let data = store.view().unwrap();
        assert_eq!(data.closed_head("main").unwrap().tab, older);
        assert_eq!(data.closed_head("peer").unwrap().tab, peer);
        assert!(!data.conversations[&newer].archived);
        assert_eq!(data.conversations[&newer].draft, "sample draft");
        assert_eq!(data.conversations[&newer].place, target);
        assert!(data.child.is_none());
    }

    #[test]
    fn missing_established_ledger_is_not_treated_as_first_run() {
        let runtime = tempfile::tempdir().unwrap();
        let first = Store::open(runtime.path()).unwrap();
        let path = first.directory().join("ledger.json");
        fs::rename(&path, path.with_extension("saved")).unwrap();
        assert!(Store::open(runtime.path()).is_err());
    }

    #[test]
    fn unidentified_spawn_remains_in_the_durable_record() {
        let runtime = tempfile::tempdir().unwrap();
        let mut store = Store::open(runtime.path()).unwrap();
        let op = Uuid::new_v4();
        store.edit(|data| {
            data.child = Some(ChildIntent {
                operation: op, generation: Uuid::new_v4(), phase: Phase::Spawning,
                targets: vec![Uuid::new_v4()], boot_session: None,
            });
            Ok(())
        }).unwrap();
        let reload = Store::open(runtime.path()).unwrap();
        let intent = reload.view().unwrap().child.as_ref().unwrap();
        assert_eq!(intent.operation, op);
        assert!(matches!(intent.phase, Phase::Spawning));
    }
}
